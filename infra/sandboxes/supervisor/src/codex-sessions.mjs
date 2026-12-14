import { createHash, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 32;
const MAX_AGE_MS = 30 * 60 * 1000;
const STARTUP_LEASE_MS = 30_000;
const ALLOWED = new Set([
  "initialize",
  "initialized",
  "thread/start",
  "turn/start",
  "turn/interrupt",
  "turn/steer",
]);
const NATIVE_ALLOWED = new Set([
  ...ALLOWED,
  "model/list",
  "skills/list",
  "configRequirements/read",
  "thread/resume",
  "thread/fork",
  "thread/compact/start",
  "review/start",
  "fs/watch",
  "fs/unwatch",
]);

export class SessionQueue {
  constructor() {
    this.events = [];
    this.bytes = 0;
    this.sequence = 0;
    this.ack = 0;
    this.closed = false;
  }
  push(message) {
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (bytes > MAX_BYTES / 2 || this.bytes + bytes > MAX_BYTES || this.events.length >= 4096)
      throw new Error("Agent session queue exceeded finite cap");
    this.bytes += bytes;
    this.events.push({ sequence: ++this.sequence, message, bytes });
  }
  read(after) {
    if (!Number.isSafeInteger(after) || after < this.ack || after > this.sequence)
      throw new Error("Invalid session acknowledgement");
    this.ack = after;
    while (this.events[0]?.sequence <= after) this.bytes -= this.events.shift().bytes;
    const batch = [];
    let bytes = 0;
    for (const event of this.events) {
      if (batch.length >= 128 || bytes + event.bytes > MAX_BYTES / 2) break;
      bytes += event.bytes;
      batch.push({ sequence: event.sequence, message: event.message });
    }
    return {
      events: batch,
      // Input stops immediately; closed marks the final batch of buffered output.
      inputClosed: this.closed,
      closed: this.closed && batch.length === this.events.length,
      error: this.error === true,
    };
  }
}

function identity(c) {
  const value = [
    c.req.param("id"),
    c.req.header("x-rakazo-bot-id"),
    c.req.header("x-rakazo-space-id"),
    c.req.header("x-rakazo-user-id"),
    c.req.header("x-rakazo-run-id"),
  ];
  if (value.some((x) => typeof x !== "string" || !x || x.length > 256))
    throw new Error("Missing runtime scope");
  return JSON.stringify(value);
}

function waitForInputDrain(stream) {
  return new Promise((resolve) => {
    const finish = (status) => {
      clearTimeout(timer);
      stream.off("drain", drained);
      stream.off("close", disconnected);
      stream.off("error", disconnected);
      resolve(status);
    };
    const drained = () => finish(undefined);
    const disconnected = () => finish(502);
    const timer = setTimeout(() => finish(504), 5000);
    stream.once("drain", drained);
    stream.once("close", disconnected);
    stream.once("error", disconnected);
    if (stream.destroyed || stream.writableEnded) disconnected();
  });
}

export function mountCodexSessions(app, { managedContainer, docker, env = process.env }) {
  const sessions = new Map();
  const creating = new Set();
  const find = (c) => {
    const record = sessions.get(c.req.param("session"));
    if (!record || record.identity !== identity(c)) throw new Error("Unknown agent session");
    return record;
  };
  const fail = (c) => c.json({ error: "Agent session unavailable or invalid" }, 400);
  const root = "/computers/:id/agent-sessions";
  app.post(root, async (c) => {
    let stream, record, creationLock;
    try {
      const scope = identity(c);
      const owner = c.req.param("id");
      const body = await c.req.json();
      const native = body.native;
      const expectedKey = createHash("sha256")
        .update(
          JSON.stringify({
            botId: c.req.header("x-rakazo-bot-id"),
            kind: "native_session",
            spaceId: c.req.header("x-rakazo-space-id"),
            userId: c.req.header("x-rakazo-user-id"),
          }),
        )
        .digest("hex");
      if (
        native &&
        (env.ROST_AGENT_NATIVE !== "1" ||
          Object.keys(native).sort().join(",") !== "key,lane,version" ||
          native.version !== 1 ||
          native.key !== expectedKey ||
          !["main", "helper"].includes(native.lane))
      )
        throw new Error("Invalid native scope");
      const peers = [...sessions.values()].filter((r) => r.owner === owner && !r.queue.closed);
      const lane = native?.lane ?? "main";
      const parent =
        lane === "helper"
          ? peers.find((r) => r.identity === scope && r.lane === "main")
          : undefined;
      const lock = lane === "helper" ? owner + ":helper:" + body.runId : owner;
      if (
        sessions.size + creating.size >= MAX_SESSIONS ||
        creating.has(lock) ||
        (lane === "helper"
          ? peers.filter((r) => r.lane === "helper").length >= 2 || !parent
          : peers.length > 0)
      )
        throw new Error("Computer already owns a session");
      creating.add(lock);
      creationLock = lock;
      const requireLiveParent = () => {
        if (parent?.queue.closed) throw new Error("Helper's original parent session has closed");
      };
      if (
        Object.keys(body).sort().join(",") !==
          (native
            ? "capability,inferenceBaseUrl,model,native,runId,runtime"
            : "capability,inferenceBaseUrl,model,runId,runtime") ||
        body.runtime !== "codex" ||
        body.runId !== c.req.header("x-rakazo-run-id") ||
        body.inferenceBaseUrl !== env.CODEX_INFERENCE_BASE_URL ||
        !(env.CODEX_DEPLOYMENTS ?? "").split(",").includes(body.model) ||
        typeof body.capability !== "string" ||
        body.capability.length > 4096
      )
        throw new Error("Invalid session configuration");
      const { container, info } = await managedContainer(
        c.req.param("id"),
        c.req.header("x-rakazo-bot-id"),
        c.req.header("x-rakazo-space-id"),
      );
      requireLiveParent();
      if (!info.State.Running) throw new Error("Computer is not running");
      if (!env.CODEX_GATEWAY_CONTAINER)
        throw new Error("Inference gateway attachment is not configured");
      const gateway = await docker.getContainer(env.CODEX_GATEWAY_CONTAINER).inspect();
      if (gateway.Config.Labels?.["rost.inference-gateway"] !== "true")
        throw new Error("Unverified inference gateway");
      for (const [name, network] of Object.entries(info.NetworkSettings.Networks ?? {})) {
        if (name.startsWith("rakazo-computer-") && !gateway.NetworkSettings.Networks?.[name]) {
          try {
            await docker
              .getNetwork(network.NetworkID)
              .connect({ Container: gateway.Id, EndpointConfig: { Aliases: ["rost-inference"] } });
          } catch {
            const live = await docker.getContainer(gateway.Id).inspect();
            if (!live.NetworkSettings.Networks?.[name])
              throw new Error("Gateway network attachment failed");
          }
        }
      }
      const role =
        info.Config.Labels?.["rost.role"] ??
        (env.TEAM_MANAGEMENT_ENABLED === "1" ? undefined : "manager");
      if (!["manager", "member"].includes(role)) throw new Error("Unverified computer role");
      requireLiveParent();
      const exec = await container.exec({
        Cmd: ["/opt/office-python/bin/python3", "-I", "/opt/team/runtime/codex_session.py"],
        User: "1000:1000",
        WorkingDir: "/home/rakazo",
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Env: [
          `CODEX_MODEL=${body.model}`,
          `CODEX_INFERENCE_BASE_URL=${body.inferenceBaseUrl}`,
          `CODEX_RUN_CAPABILITY=${body.capability}`,
          `TEAM_COMPUTER_ROLE=${role}`,
          "HOME=/home/rakazo",
          ...(native ? [`ROST_NATIVE_KEY=${native.key}`, `ROST_NATIVE_LANE=${native.lane}`] : []),
          "PATH=/opt/office-python/bin:/usr/local/bin:/usr/bin:/bin",
          ...(role === "manager" && native?.lane !== "helper"
            ? [
                "ROST_RUNTIME_PYTHON=/opt/rost-python/bin/python3",
                "ROST_AGENT_SKILL_DIR=/opt/rost/skills/rost",
                "GRB_LICENSE_FILE=/run/rost-license/gurobi.lic",
                "GUROBI_THREADS=0",
              ]
            : []),
        ],
      });
      requireLiveParent();
      stream = await exec.start({ hijack: true, stdin: true });
      requireLiveParent();
      const queue = new SessionQueue();
      const id = randomUUID();
      record = {
        identity: scope,
        owner: c.req.param("id"),
        lane,
        parent,
        native: !!native,
        queue,
        stream,
        touched: Date.now(),
      };
      sessions.set(id, record);
      const output = new PassThrough();
      const errors = new PassThrough();
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      let text = "";
      let frameBytes = 0;
      const terminate = () => {
        queue.closed = true;
        text = "";
        frameBytes = 0;
        stream.end();
        stream.destroy();
        if (record.lane === "main")
          for (const child of sessions.values()) {
            if (child.parent === record) {
              child.dispose();
            }
          }
      };
      record.dispose = () => {
        if (!sessions.delete(id)) return;
        clearTimeout(record.startupTimer);
        clearTimeout(record.timer);
        terminate();
      };
      output.on("data", (data) => {
        if (queue.closed) return;
        try {
          for (let offset = 0; offset < data.length; ) {
            const newline = data.indexOf(10, offset);
            const end = newline < 0 ? data.length : newline;
            frameBytes += end - offset;
            if (frameBytes > MAX_BYTES / 2) throw new Error("Oversized Codex frame");
            text += decoder.decode(data.subarray(offset, end), { stream: newline < 0 });
            if (newline === -1) break;
            if (text.trim()) {
              const frame = JSON.parse(text);
              if (!frame || typeof frame !== "object" || Array.isArray(frame))
                throw new Error("Invalid Codex frame");
              queue.push(frame);
            }
            text = "";
            frameBytes = 0;
            offset = newline + 1;
          }
        } catch {
          queue.error = true;
          terminate();
        }
      });
      // Never publish raw stderr: it can contain credentials, prompts or provider bodies.
      errors.on("data", () => {});
      stream.on("end", () => {
        if (frameBytes) queue.error = true;
        terminate();
      });
      stream.on("error", () => {
        queue.error = true;
        terminate();
      });
      stream.on("close", () => {
        if (queue.closed) return;
        queue.error = true;
        terminate();
      });
      docker.modem.demuxStream(stream, output, errors);
      // A lost HTTP open reply leaves no session ID for the worker to close.
      record.startupTimer = setTimeout(record.dispose, STARTUP_LEASE_MS);
      record.timer = setTimeout(record.dispose, MAX_AGE_MS);
      record.startupTimer.unref();
      record.timer.unref();
      return c.json({ id });
    } catch {
      if (record?.dispose) record.dispose();
      else if (stream) {
        stream.end();
        stream.destroy();
      }
      return fail(c);
    } finally {
      if (creationLock) creating.delete(creationLock);
    }
  });
  app.get(`${root}/:session`, (c) => {
    try {
      const record = find(c);
      record.touched = Date.now();
      return c.json(record.queue.read(Number(c.req.query("after"))));
    } catch {
      return fail(c);
    }
  });
  app.post(`${root}/:session`, async (c) => {
    try {
      const record = find(c);
      const message = await c.req.json();
      if (
        record.queue.closed ||
        !message ||
        typeof message !== "object" ||
        Array.isArray(message) ||
        Buffer.byteLength(JSON.stringify(message)) > MAX_BYTES / 2 ||
        (message.method !== undefined &&
          !(record.native ? NATIVE_ALLOWED : ALLOWED).has(message.method))
      )
        throw new Error("Invalid input");
      if (
        record.native &&
        message.method === "fs/watch" &&
        message.params?.path !== "/home/rakazo/workspace"
      )
        throw new Error("Watch escapes private workspace");
      if (
        record.native &&
        ["thread/resume", "thread/fork"].includes(message.method) &&
        (["path", "history", "config"].some((k) => k in (message.params ?? {})) ||
          (message.params?.cwd !== undefined && message.params.cwd !== "/home/rakazo"))
      )
        throw new Error("Unsafe native resume override");
      if (message.method === undefined && message.id === undefined)
        throw new Error("Missing message identity");
      const line = `${JSON.stringify(message)}\n`;
      let status;
      try {
        if (!record.stream.write(line)) status = await waitForInputDrain(record.stream);
      } catch {
        status = 502;
      }
      // `write(false)` queued the bytes. Do not report this as a rejected frame or resend it.
      if (status) return c.json({ error: "Agent input delivery could not be confirmed" }, status);
      if (
        message.method === "initialize" &&
        (Number.isSafeInteger(message.id) || (typeof message.id === "string" && message.id))
      ) {
        clearTimeout(record.startupTimer);
      }
      return c.json({ ok: true });
    } catch {
      return fail(c);
    }
  });
  app.delete(`${root}/:session`, (c) => {
    try {
      const record = find(c);
      record.dispose();
      return c.json({ ok: true });
    } catch {
      return fail(c);
    }
  });
  return sessions;
}
