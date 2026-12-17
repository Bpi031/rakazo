import type { AdapterContext } from "@rakazo/adapter-kit";
import { expect, it, vi } from "vitest";
import type { NativeRosterDraftProfile } from "./roster-native-draft.js";
import { nativeRosterDraftPreparation, nativeRosterDraftVerifier } from "./roster-native-draft.js";
import type { QualifiedRosterHost } from "./roster-native-launcher.js";

const owner = { userId: "user", spaceId: "space", botId: "bot" };
const context: AdapterContext = {
  ...owner,
  operationId: "fixture",
  traceId: "trace",
  signal: new AbortController().signal,
};
const out = "rost-reviewed-jobs/" + "a".repeat(64);
const request = {
  computerId: "dedicated",
  kind: "roster_document" as const,
  caseMonth: "2027-01",
  reviewDigest: "b".repeat(64),
  binding: "c".repeat(64),
  solutionSha256: "d".repeat(64),
  out,
  filePath: out + "/exports/roster.docx",
};
const installed: NativeRosterDraftProfile = {
  profile: "ordinary_native",
  reviewDigest: request.reviewDigest,
  verifierSha256: "e".repeat(64),
  decoders: {
    assignment_draft: { file: "wards.py", sha256: "1".repeat(64) },
    call_list_draft: { file: "calls.py", sha256: "2".repeat(64) },
    roster_document: { file: "roster.py", sha256: "3".repeat(64) },
  },
};
const proof = {
  schema: "rakazo/roster-draft-readback/v1",
  kind: request.kind,
  reviewDigest: request.reviewDigest,
  binding: request.binding,
  solutionSha256: request.solutionSha256,
  sha256: "4".repeat(64),
};
function fixture(result: unknown = proof) {
  const executeOwned = vi.fn<QualifiedRosterHost["executeOwned"]>(async function* () {
    yield { type: "stdout", data: JSON.stringify(result) };
    yield { type: "exit", code: 0 };
  });
  const host = {
    computerId: request.computerId,
    launcherSha256: "f".repeat(64),
    engineSha256: "6".repeat(64),
    executeOwned,
  };
  return { host, executeOwned, verify: nativeRosterDraftVerifier(owner, host, [installed]) };
}
it("uses only the installed decoder for the approved review, draft type and computer", async () => {
  const { verify, executeOwned } = fixture();
  expect(verify.supportsReview({ ...owner, ...request })).toBe(true);
  expect(await verify(request, context)).toEqual(proof);
  expect(executeOwned).toHaveBeenCalledOnce();
  const [command] = executeOwned.mock.calls[0]!;
  expect(command.argv.slice(0, 3)).toEqual(["/opt/office-python/bin/python3", "-I", "-c"]);
  expect(JSON.parse(Buffer.from(command.argv[4]!, "base64").toString("utf8"))).toEqual({
    profile: installed.profile,
    kind: request.kind,
    reviewDigest: request.reviewDigest,
    binding: request.binding,
    solutionSha256: request.solutionSha256,
    out,
    filePath: request.filePath,
    engineSha256: "6".repeat(64),
    verifierSha256: installed.verifierSha256,
    decoderFile: "roster.py",
    decoderSha256: "3".repeat(64),
  });
});

it("does not invoke the host for another owner, review, job or path", async () => {
  const { verify, executeOwned } = fixture();
  for (const changed of [
    { computerId: "another" },
    { reviewDigest: "7".repeat(64) },
    { filePath: "workspace/unrelated.docx" },
    { filePath: out + "/exports/../outside.docx" },
    { filePath: out + "/exports/not-a-document.xlsx" },
  ])
    expect(await verify({ ...request, ...changed }, context)).toBeUndefined();
  expect(await verify(request, { ...context, botId: undefined })).toBeUndefined();
  expect(await verify(request, { ...context, userId: "another" })).toBeUndefined();
  expect(executeOwned).not.toHaveBeenCalled();
});

it("rejects ambiguous profile configuration and receipts unbound to the candidate", async () => {
  const { host, verify } = fixture({ ...proof, solutionSha256: "5".repeat(64) });
  expect(() => nativeRosterDraftVerifier(owner, host, [installed, installed])).toThrow("Ambiguous");
  expect(() =>
    nativeRosterDraftVerifier(owner, host, [
      {
        ...installed,
        decoders: { ...installed.decoders, assignment_draft: installed.decoders.call_list_draft },
      },
    ]),
  ).toThrow("distinct decoder");
  expect(await verify(request, context)).toBeUndefined();
});

it("prepares only the installed renderer's fixed file, and verifies its receipt separately", async () => {
  const filePath = out + "/exports/roster_document.docx";
  const locator = {
    schema: "rakazo/roster-draft-prepared/v1",
    kind: request.kind,
    reviewDigest: request.reviewDigest,
    binding: request.binding,
    solutionSha256: request.solutionSha256,
    filePath,
  };
  const { host, executeOwned } = fixture(locator);
  const cfg = {
    ...installed,
    renderers: {
      assignment_draft: { file: "render_wards.py", sha256: "6".repeat(64) },
      call_list_draft: { file: "render_calls.py", sha256: "7".repeat(64) },
      roster_document: { file: "render_roster.py", sha256: "8".repeat(64) },
    },
  };
  const prepare = nativeRosterDraftPreparation(owner, host, [cfg]);
  const draft = { ...request, ...owner };
  expect(nativeRosterDraftPreparation(owner, host, [installed]).supportsReview(draft)).toBe(false);
  expect(await prepare(draft, { ...context, spaceId: "other" })).toBeUndefined();
  expect(executeOwned).not.toHaveBeenCalled();
  expect(await prepare(draft, context)).toBe(filePath);
  const [command] = executeOwned.mock.calls[0]!;
  expect(JSON.parse(Buffer.from(command.argv[4]!, "base64").toString("utf8"))).toMatchObject({
    operation: "prepare",
    filePath,
    rendererFile: "render_roster.py",
    rendererSha256: "8".repeat(64),
  });
  const bad = fixture({ ...locator, filePath: out + "/exports/other.docx" });
  expect(
    await nativeRosterDraftPreparation(owner, bad.host, [cfg])(draft, context),
  ).toBeUndefined();
  expect(() =>
    nativeRosterDraftPreparation(owner, host, [
      {
        ...cfg,
        renderers: { ...cfg.renderers, roster_document: installed.decoders.roster_document },
      },
    ]),
  ).toThrow("must be separate");
});
