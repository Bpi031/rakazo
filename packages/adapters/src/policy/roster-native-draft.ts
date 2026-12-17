import { rosterDraftKind } from "@rakazo/contracts";
import { z } from "zod";
import { readManagedRuntimeAsset } from "../storage/managed-runtime-assets.js";
import { hex } from "./policy-workflow-input.js";
import type {
  QualifiedRosterDraftPreparation,
  QualifiedRosterDraftVerifier,
  RosterDraftReview,
  RosterDraftVerifier,
} from "./roster-delivery.js";
import { isOwnedDraftPath, rosterReadbackReceipt } from "./roster-delivery.js";
import { ownedRosterOutputId } from "./roster-launch.js";
import type { QualifiedRosterHost } from "./roster-native-launcher.js";

export const nativeRosterDraftProfile = z
  .strictObject({
    profile: z.literal("ordinary_native"),
    reviewDigest: hex,
    verifierSha256: hex,
    decoders: z.record(
      rosterDraftKind,
      z.strictObject({
        file: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}\.py$/u),
        sha256: hex,
      }),
    ),
    renderers: z
      .record(
        rosterDraftKind,
        z.strictObject({
          file: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}\.py$/u),
          sha256: hex,
        }),
      )
      .optional(),
  })
  .refine(
    (profile) =>
      new Set(Object.values(profile.decoders).map((rule) => rule.sha256)).size ===
      rosterDraftKind.options.length,
    "Pin a distinct decoder for each draft type.",
  )
  .refine(
    (profile) =>
      !profile.renderers ||
      Object.values(profile.renderers).every(
        (renderer) =>
          !Object.values(profile.decoders).some((decoder) => decoder.sha256 === renderer.sha256),
      ),
    "Draft renderers and independent decoders must be separate installed assets.",
  );

export type NativeRosterDraftProfile = z.infer<typeof nativeRosterDraftProfile>;
type Owner = { spaceId: string; userId: string; botId: string };
const preparedReceipt = z.strictObject({
  schema: z.literal("rakazo/roster-draft-prepared/v1"),
  kind: rosterDraftKind,
  binding: hex,
  reviewDigest: hex,
  solutionSha256: hex,
  filePath: z.string(),
});

function profileCatalog(
  owner: Owner,
  host: QualifiedRosterHost,
  profiles: readonly NativeRosterDraftProfile[],
) {
  const configured = new Map<string, NativeRosterDraftProfile>();
  for (const raw of profiles) {
    const profile = nativeRosterDraftProfile.parse(raw);
    if (configured.has(profile.reviewDigest))
      throw new Error("Ambiguous installed roster profile.");
    configured.set(profile.reviewDigest, profile);
  }
  const supportsReview = (review: RosterDraftReview) =>
    configured.has(review.reviewDigest) &&
    review.computerId === host.computerId &&
    owner.spaceId === review.spaceId &&
    owner.userId === review.userId &&
    owner.botId === review.botId;
  return { configured, supportsReview };
}

async function nativeDraftOperation(
  host: QualifiedRosterHost,
  payload: unknown,
  context: Parameters<RosterDraftVerifier>[1],
  operationId: string,
) {
  const encode = (raw: string) => Buffer.from(raw, "utf8").toString("base64");
  let output = "";
  let exit: number | undefined;
  context.signal.throwIfAborted();
  for await (const event of host.executeOwned(
    {
      argv: [
        "/opt/office-python/bin/python3",
        "-I",
        "-c",
        readManagedRuntimeAsset("policy-roster-readback.py"),
        encode(JSON.stringify(payload)),
        encode(readManagedRuntimeAsset("rost-job-observer.py")),
      ],
      cwd: "/home/rakazo",
      timeoutMs: 45_000,
      unsetEnv: ["PYTHONPATH", "PYTHONHOME", "LD_PRELOAD"],
    },
    {
      ...context,
      operationId,
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(50_000)]),
    },
  )) {
    if (event.type === "stdout") {
      output += event.data;
      if (Buffer.byteLength(output) > 8192)
        throw new Error("Roster draft receipt exceeds its limit.");
    }
    if (event.type === "exit") exit = event.code;
  }
  if (exit !== 0) return;
  try {
    return JSON.parse(output) as unknown;
  } catch {
    return;
  }
}

/** Profiles must come from the operator's installed config for this owner,
 * computer and exact review. Chat/workspace files never select a decoder.
 */
export function nativeRosterDraftVerifier(
  owner: Owner,
  host: QualifiedRosterHost,
  profiles: readonly NativeRosterDraftProfile[],
): QualifiedRosterDraftVerifier {
  const { configured, supportsReview } = profileCatalog(owner, host, profiles);
  const engineSha256 = hex.parse(host.engineSha256);
  const verify: RosterDraftVerifier = async (draft, context) => {
    const id = ownedRosterOutputId(draft.out);
    const profile = configured.get(draft.reviewDigest);
    if (
      !profile ||
      !id ||
      !context.botId ||
      !supportsReview({
        spaceId: context.spaceId,
        userId: context.userId,
        botId: context.botId,
        computerId: draft.computerId,
        reviewDigest: draft.reviewDigest,
      }) ||
      !rosterDraftKind.safeParse(draft.kind).success ||
      !hex.safeParse(draft.binding).success ||
      !hex.safeParse(draft.solutionSha256).success ||
      !isOwnedDraftPath(draft.out, draft.filePath, draft.kind)
    )
      return;
    const decoder = profile.decoders[draft.kind];
    const payload = {
      profile: profile.profile,
      kind: draft.kind,
      binding: draft.binding,
      reviewDigest: draft.reviewDigest,
      solutionSha256: draft.solutionSha256,
      out: draft.out,
      filePath: draft.filePath,
      engineSha256,
      verifierSha256: profile.verifierSha256,
      decoderFile: decoder.file,
      decoderSha256: decoder.sha256,
    };
    const result = await nativeDraftOperation(
      host,
      payload,
      context,
      "roster-readback:" + id + ":" + draft.kind,
    );
    const value = rosterReadbackReceipt.safeParse(result).data;
    if (
      value?.binding === draft.binding &&
      value.reviewDigest === draft.reviewDigest &&
      value.solutionSha256 === draft.solutionSha256 &&
      value.kind === draft.kind
    )
      return value;
  };
  return Object.assign(verify, { supportsReview });
}

export function nativeRosterDraftPreparation(
  owner: Owner,
  host: QualifiedRosterHost,
  profiles: readonly NativeRosterDraftProfile[],
): QualifiedRosterDraftPreparation {
  const catalog = profileCatalog(owner, host, profiles);
  const engineSha256 = hex.parse(host.engineSha256);
  const supportsReview = (review: RosterDraftReview) =>
    catalog.supportsReview(review) &&
    Boolean(catalog.configured.get(review.reviewDigest)?.renderers);
  const prepare: QualifiedRosterDraftPreparation = Object.assign(
    async (
      draft: Parameters<QualifiedRosterDraftPreparation>[0],
      context: Parameters<QualifiedRosterDraftPreparation>[1],
    ) => {
      const id = ownedRosterOutputId(draft.out);
      const profile = catalog.configured.get(draft.reviewDigest);
      const renderer = profile?.renderers?.[draft.kind];
      if (
        !id ||
        !profile ||
        !renderer ||
        !supportsReview(draft) ||
        draft.spaceId !== context.spaceId ||
        draft.userId !== context.userId ||
        draft.botId !== context.botId ||
        !rosterDraftKind.safeParse(draft.kind).success ||
        !hex.safeParse(draft.binding).success ||
        !hex.safeParse(draft.solutionSha256).success
      )
        return;
      const filePath =
        draft.out +
        "/exports/" +
        draft.kind +
        (draft.kind === "roster_document" ? ".docx" : ".xlsx");
      const expected = {
        kind: draft.kind,
        binding: draft.binding,
        reviewDigest: draft.reviewDigest,
        solutionSha256: draft.solutionSha256,
        filePath,
      };
      const result = await nativeDraftOperation(
        host,
        {
          ...expected,
          out: draft.out,
          operation: "prepare",
          profile: profile.profile,
          engineSha256,
          verifierSha256: profile.verifierSha256,
          rendererFile: renderer.file,
          rendererSha256: renderer.sha256,
        },
        context,
        "roster-render:" + id + ":" + draft.kind,
      );
      const proof = preparedReceipt.safeParse(result).data;
      if (
        proof &&
        proof.kind === expected.kind &&
        proof.binding === expected.binding &&
        proof.reviewDigest === expected.reviewDigest &&
        proof.solutionSha256 === expected.solutionSha256 &&
        proof.filePath === expected.filePath
      )
        return filePath;
    },
    { supportsReview },
  );
  return prepare;
}
