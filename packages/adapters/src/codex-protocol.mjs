import { isDeepStrictEqual } from "node:util";
import { getLogger } from "@rakazo/logging";
import { fitsSessionEvent } from "../../core/src/codex-media.mjs";
import {
  isInternalTermination,
  isTerminatingReplyResult,
  isToolPauseResult,
  terminatingReplyText,
} from "./approvals/approval-effect.js";
import { canonicalToolPaths } from "./bot-path-contract.mjs";
import { codexQuestion } from "./codex-inputs.mjs";
import {
  boundedToolResult,
  MAX_FRAME_BYTES,
  missingWorkspaceFile,
  questionEvent,
  rpcFailure,
  runtimeFailure,
  statusFromCodex,
  toolWireName,
  usageFromCodex,
} from "./codex-protocol-wire.mjs";
import { managedModelPhase, runtimePostMayHaveArrived } from "./codex-transport.mjs";
import { managedEffort } from "./managed-reasoning.mjs";
import { NativeAttemptLostError, SteeringRequeued } from "./native-attempt.js";
import { boundedCapabilities, safeNativeDiff, usageDelta } from "./native-protocol.mjs";
import { questionHandlers } from "./providers/agent-cli/codex/questions.mjs";
import { reviewParams, reviewSnapshot } from "./providers/agent-cli/codex/review.mjs";
import {
  nativeSessionDigest,
  openSession,
  registerThreadTools,
  turnParams,
} from "./providers/agent-cli/codex/session-setup.mjs";
import { nativeReadResult, toolResult } from "./providers/agent-cli/codex/tool-results.mjs";
import {
  midTaskMessageFromPrompt,
  midTaskMessagePrompt,
} from "./runs/assembly/run-replies.prompt.js";
import { neutralizeSpeakerLabels } from "./runtime/context/history-speakers.js";

export {
  boundedToolResult,
  issueCapability,
  MAX_FRAME_BYTES,
  questionEvent,
  runtimeConfig,
  runtimeFailure,
  statusFromCodex,
  TASK_EXECUTION_GUIDANCE,
  usageFromCodex,
} from "./codex-protocol-wire.mjs";

function validServerRequestId(id) {
  return typeof id === "string" || Number.isSafeInteger(id);
}

// Plain sessions can receive all or part of a reply only in item/completed.
// Keep just the outstanding prefixes. A null entry marks an already closed item.
function plainTextStream() {
  const prefixes = new Map();
  let pendingChars = 0;
  return (id, text, complete) => {
    const key = id || undefined;
    const previous = prefixes.get(key);
    if (previous === null) return "";
    if (!complete) {
      pendingChars += text.length;
      if (pendingChars > MAX_FRAME_BYTES) throw new Error("Codex message exceeds cap");
      prefixes.set(key, (previous ?? "") + text);
      return text;
    }
    // Older supervisors emitted deltas without itemId.
    const prefix = previous ?? prefixes.get(undefined) ?? "";
    if (!text.startsWith(prefix)) throw runtimeFailure({ code: "INFERENCE_RESPONSE_INVALID" });
    if (previous === undefined) prefixes.delete(undefined);
    pendingChars -= prefix.length;
    if (key !== undefined) prefixes.set(key, null);
    else prefixes.delete(key);
    return text.slice(prefix.length);
  };
}

// One run owns one private stdio session. Rakazo persists questions and authorized
// history; no model-supplied checkpoint or provider fallback is trusted here.
export class CodexProtocolRuntime {
  constructor(options) {
    this.options = options;
    this.active = new Map();
  }
  describe() {
    return {
      id: "codex",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { streaming: true, compaction: false, tools: true, scripted: false },
    };
  }
  async abort(runId) {
    const owner = this.active.get(runId);
    owner?.controller.abort();
    await owner?.close?.();
  }

  run(request, context = {}) {
    const controller = new AbortController();
    const signal = context.signal
      ? AbortSignal.any([controller.signal, context.signal])
      : controller.signal;
    const events = this.runEvents(request, { ...context, signal }, controller);
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => events.next(),
      return: () => {
        controller.abort();
        return events.return();
      },
      throw: (error) => {
        controller.abort();
        return events.throw(error);
      },
    };
  }

  async *runEvents(request, context, controller) {
    if (this.active.has(request.runId)) throw new Error("Codex run is already active");
    if (
      !request.openRuntimeSession ||
      !context.spaceId ||
      !context.userId ||
      context.runId !== request.runId ||
      context.botId !== request.botId
    )
      throw new Error("Authorized managed computer is required");
    if (!this.options.models.includes(request.model.id) || request.model.oauth)
      throw new Error("Unapproved Codex model route");
    if (context.signal.aborted) return;
    const owner = { controller };
    this.active.set(request.runId, owner);
    try {
      yield* this.ownedRun(request, context, owner);
    } finally {
      if (this.active.get(request.runId) === owner) this.active.delete(request.runId);
    }
  }

  async *ownedRun(request, context, owner) {
    const allowsImages = this.options.modalities?.[request.model.id]?.includes("image") === true;
    const effort = managedEffort(
      request.model.id,
      request.model.thinkingLevel,
      this.options.reasoning ?? {},
    );
    const preparation = request.nativeControl
      ? await request.nativeControl.prepare(nativeSessionDigest(request, allowsImages))
      : null;
    const finishNative = async (value) => {
      if (!preparation) return;
      try {
        await request.nativeControl.finish(value);
      } catch {
        getLogger().warn("Codex native session finish could not be recorded");
      }
    };
    let setup;
    try {
      if (context.signal.aborted) return;
      setup = await openSession({
        request,
        context,
        options: this.options,
        preparation,
        effort,
        allowsImages,
      });
    } catch (error) {
      if (!context.signal.aborted) throw error;
    } finally {
      if (!setup) await finishNative({ completed: false, paused: false });
    }
    if (!setup) return;
    const { workspace, watchRoots, readonly, session } = setup;
    let pendingWatches = 0;
    let closed;
    const close = () => (closed ??= Promise.resolve().then(() => session.close()));
    const deliveryUnknown = () =>
      new Error("ROST_TOOL_DELIVERY_UNKNOWN: Could not verify the tool result reached Codex.");
    let toolDelivery,
      postingToolResult = false;
    owner.close = close;
    const interrupt = () => {
      void close().catch(() => {
        getLogger().warn("Codex session close failed during interrupt");
      });
    };
    context.signal?.addEventListener("abort", interrupt, { once: true });
    const pending = new Map();
    let sequence = 0,
      threadId,
      turnId,
      completed = false,
      lastUsage;
    let finalizedPause = false;
    const toolCalls = new Set(),
      seenServerRequests = new Set(),
      registeredTools = new Map();
    let pause = false;
    const seenSteering = new Set(),
      deferrableSteering = new Set(),
      pendingSteering = new Set();
    const steeringUnknown = () =>
      new Error("ROST_STEERING_DELIVERY_UNKNOWN: Codex did not confirm the follow-up.");
    let nativeTools,
      nativeInstructions,
      models,
      skills,
      answer,
      reviewText = "",
      partialReview = false,
      reviewEntered = false,
      reviewAuxiliaryStartSeen = false,
      compacting = false,
      compactAcknowledged = false,
      compactCompleted = false,
      retiredCompactionTurn,
      forked = false,
      watching = false;
    const messagePhases = new Map();
    const plainText = preparation ? undefined : plainTextStream();
    const recordAnswer = (id, phase, text, complete = false) => {
      if (typeof id !== "string" || !id) throw new Error("Invalid Codex message identity");
      // Unknown phases are the legacy fallback. A declared terminal answer takes precedence.
      if (phase != null && phase !== "final_answer") {
        if (answer?.id === id) answer = undefined;
        return;
      }
      if (answer?.phase === "final_answer" && phase !== "final_answer") return;
      if (!complete && answer?.id === id && answer.complete) return;
      const content = complete || answer?.id !== id ? text : answer.text + text;
      if (Buffer.byteLength(content) > 64_000) throw new Error("Completion receipt cap");
      answer = { id, phase, text: content, complete };
    };
    let steeringPending,
      postingSteering = false,
      steeringDeferred = false,
      steeringPoll,
      steeringTimer,
      steeringFailure,
      terminalAwaitingSteer,
      steerDrainTimer,
      steerDrainExpired = false,
      finishing = false,
      closing = false;
    const returnFollowUps = async () => {
      if (!deferrableSteering.size || !request.deferSteering) return;
      const ids = [...deferrableSteering];
      // A failed write may have committed. Never repeat it during cleanup.
      deferrableSteering.clear();
      let confirmed = true;
      for (let start = 0; start < ids.length; start += 1000) {
        try {
          if ((await request.deferSteering(ids.slice(start, start + 1000))) === false)
            confirmed = false;
        } catch {
          confirmed = false;
        }
      }
      if (!confirmed)
        throw new Error("ROST_STEERING_REQUEUE_UNKNOWN: Follow-up queue update unconfirmed.");
    };
    const finishSteering = async () => {
      finishing = true;
      // Join any unfinished claim, but never wait for a POST after its RPC reply.
      if (!postingSteering) await steeringPoll;
      if (pendingSteering.size) throw steeringUnknown();
      if (steeringFailure) throw steeringFailure;
      await returnFollowUps();
    };
    const steeringText = (message) => {
      if (typeof message.text !== "string" || message.images?.length) return null;
      const speaker = request.promptSpeaker;
      const text = speaker ? neutralizeSpeakerLabels(message.text) : message.text;
      if (message.origin !== "user") return midTaskMessageFromPrompt(text, message.origin);
      const name = toolWireName("message_user");
      const reply = registeredTools.get(name);
      return midTaskMessagePrompt(
        speaker ? `[${speaker}]: ${text}` : text,
        Boolean(reply && !reply.denied),
        name,
      );
    };
    const canSteer = () =>
      !steeringDeferred &&
      !finishing &&
      !pause &&
      !closing &&
      !postingToolResult &&
      !toolDelivery &&
      !context.signal.aborted;
    const send = async (method, params, steeringId) => {
      context.signal.throwIfAborted();
      const id = ++sequence;
      // The app-server reply can arrive before the supervisor's send request returns.
      pending.set(id, { method, steeringId, expectedTurnId: params?.expectedTurnId });
      await session.send({ id, method, params });
    };
    const recordSteeringReply = (message, { steeringId, expectedTurnId }) => {
      if (
        message.result === undefined &&
        Number.isInteger(message.error?.code) &&
        typeof message.error.message === "string"
      ) {
        deferrableSteering.add(steeringId);
        steeringDeferred = true;
      } else if (message.error !== undefined || message.result?.turnId !== expectedTurnId) {
        throw steeringUnknown();
      }
      pending.delete(message.id);
      pendingSteering.delete(steeringId);
    };
    const usageEvent = () => ({
      type: "usage",
      provider: "codex-foundry",
      model: request.model.id,
      callId: [
        request.runId,
        "codex",
        ...(request.policyCorrection ? ["policy-correction"] : []),
        ...(preparation ? [threadId] : []),
        ...(request.nativeWorker ? ["helper", preparation.sessionKey] : []),
      ].join(":"),
      ...usageFromCodex(usageDelta(lastUsage, preparation?.previous?.usage)),
    });
    let usageAttempted = false;
    const accountUsage = async (event) => {
      if (!request.onUsage) return;
      usageAttempted = true;
      try {
        await request.onUsage(event);
        event.accounted = true;
      } catch (cause) {
        throw new Error(
          "ROST_USAGE_RECORD_FAILED: Rakazo could not save model usage. Check existing work before retrying.",
          { cause },
        );
      }
    };
    const { prepareQuestion, rejectQuestion } = questionHandlers(this.options, session, () =>
      accountUsage(usageEvent()),
    );
    const pauseNative = async ({ hostPause = false } = {}) => {
      if (!preparation) return;
      try {
        await close();
      } catch (error) {
        if (!hostPause) throw error;
        // The host already owns this pause; unconfirmed remote cleanup cannot undo it.
        getLogger().warn("Codex session cleanup could not be confirmed after a host pause");
      }
      try {
        await accountUsage(usageEvent());
      } finally {
        context.signal.throwIfAborted();
        await request.nativeControl.finish({
          completed: false,
          paused: true,
          threadId,
          turnId,
          usage: lastUsage,
        });
        finalizedPause = true;
        if (this.active.get(request.runId) === owner) this.active.delete(request.runId);
      }
    };
    const startTurn = async () => {
      turnId = undefined;
      answer = undefined;
      messagePhases.clear();
      await send(
        "turn/start",
        turnParams({ request, options: this.options, preparation, setup, effort, threadId }),
      );
    };
    const continueAfterCompaction = async () => {
      if (compacting && compactAcknowledged && compactCompleted) {
        retiredCompactionTurn = turnId;
        compacting = false;
        session.retireManagedModelStatus?.();
        await startTurn();
      }
    };
    const afterThread = async () => {
      if (preparation?.action === "compact") {
        compacting = true;
        await send("thread/compact/start", { threadId });
        return;
      }
      if (preparation?.action === "review") {
        const snapshot = await reviewSnapshot(request);
        if (context.signal.aborted) return;
        partialReview = snapshot.partialReview;
        await send("review/start", reviewParams(threadId, request, snapshot));
        return;
      }
      if (preparation && !watching) {
        watching = true;
        pendingWatches = watchRoots.size;
        for (const [watchId, path] of watchRoots) await send("fs/watch", { watchId, path });
        return;
      }
      await startTurn();
    };
    try {
      if (context.signal.aborted) return;
      await send("initialize", {
        clientInfo: { name: "rost_rakazo", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      });
      for await (let message of session.messages) {
        if (context.signal?.aborted) return;
        if (terminalAwaitingSteer) {
          if (steerDrainExpired) throw steeringUnknown();
          const call = message.method === undefined && pending.get(message.id);
          if (call?.method !== "turn/steer") continue;
          if (Buffer.byteLength(JSON.stringify(message)) > MAX_FRAME_BYTES) throw steeringUnknown();
          recordSteeringReply(message, call);
          if (pendingSteering.size) continue;
          clearTimeout(steerDrainTimer);
          message = terminalAwaitingSteer;
          terminalAwaitingSteer = undefined;
        }
        if (message[managedModelPhase]) {
          if (turnId && !compacting && !request.nativeWorker) {
            const label = {
              queued: "Model request queued",
              waiting_provider: `Waiting for ${request.model.id}`,
              checking_reply: "Checking the model reply",
            }[message[managedModelPhase]];
            if (label) yield { type: "progress", text: label };
          }
          continue;
        }
        if (!fitsSessionEvent(message, MAX_FRAME_BYTES)) throw new Error("Codex frame exceeds cap");
        if (message.id !== undefined && !message.method) {
          const call = pending.get(message.id);
          if (!call) throw new Error("Unmatched Codex response");
          const { method } = call;
          if (method === "turn/steer") {
            recordSteeringReply(message, call);
            continue;
          }
          pending.delete(message.id);
          if (method === "fs/watch") {
            await request.nativeControl.observe("watch", {
              watching: !message.error,
              ...(message.error ? { reason: "Native file watching unavailable" } : {}),
            });
            if (--pendingWatches === 0) await startTurn();
            continue;
          }
          if (message.error) throw rpcFailure(method, message.error);
          if (method === "thread/compact/start") {
            compactAcknowledged = true;
            await continueAfterCompaction();
            continue;
          }
          if (method === "initialize") {
            await session.send({ method: "initialized", params: {} });
            const { tools, developerInstructions } = registerThreadTools({
              request,
              options: this.options,
              preparation,
              setup,
              registeredTools,
            });
            nativeTools = tools;
            nativeInstructions = developerInstructions;
            if (preparation) {
              await send("model/list", { limit: 100, includeHidden: false });
              continue;
            }
            await send("thread/start", {
              model: request.model.id,
              cwd: workspace.cwd,
              approvalPolicy: "never",
              sandbox: readonly ? "read-only" : "workspace-write",
              ephemeral: true,
              experimentalRawEvents: false,
              developerInstructions,
              dynamicTools: tools,
            });
          } else if (method === "model/list") {
            models = message.result;
            await send("skills/list", { cwds: workspace.roots, forceReload: true });
          } else if (method === "skills/list") {
            skills = message.result;
            await send("configRequirements/read", {});
          } else if (method === "configRequirements/read") {
            await request.nativeControl.observe(
              "capabilities",
              boundedCapabilities(models, skills, message.result),
            );
            const common = {
              model: request.model.id,
              cwd: workspace.cwd,
              approvalPolicy: "never",
              sandbox: readonly ? "read-only" : "workspace-write",
              developerInstructions: nativeInstructions,
            };
            if (preparation.previous)
              await send("thread/resume", {
                ...common,
                threadId: preparation.previous.threadId,
                excludeTurns: true,
              });
            else
              await send("thread/start", {
                ...common,
                ephemeral: !preparation.persistent,
                dynamicTools: nativeTools,
                experimentalRawEvents: false,
              });
          } else if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
            const thread = message.result?.thread;
            const nextThreadId = thread?.id;
            if (
              method === "thread/fork" &&
              (typeof nextThreadId !== "string" ||
                !nextThreadId ||
                nextThreadId === threadId ||
                (thread.forkedFromId != null && thread.forkedFromId !== threadId))
            )
              throw new Error("Codex fork identity is missing or changed");
            if (typeof nextThreadId !== "string" || !nextThreadId)
              throw new Error("Codex thread identity is missing");
            if (method === "thread/resume" && nextThreadId !== preparation.previous.threadId)
              throw new Error("Native resume identity changed");
            threadId = nextThreadId;
            if (preparation?.action === "fork" && !forked) {
              forked = true;
              await send("thread/fork", {
                threadId,
                lastTurnId: preparation.previous.turnId,
                excludeTurns: true,
                approvalPolicy: "never",
                sandbox: "read-only",
              });
              continue;
            }
            if (effort)
              yield {
                type: "status",
                value: { configuration: { model: request.model.id, effort } },
              };
            await afterThread();
          } else if (method === "turn/start" || method === "review/start") {
            const started = message.result?.turn?.id;
            if (method === "review/start" && message.result?.reviewThreadId !== threadId)
              throw new Error("Codex review identity is missing or changed");
            if (
              typeof started !== "string" ||
              !started ||
              started === retiredCompactionTurn ||
              (turnId && turnId !== started)
            )
              throw new Error("Codex turn identity is missing or changed");
            turnId = started;
            if (
              request.claimSteering &&
              request.protectSteering &&
              request.deferSteering &&
              !steeringTimer
            )
              steeringTimer = setInterval(() => {
                if (steeringPending || pendingSteering.size || !canSteer()) return;
                steeringPending = true;
                steeringPoll = (async () => {
                  try {
                    const messages = await request.claimSteering([...seenSteering]);
                    for (const m of messages) {
                      if (!seenSteering.has(m.id)) deferrableSteering.add(m.id);
                    }
                    if (!canSteer()) return;
                    // The store may return the entire backlog. Bound work per poll,
                    // leaving untouched IDs eligible for the next poll or deferral.
                    for (const m of messages.slice(0, 16)) {
                      if (!canSteer()) break;
                      if (seenSteering.has(m.id)) continue;
                      seenSteering.add(m.id);
                      const text = steeringText(m);
                      if (text === null || Buffer.byteLength(text) > 32000) {
                        // Later messages can refer to this attachment or instruction.
                        // Keep the entire suffix for the normal follow-up turn.
                        steeringDeferred = true;
                        break;
                      }
                      if (!(await request.protectSteering(m.id))) {
                        deferrableSteering.delete(m.id);
                        continue;
                      }
                      if (!canSteer()) return;
                      deferrableSteering.delete(m.id);
                      pendingSteering.add(m.id);
                      postingSteering = true;
                      try {
                        await send(
                          "turn/steer",
                          {
                            threadId,
                            expectedTurnId: turnId,
                            input: [{ type: "text", text }],
                          },
                          m.id,
                        );
                      } catch {
                        // The POST response is not the Codex acknowledgement.
                        // Keep reading for the exact reply, and do not resend.
                      } finally {
                        postingSteering = false;
                      }
                      if (pendingSteering.has(m.id)) break;
                    }
                  } catch (error) {
                    // A confirmed requeue belongs to the next turn. Do not claim it again.
                    if (error instanceof SteeringRequeued) steeringDeferred = true;
                    else if (finishing || canSteer()) steeringFailure = error;
                  } finally {
                    steeringPending = false;
                  }
                })();
              }, 750);
          }
          continue;
        }
        const p = message.params ?? {};
        if (steeringFailure) throw steeringFailure;
        // App-scoped MCP startup notifications have no thread. Resume may also
        // publish read-only lifecycle metadata before its RPC response binds the ID.
        const notification = message.id === undefined;
        // Both the acknowledgement and terminal event were received before retiring this turn.
        // A late notification may be dropped; a server request still needs the active owner.
        if (notification && retiredCompactionTurn && p.threadId === threadId) {
          const notifiedTurn =
            message.method === "turn/started" || message.method === "turn/completed"
              ? p.turn?.id
              : p.turnId;
          if (
            notifiedTurn === retiredCompactionTurn &&
            (p.turnId === undefined || p.turnId === notifiedTurn)
          )
            continue;
        }
        if (
          notification &&
          p.threadId === null &&
          ["mcpServer/startupStatus/updated", "mcpServer/oauthLogin/completed"].includes(
            message.method,
          )
        )
          continue;
        const resuming = [...pending.values()].some(({ method }) => method === "thread/resume")
          ? preparation?.previous?.threadId
          : undefined;
        if (
          notification &&
          !threadId &&
          typeof resuming === "string" &&
          p.threadId === resuming &&
          ["thread/status/changed", "warning", "mcpServer/startupStatus/updated"].includes(
            message.method,
          )
        )
          continue;
        if (p.threadId !== undefined && p.threadId !== threadId)
          throw new Error("Cross-thread Codex event");
        if (p.turnId !== undefined && turnId && p.turnId !== turnId)
          throw new Error("Cross-turn Codex event");
        if (toolDelivery) {
          if (!notification || message.method === "turn/completed") throw deliveryUnknown();
          if (
            message.method === "item/completed" &&
            p.item?.type === "dynamicToolCall" &&
            p.item.id === toolDelivery.callId
          ) {
            if (
              p.threadId !== threadId ||
              p.turnId !== turnId ||
              p.item.tool !== toolDelivery.tool ||
              p.item.namespace != null ||
              p.item.error != null ||
              p.item.status !== (toolDelivery.result.success ? "completed" : "failed") ||
              p.item.success !== toolDelivery.result.success ||
              !isDeepStrictEqual(p.item.contentItems, toolDelivery.result.contentItems)
            )
              throw deliveryUnknown();
            clearTimeout(toolDelivery.timer);
            toolDelivery = undefined;
          } else if (message.method !== "serverRequest/resolved") continue;
        }
        // The pinned server allocates these IDs once per process. They are independent of
        // both model tool-call IDs and our outgoing RPC IDs.
        if (notification && message.method === "serverRequest/resolved") {
          if (!threadId || p.threadId !== threadId || !validServerRequestId(p.requestId))
            throw new Error("ROST_NATIVE_REQUEST_INVALID: Invalid Codex request resolution.");
          seenServerRequests.add(p.requestId);
          continue;
        }
        if (!notification) {
          if (!validServerRequestId(message.id))
            throw new Error("ROST_NATIVE_REQUEST_INVALID: Invalid Codex server request ID.");
          if (seenServerRequests.has(message.id))
            throw new Error(
              "ROST_NATIVE_REQUEST_INVALID: Repeated or resolved Codex server request.",
            );
          seenServerRequests.add(message.id);
        }
        if (message.method === "item/tool/call" && message.id !== undefined) {
          if (!turnId || p.threadId !== threadId || p.turnId !== turnId)
            throw new Error("Tool call is not bound to the active turn");
          if (compacting) throw new Error("Codex requested a tool during context compaction");
          const registered =
            (p.namespace === undefined || p.namespace === null) && registeredTools.get(p.tool);
          if (!registered || typeof p.callId !== "string" || toolCalls.has(p.callId))
            throw new Error("Unknown or repeated Codex tool call");
          const { tool, wrapped } = registered;
          toolCalls.add(p.callId);
          if (registered.denied) {
            // A saved or stale catalog can name a tool outside the current read-only lane.
            await session.send({
              id: message.id,
              result: {
                contentItems: [
                  { type: "inputText", text: "This mode denies the tool. No action executed." },
                ],
                success: false,
              },
            });
            continue;
          }
          if (!p.arguments || typeof p.arguments !== "object" || Array.isArray(p.arguments))
            throw new Error("Invalid Codex tool arguments");
          if (wrapped && Object.keys(p.arguments).join(",") !== "payload")
            throw new Error("Invalid Codex tool argument envelope");
          let args = wrapped ? p.arguments.payload : p.arguments;
          const paths = canonicalToolPaths(tool.name, args, workspace);
          if (paths.error) {
            await session.send({
              id: message.id,
              result: {
                success: false,
                contentItems: [{ type: "inputText", text: JSON.stringify(paths.error) }],
              },
            });
            continue;
          }
          args = paths.args;
          if (!args || typeof args !== "object" || Array.isArray(args))
            throw new Error("Invalid Codex tool arguments");
          const executionId = `${request.runId}:codex:${p.callId}`;
          yield { type: "tool", name: tool.name, args, executionId };
          if (context.signal.aborted) return;
          let result;
          if (preparation && ["workspace_read", "workspace_list"].includes(tool.name)) {
            result = await nativeReadResult(request, preparation, tool, args);
          } else if (tool.name === "ask_user" || tool.name === "ask_form") {
            const parsed = prepareQuestion(() => questionEvent(args));
            if (!parsed.success) {
              await rejectQuestion(message, parsed);
              continue;
            }
            pause = true;
            await pauseNative();
            yield parsed.data;
            if (preparation) return;
            result = {
              content: [
                { type: "inputText", text: "Waiting for the authenticated user's answer." },
              ],
              success: true,
            };
          } else if (tool.name === "run_subagent") {
            if (!request.runHelper) throw new Error("Qualified helper runtime unavailable");
            yield {
              type: "subagent",
              agentId: executionId,
              name: String(args.name ?? "Analysis helper"),
              task: String(args.task ?? ""),
              status: "running",
            };
            if (context.signal.aborted) return;
            try {
              const helper = await request.runHelper(args, executionId);
              if (context.signal.aborted) return;
              yield {
                type: "subagent",
                agentId: executionId,
                name: helper.name,
                task: String(args.task ?? ""),
                status: "completed",
                result: helper.text,
              };
              result = {
                contentItems: [{ type: "inputText", text: JSON.stringify(helper) }],
                success: true,
              };
            } catch (error) {
              if (error instanceof NativeAttemptLostError) throw error;
              if (context.signal.aborted) return;
              yield {
                type: "subagent",
                agentId: executionId,
                name: String(args.name ?? "Analysis helper"),
                task: "Explicit task",
                status: "failed",
              };
              result = {
                contentItems: [
                  {
                    type: "inputText",
                    text: "Helper failed or requires review. No automatic retry or action.",
                  },
                ],
                success: false,
              };
            }
          } else {
            if (!request.executeTool) throw new Error("Codex tool dispatcher unavailable");
            const activityKind =
              tool.name === "shell"
                ? "command"
                : tool.name === "write_file"
                  ? "file_change"
                  : "tool";
            yield {
              type: "status",
              value: { activity: { kind: activityKind, status: "running" } },
            };
            if (context.signal.aborted) return;
            const started = Date.now();
            let value, failure;
            let pausedForInput = false;
            try {
              value = await request.executeTool(tool.name, args, executionId, tool.route);
              pausedForInput = isInternalTermination(value) && isToolPauseResult(value);
            } catch (error) {
              value = !context.signal?.aborted && missingWorkspaceFile(tool.name, error);
              if (!value) {
                failure = error;
                throw error;
              }
              failure = new Error(value.error);
            } finally {
              try {
                // Keep the host's synchronous bookkeeping, but do not block a result or
                // a durable pause on delivery of the completion audit event.
                const audit = request.onToolCompleted?.({
                  name: tool.name,
                  executionId,
                  durationMs: Math.max(0, Date.now() - started),
                  result: value,
                  error: failure,
                  ...(pausedForInput ? { paused: true } : {}),
                });
                void Promise.resolve(audit).catch(() => {
                  getLogger().warn("Codex tool completion could not be recorded");
                });
              } catch {
                getLogger().warn("Codex tool completion could not be recorded");
              }
            }
            if (context.signal.aborted) return;
            if (pausedForInput) {
              // The executor can stop consuming as soon as a tool asks for approval.
              // Persist the pause before yielding or sending the provider another result.
              pause = true;
              await pauseNative({ hostPause: true });
              return;
            }
            if (isTerminatingReplyResult(value)) {
              const text = terminatingReplyText(value);
              if (!text) throw new Error("The terminating tool did not provide a reply");
              await finishSteering();
              await close();
              await accountUsage(usageEvent());
              context.signal.throwIfAborted();
              // Rakazo has an answer, but the paused native tool turn itself never completed.
              yield { type: "done", text };
              return;
            }
            result = toolResult(tool, value, allowsImages);
            yield {
              type: "status",
              value: {
                activity: {
                  kind: activityKind,
                  status: result.success ? "completed" : "failed",
                  durationMs: Math.max(0, Date.now() - started),
                },
              },
            };
          }
          // The dynamic-tool wire schema uses contentItems, not model output text.
          if (context.signal.aborted) return;
          if (result.content) {
            result.contentItems = result.content;
            delete result.content;
          }
          const wireResult = boundedToolResult(result, tool.name, executionId);
          postingToolResult = true;
          try {
            await session.send({ id: message.id, result: wireResult });
          } catch (error) {
            if (context.signal.aborted) return;
            if (pause || !runtimePostMayHaveArrived(error)) throw deliveryUnknown();
            // The HTTP POST is never repeated. Only the pinned app-server's exact tool result can confirm delivery.
            const timer = setTimeout(() => {
              void close().catch(() => {});
            }, 10_000);
            timer.unref?.();
            toolDelivery = { timer, callId: p.callId, tool: p.tool, result: wireResult };
          } finally {
            postingToolResult = false;
          }
          if (pause) return;
        } else if (message.method === "item/tool/requestUserInput" && message.id !== undefined) {
          if (!turnId || p.threadId !== threadId || p.turnId !== turnId)
            throw new Error("Unbound native question");
          if (compacting) throw new Error("Codex requested a question during context compaction");
          const parsed = prepareQuestion(() => codexQuestion(p));
          if (!parsed.success) {
            await rejectQuestion(message, parsed, true);
            continue;
          }
          pause = true;
          await pauseNative();
          yield parsed.data;
          return;
        } else if (message.id !== undefined) {
          // Tool consent cannot be turned into policy-owner approval.
          await session.send({
            id: message.id,
            error: { code: -32601, message: "Unsupported server request" },
          });
          throw new Error("Codex requested an unsupported approval or interaction");
        } else if (message.method === "turn/started") {
          const started = p.turn?.id;
          // The pinned CLI emits one auxiliary start after entering inline review.
          // All review items and its terminal event still use the review/start RPC ID.
          if (
            preparation?.action === "review" &&
            reviewEntered &&
            !reviewAuxiliaryStartSeen &&
            p.threadId === threadId &&
            typeof started === "string" &&
            started &&
            started !== turnId &&
            p.turn.status === "inProgress" &&
            Array.isArray(p.turn.items) &&
            p.turn.items.length === 0
          ) {
            reviewAuxiliaryStartSeen = true;
            continue;
          }
          if (
            p.threadId !== threadId ||
            typeof started !== "string" ||
            !started ||
            (turnId && turnId !== started) ||
            (!turnId &&
              !compacting &&
              ![...pending.values()].some(
                ({ method }) => method === "turn/start" || method === "review/start",
              ))
          )
            throw new Error("Unsolicited Codex turn");
          turnId = started;
        } else if (message.method === "item/agentMessage/delta") {
          if (!turnId || p.threadId !== threadId || p.turnId !== turnId)
            throw new Error("Unbound Codex text event");
          if (typeof p.delta !== "string") throw new Error("Invalid Codex text event");
          if (preparation) {
            const phase = messagePhases.get(p.itemId);
            if (phase === "commentary") yield { type: "text", text: p.delta };
            else recordAnswer(p.itemId, phase, p.delta);
          } else {
            const text = plainText(p.itemId, p.delta, false);
            if (text) yield { type: "text", text };
          }
        } else if (message.method === "thread/tokenUsage/updated") {
          if (p.threadId !== threadId || p.turnId !== turnId)
            throw new Error("Unbound Codex usage event");
          lastUsage = p.tokenUsage?.total;
          const value = statusFromCodex(message.method, {
            ...p,
            tokenUsage: {
              ...p.tokenUsage,
              total: usageDelta(lastUsage, preparation?.previous?.usage),
            },
          });
          if (value?.usage) value.usage.scope = "turn";
          if (value) yield { type: "status", value };
        } else if (message.method === "turn/plan/updated") {
          if (p.threadId !== threadId || p.turnId !== turnId)
            throw new Error("Unbound Codex plan event");
          const value = statusFromCodex(message.method, p);
          if (value) yield { type: "status", value };
        } else if (message.method === "turn/completed") {
          if (p.threadId !== threadId) throw new Error("Unbound Codex terminal event");
          if (!turnId || p.turn?.id !== turnId)
            throw new Error("Codex turn identity is missing or changed");
          if (!compacting) {
            finishing = true;
            if (pendingSteering.size) {
              // A terminal notification can precede the independent turn/steer reply.
              terminalAwaitingSteer = message;
              steerDrainTimer = setTimeout(() => {
                steerDrainExpired = true;
                void close().catch(() => getLogger().warn("Codex steering drain close failed"));
              }, 10_000);
              continue;
            }
          }
          if (p.turn.status !== "completed") throw runtimeFailure(p.turn.error);
          if (compacting) {
            if (compactCompleted) throw new Error("Codex repeated the compaction terminal event");
            compactCompleted = true;
            await continueAfterCompaction();
            continue;
          }
          await finishSteering();
          const event = usageEvent();
          await accountUsage(event);
          if (context.signal.aborted) return;
          yield event;
          if (context.signal.aborted) return;
          if (preparation) {
            const finalText = answer?.text ?? "";
            if (preparation.action === "review") {
              if (reviewAuxiliaryStartSeen && !reviewText)
                throw new Error("Codex review ended without a final review item");
              const text =
                (partialReview
                  ? "Partial review: some source files were not included in the snapshot.\n\n"
                  : "") + (reviewText || finalText);
              await request.nativeControl.observe("review", {
                text,
                policyApprovalGranted: false,
              });
              if (context.signal.aborted) return;
              yield { type: "text", text };
            } else if (request.nativeWorker) yield { type: "text", text: finalText };
            else {
              let parsedReceipt;
              try {
                parsedReceipt = JSON.parse(finalText);
              } catch {
                throw runtimeFailure({ code: "INFERENCE_RESPONSE_INVALID" });
              }
              const receipt = await request.nativeControl.receipt(parsedReceipt);
              if (context.signal.aborted) return;
              yield { type: "text", text: receipt.message };
            }
          }
          if (context.signal.aborted) return;
          completed = true;
          yield { type: "done" };
          return;
        } else if (preparation && message.method === "turn/diff/updated") {
          await request.nativeControl.observe(
            "diff",
            safeNativeDiff(
              p.diff,
              workspace.roots.map((root) => root.slice("/home/rakazo/".length)),
            ),
          );
        } else if (preparation && message.method === "fs/changed") {
          const root = watchRoots.get(p.watchId);
          if (!root || !Array.isArray(p.changedPaths))
            throw new Error("Unscoped native file notification");
          await request.nativeControl.observe("files", {
            changedPaths: p.changedPaths
              .filter(
                (x) =>
                  typeof x === "string" &&
                  x.startsWith(root + "/") &&
                  !x.split("/").some((s) => s === ".." || s.startsWith(".")),
              )
              .slice(0, 200)
              .map((x) => x.slice("/home/rakazo/".length)),
            observedAt: Date.now(),
            policyApprovalGranted: false,
          });
        } else if (message.method === "item/started" || message.method === "item/completed") {
          if (!turnId || p.threadId !== threadId || p.turnId !== turnId)
            throw new Error("Unbound Codex item event");
          if (compacting) continue;
          if (plainText && p.item?.type === "agentMessage" && message.method === "item/completed") {
            if (typeof p.item.text === "string") {
              const text = plainText(p.item.id, p.item.text, true);
              if (text) yield { type: "text", text };
            }
          } else if (preparation && p.item?.type === "agentMessage") {
            const { id, text } = p.item;
            const phase = p.item.phase ?? messagePhases.get(id);
            messagePhases.set(id, phase);
            if (message.method === "item/completed" && typeof text === "string")
              recordAnswer(id, phase, text, true);
            else if (phase === "final_answer" && answer?.id !== id) recordAnswer(id, phase, "");
          }
          if (preparation?.action === "review" && message.method === "item/completed") {
            if (p.item?.type === "enteredReviewMode") reviewEntered = true;
            if (p.item?.type === "exitedReviewMode" && typeof p.item.review === "string")
              reviewText = p.item.review.slice(0, 12000);
          }
          const value = statusFromCodex(message.method, p);
          if (value) yield { type: "status", value };
        } else if (message.method === "error") {
          if (p.threadId !== threadId || typeof p.turnId !== "string")
            throw new Error("Unbound Codex error event");
          // A retry notification is not a terminal failure. The adapter never starts a new turn.
          if (p.willRetry === true) continue;
          throw runtimeFailure(p.error);
        } else if (message.method === "model/rerouted") {
          throw new Error("ROST_MODEL_ROUTE_CHANGED: Unapproved model rerouting was blocked.");
        }
      }
      if (!context.signal.aborted && !completed && !pause)
        throw new Error("Codex stream ended without a terminal event");
    } catch (error) {
      if (!context.signal.aborted) {
        if (toolDelivery) throw deliveryUnknown();
        if (pendingSteering.size) throw steeringUnknown();
        throw error;
      }
    } finally {
      closing = true;
      clearTimeout(toolDelivery?.timer);
      clearTimeout(steerDrainTimer);
      if (steeringTimer) clearInterval(steeringTimer);
      context.signal?.removeEventListener("abort", interrupt);
      try {
        // The RPC reply can precede the HTTP POST response. Abort outstanding
        // transport I/O before joining the poll; the finalizer awaits this same close.
        if (steeringPending && !finalizedPause) void close().catch(() => {});
        await steeringPoll;
        await returnFollowUps();
      } finally {
        try {
          if (lastUsage && !usageAttempted) {
            try {
              await accountUsage(usageEvent());
            } catch {
              getLogger().warn("Codex failed turn usage could not be recorded");
            }
          }
          if (!finalizedPause)
            await finishNative({ completed, paused: false, threadId, turnId, usage: lastUsage });
        } finally {
          if (!finalizedPause)
            await close().catch(() => {
              getLogger().warn("Codex session close failed");
            });
        }
      }
    }
  }
}
