import { createHash } from "node:crypto";
import type { ComputerRef } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { materializeCurrentTurnFiles } from "./storage/thread-artifacts.js";

beforeEach(() => vi.stubEnv("AGENT_RUNTIME", "codex"));
afterEach(() => vi.unstubAllEnvs());
const computer = async (): Promise<ComputerRef> => ({
  id: "computer",
  botId: "bot",
  kind: "docker",
  providerRef: "fixture",
});

function fixture(change: Record<string, unknown> = {}) {
  const bytes = new Uint8Array([80, 75, 3, 4]);
  const row = {
    id: "upload-1",
    name: "../client roster.xlsx",
    size: bytes.byteLength,
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    storageKey: "owned-object",
    hash: createHash("sha256").update(bytes).digest("hex"),
    ...change,
  };
  const findMany = vi.fn(async () => [row]);
  const files = new Map<string, Uint8Array>();
  const readFile = vi.fn(async (_computer: ComputerRef, path: string) => {
    const data = files.get(path);
    if (!data) throw new Error("sandbox file read failed: 404");
    return data;
  });
  const writeFile = vi.fn(
    async (_computer: ComputerRef, file: { path: string; content: Uint8Array }) => {
      files.set(file.path, file.content);
    },
  );
  const context = {
    spaceId: "space",
    userId: "owner",
    botId: "bot",
    operationId: "run",
    traceId: "run",
    signal: new AbortController().signal,
  };
  return {
    row,
    bytes,
    writeFile,
    readFile,
    files,
    findMany,
    context,
    deps: {
      prisma: { artifact: { findMany } },
      artifacts: { get: vi.fn(async () => bytes) },
      sandbox: { writeFile, readFile },
    } as unknown as Parameters<typeof materializeCurrentTurnFiles>[0],
  };
}

function block(row: ReturnType<typeof fixture>["row"]) {
  return {
    kind: "file" as const,
    artifactId: row.id,
    name: row.name,
    size: row.size,
    mimeType: row.mimeType,
  };
}

it("checks every current attachment exists before writing any file", async () => {
  const f = fixture();
  const start = vi.fn(computer);
  await expect(
    materializeCurrentTurnFiles(
      f.deps,
      [block(f.row), { ...block(f.row), artifactId: "unavailable" }],
      { context: f.context, computer: start, computerMode: "dedicated" },
    ),
  ).rejects.toThrow("RAKAZO_INPUT_ATTACHMENT_UNAVAILABLE");
  expect(start).not.toHaveBeenCalled();
  expect(f.writeFile).not.toHaveBeenCalled();
});

it("rejects a managed copy when saved bytes do not match the upload", async () => {
  const f = fixture();
  f.writeFile.mockImplementationOnce(async (_computer, file) => {
    f.files.set(file.path, new Uint8Array([0, 75, 3, 4]));
  });
  await expect(
    materializeCurrentTurnFiles(f.deps, [block(f.row)], {
      context: f.context,
      computer,
      computerMode: "dedicated",
    }),
  ).rejects.toThrow("RAKAZO_INPUT_ATTACHMENT_COPY_UNVERIFIED");
  expect(f.writeFile).toHaveBeenCalledOnce();
  expect(f.readFile).toHaveBeenCalledTimes(2);
});

it("checks all attachment sizes before fetching or copying any input", async () => {
  const f = fixture();
  const oversized = { ...f.row, id: "second", size: 1025 };
  f.findMany.mockResolvedValue([f.row, oversized]);
  const start = vi.fn(computer);
  await expect(
    materializeCurrentTurnFiles(
      { ...f.deps, maxUploadSizeBytes: 1024 },
      [block(f.row), block(oversized)],
      { context: f.context, computer: start, computerMode: "dedicated" },
    ),
  ).rejects.toThrow("RAKAZO_INPUT_ATTACHMENT_TOO_LARGE");
  expect(start).not.toHaveBeenCalled();
  expect(f.deps.artifacts.get).not.toHaveBeenCalled();
});

it("reports missing stored bytes as an unavailable upload without exposing the storage path", async () => {
  const f = fixture();
  vi.mocked(f.deps.artifacts.get).mockRejectedValueOnce(
    Object.assign(new Error("/private/fixture.xlsx"), { code: "ENOENT" }),
  );
  const result = materializeCurrentTurnFiles(f.deps, [block(f.row)], {
    context: f.context,
    computer,
    computerMode: "dedicated",
  });
  await expect(result).rejects.toThrow("RAKAZO_INPUT_ATTACHMENT_UNAVAILABLE");
  await expect(result).rejects.not.toThrow("/private/");
  expect(f.writeFile).not.toHaveBeenCalled();
});

it("reuses only an existing managed copy that matches the stored upload", async () => {
  const f = fixture();
  const path = "workspace/inputs/uploads/upload-1.xlsx";
  const inputs = { context: f.context, computer, computerMode: "dedicated" as const };
  f.files.set(path, new Uint8Array([0, 75, 3, 4]));
  await expect(materializeCurrentTurnFiles(f.deps, [block(f.row)], inputs)).resolves.toHaveLength(
    1,
  );
  expect(f.writeFile).toHaveBeenCalledOnce();
  await expect(materializeCurrentTurnFiles(f.deps, [block(f.row)], inputs)).resolves.toHaveLength(
    1,
  );
  expect(f.writeFile).toHaveBeenCalledOnce();
  expect(f.files.get(path)).toEqual(f.bytes);
  expect(f.deps.artifacts.get).toHaveBeenCalledOnce();
});

it("stages owned dedicated uploads directly into the report-compatible workspace using artifact IDs", async () => {
  const f = fixture();
  const result = await materializeCurrentTurnFiles(
    f.deps,
    [
      {
        kind: "file",
        artifactId: f.row.id,
        name: f.row.name,
        size: f.row.size,
        mimeType: f.row.mimeType,
      },
    ],
    { context: f.context, computer, computerMode: "dedicated" },
  );
  expect(f.findMany).toHaveBeenCalledWith({
    where: { id: { in: ["upload-1"] }, spaceId: "space", userId: "owner", checkpointHidden: false },
  });
  expect(result[0]!.path).toBe("workspace/inputs/uploads/upload-1.xlsx");
  expect(f.writeFile).toHaveBeenCalledOnce();
  expect(f.writeFile.mock.calls[0]?.[1]).toMatchObject({ path: result[0]!.path, content: f.bytes });
  expect(result[0]!.path).not.toContain("..");
});

it.each([{ hash: "0".repeat(64) }, { size: 99 }])(
  "rejects mismatched upload metadata before any workspace write",
  async (change) => {
    const f = fixture(change);
    await expect(
      materializeCurrentTurnFiles(
        f.deps,
        [
          {
            kind: "file",
            artifactId: f.row.id,
            name: f.row.name,
            size: f.row.size,
            mimeType: f.row.mimeType,
          },
        ],
        { context: f.context, computer, computerMode: "dedicated" },
      ),
    ).rejects.toThrow("Attached file integrity check failed");
    expect(f.writeFile).not.toHaveBeenCalled();
  },
);

it("keeps the upstream shared-team path convention unchanged", async () => {
  const f = fixture();
  const result = await materializeCurrentTurnFiles(
    f.deps,
    [
      {
        kind: "file",
        artifactId: f.row.id,
        name: f.row.name,
        size: f.row.size,
        mimeType: f.row.mimeType,
      },
    ],
    { context: f.context, computer, computerMode: "team" },
  );
  expect(result[0]!.path).toBe("attachments/upload-1.xlsx");
  expect(f.writeFile.mock.calls[0]?.[1]).toMatchObject({
    path: "bots/bot/attachments/upload-1.xlsx",
  });
});
