import { createHash } from "node:crypto";
import {
  isSandboxProviderOutage,
  SandboxFileTooLargeError,
  SecretStoreUnavailableError,
} from "@rakazo/adapter-kit";
import type { MessageBlock } from "@rakazo/contracts";
import { ATTACHMENT_MAX_BYTES, attachmentSizeLabel, rosterDraftKind } from "@rakazo/contracts";
import {
  inferAttachmentMimeType,
  isBackgroundRunTrigger,
  messageBlockForArtifact,
} from "@rakazo/core";
import type { Artifact, Prisma } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { resolveBotWorkspacePath } from "../../computers/screens/computer-support.js";
import {
  generateMediaFromTool,
  MEDIA_JOB_KIND,
  MEDIA_UNAVAILABLE,
  VIDEO_JOB_UNAVAILABLE,
} from "../../media/media-generation-tools.js";
import type { MediaSource, ResolvedMediaSource } from "../../media/media-sources.js";
import { mediaVideoProviderForSource, readMediaJobSource } from "../../media/media-sources.js";
import { hostedMediaPrice } from "../../media/media-usage.js";
import { mediaDelivery, scheduleMediaPoll } from "../../media/media-video-poll.js";
import {
  requiresManagedRosterAttachment,
  sameTurnRosterInput,
  unverifiedRosterAttachment,
} from "../../policy/roster-attachment.js";
import {
  existingRosterDraft,
  isOwnedDraftPath,
  isRosterDeliveryResume,
  ownedRosterDeliveryId,
  readRosterDelivery,
  rosterReadbackReceipt,
} from "../../policy/roster-delivery.js";
import { readInteractiveRosterDelivery } from "../../policy/roster-interactive-delivery.js";
import { recordDeliveredRosterDraft } from "../../policy/roster-launch.js";
import { checkedJobEvidence } from "../../policy/verified-job.js";
import { attachWorkspaceFileToThread } from "../../storage/thread-artifacts.js";
import { teamDigest } from "../../teams/team-policy.js";
import type { RunWorkspace } from "../../tools/workspace-file-tools.js";
import {
  listFilesFromTool,
  readFileFromTool,
  renderPlotFromTool,
} from "../../tools/workspace-file-tools.js";
import type { RunContext } from "../assembly/run-context.js";
import { persistMessageInTransaction, runLeaseFor } from "../assembly/run-messages.js";
import { textContentArg } from "../turn/tool-text.js";
import { readStoppedRunFile } from "./run-stopped-file.js";
import type { ToolCall, ToolHandlers } from "./run-tool-gate.js";
import { recordComputerAction } from "./run-tools-computer.js";

export type AttachmentBlock = Extract<MessageBlock, { kind: "image" | "file" }>;

function runWorkspace(ctx: RunContext, call: ToolCall): RunWorkspace {
  return {
    botId: ctx.bot.id,
    computerMode: ctx.computer.mode,
    computer: () => ctx.computer.get("tool", call.name),
    markDirty: () => ctx.computer.checkpoint.markDirty(),
    context: ctx.context,
    runSecrets: ctx.secrets,
  };
}

async function artifactGroupId(ctx: RunContext): Promise<string | undefined> {
  const threadId = ctx.source.conversationThreadId;
  if (!threadId || threadId === ctx.thread.id) return ctx.thread.groupId ?? undefined;
  const conversation = await ctx.deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: ctx.run.spaceId },
    select: { groupId: true },
  });
  return conversation?.groupId ?? undefined;
}

/**
 * A video checked by its job id keeps the source that made it, even if the run's has changed;
 * null when the job's saved request is unreadable, so no source is guessed for it.
 */
type SettledMediaJob = { status: "completed"; artifactId: string } | { status: "failed" };

async function savedJobSource(
  ctx: RunContext,
  jobId: unknown,
): Promise<MediaSource | { settled: SettledMediaJob } | null | undefined> {
  if (typeof jobId !== "string") return undefined;
  const { run } = ctx;
  const job = await ctx.deps.prisma.externalEffect.findFirst({
    where: {
      id: jobId,
      kind: MEDIA_JOB_KIND,
      spaceId: run.spaceId,
      run: { userId: run.userId, botId: run.botId, threadId: run.threadId },
    },
    select: { id: true, request: true, status: true, result: true },
  });
  if (!job) return undefined;
  // A settled job needs no provider, so it still answers after its connection is removed.
  const artifactId = settledArtifactId(job.result);
  if (job.status === "media_completed" && artifactId)
    return { settled: { status: "completed", artifactId } };
  if (job.status === "media_failed") return { settled: { status: "failed" } };
  const record = readMediaJobSource(job);
  if (!record) return null;
  const deps = { ...ctx.deps, mediaGeneration: ctx.providers.mediaGeneration };
  return async () => {
    const provider = await mediaVideoProviderForSource(deps, run.userId, record);
    return provider && { record, provider };
  };
}

function settledArtifactId(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("artifactId" in result)) return undefined;
  return typeof result.artifactId === "string" ? result.artifactId : undefined;
}

/** Generate an image or video, or with recoverOnly, only resume a job an earlier attempt started. */
export async function callMediaTool(ctx: RunContext, call: ToolCall, recoverOnly = false) {
  const { deps, run, thread, context } = ctx;
  const { name, args, executionId, applied } = call;
  if (
    (name !== "generate_image" && name !== "generate_video") ||
    isBackgroundRunTrigger(run.trigger) ||
    !deps.artifacts
  )
    return { error: MEDIA_UNAVAILABLE };
  // Only a well-formed video check reads its saved job; anything else gets the tool's own refusal.
  const saved =
    name === "generate_video" && args.prompt === undefined
      ? await savedJobSource(ctx, args.jobId)
      : undefined;
  if (saved === null) return { error: VIDEO_JOB_UNAVAILABLE };
  if (saved && "settled" in saved) return saved.settled;
  let source: ResolvedMediaSource | undefined;
  try {
    source = await (
      saved ?? (name === "generate_image" ? ctx.providers.media.image : ctx.providers.media.video)
    )?.();
  } catch (error) {
    if (!(error instanceof SecretStoreUnavailableError)) throw error;
    getLogger().warn("media.connection_secret_unavailable", { "run.id": run.id, error });
  }
  if (!source) return { error: MEDIA_UNAVAILABLE };
  const mediaGeneration = source.provider;
  const result = await generateMediaFromTool({
    name,
    args,
    executionId: applied?.effect.id ?? executionId,
    recoverOnly,
    provider: mediaGeneration,
    source: source.record,
    prisma: deps.prisma,
    context,
    run,
    threadGeneration: thread.historyCompactionGeneration,
    price: hostedMediaPrice(deps.prisma, source, run.spaceId),
    ...mediaDelivery({ ...deps, artifacts: deps.artifacts }, run, {
      providerId: mediaGeneration.id,
      groupId: await artifactGroupId(ctx),
      operationId: executionId,
    }),
  });
  // The run may end before the video does, so a background poll posts it when it is ready.
  if (
    result &&
    "jobId" in result &&
    result.jobId &&
    "status" in result &&
    (result.status === "queued" || result.status === "running")
  )
    await scheduleMediaPoll(deps.jobs, result.jobId);
  return result;
}

async function generateMedia(ctx: RunContext, call: ToolCall) {
  return call.finish(await callMediaTool(ctx, call));
}

class RosterDraftAlreadyAttached extends Error {
  constructor(readonly artifactId: string) {
    super("The requested draft has already been attached.");
  }
}

type DraftFileContext = Pick<RunContext, "deps" | "run" | "context"> & {
  computer: Pick<RunContext["computer"], "mode" | "get">;
  bot: Pick<RunContext["bot"], "id">;
  thread: Pick<RunContext["thread"], "id">;
  source: Pick<RunContext["source"], "conversationThreadId">;
};
type FileCall = Pick<ToolCall, "name" | "executionId">;
type DraftFileCall = FileCall & Pick<ToolCall, "args">;

export async function attachOwnedRosterDraft(
  ctx: DraftFileContext,
  call: DraftFileCall,
  target: string | { baselineOut: string },
  expectedSolutionSha256?: string,
) {
  const { deps, run } = ctx;
  const unavailable = {
    error: "The saved roster draft could not be verified. No new file was attached.",
  };
  const stale = { error: "This roster delivery is no longer current. Check the latest request." };
  const kind = rosterDraftKind.safeParse(call.args.rosterOutput).data;
  const lease = runLeaseFor(deps, run.id);
  if (
    !kind ||
    !lease ||
    !deps.verifyRosterDraft ||
    ctx.computer.mode !== "dedicated" ||
    ctx.thread.id !== run.threadId ||
    (ctx.source.conversationThreadId && ctx.source.conversationThreadId !== run.threadId)
  )
    return unavailable;
  try {
    const readTarget = async (tx: Prisma.TransactionClient) => {
      if (typeof target === "string") {
        const value = await readRosterDelivery(tx, run, lease, target);
        return value && { ...value, revision: null };
      }
      const value = await readInteractiveRosterDelivery(tx, run, lease, target.baselineOut);
      return value && { ...value, revision: { baseline: value.baseline, digest: value.digest } };
    };
    const pending = await readTarget(deps.prisma);
    if (!pending?.claim.saved.intent.outputs.includes(kind)) return stale;
    const { revision } = pending;
    const prior = revision ? undefined : await existingRosterDraft(deps.prisma, run, pending, kind);
    if (prior && expectedSolutionSha256 && prior.solutionSha256 !== expectedSolutionSha256)
      return unavailable;
    if (prior) return { ok: true, artifactId: prior.artifactId, reused: true };

    const filePath = String(call.args.path ?? "");
    const { out, binding, computerId } = pending.watch;
    if (!isOwnedDraftPath(out, filePath, kind)) return unavailable;
    const candidate = await checkedJobEvidence(deps, run, out, computerId, pending.candidate);
    if (
      candidate?.revisionEvidence !== "validated" ||
      !candidate.solutionSha256 ||
      (revision && candidate.solutionSha256 !== revision.baseline) ||
      (expectedSolutionSha256 && candidate.solutionSha256 !== expectedSolutionSha256) ||
      (pending.claim.saved.deliveryResume &&
        pending.claim.saved.deliveryResume.solutionSha256 !== candidate.solutionSha256) ||
      pending.claim.saved.drafts?.some((draft) => draft.solutionSha256 !== candidate.solutionSha256)
    )
      return unavailable;
    const { caseMonth, reviewDigest } = pending.claim.saved.intent;
    const proof = rosterReadbackReceipt.safeParse(
      await deps.verifyRosterDraft(
        {
          kind,
          binding,
          reviewDigest,
          solutionSha256: candidate.solutionSha256,
          computerId,
          caseMonth,
          out,
          filePath,
        },
        ctx.context,
      ),
    ).data;
    if (
      !proof ||
      proof.kind !== kind ||
      proof.binding !== binding ||
      proof.reviewDigest !== reviewDigest ||
      proof.solutionSha256 !== candidate.solutionSha256 ||
      (call.args.expectedSha256 !== undefined && call.args.expectedSha256 !== proof.sha256)
    )
      return unavailable;
    const read = await readWorkspaceFile(ctx, call, filePath);
    if ("error" in read || createHash("sha256").update(read.bytes).digest("hex") !== proof.sha256)
      return unavailable;

    const revisionKind = "interactive_roster_delivery";
    const revisionId = revision && teamDigest({ revisionKind, revision: revision.digest, proof });
    let committed: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
    const saved = await saveWorkspaceFile(
      ctx,
      call,
      filePath,
      read.bytes,
      { botId: run.botId },
      {
        expectedSha256: proof.sha256,
        description: revision ? "Formatting copy. Roster assignments are unchanged." : undefined,
      },
      async (tx, artifact) => {
        ctx.context.signal.throwIfAborted();
        const current = await readTarget(tx);
        if (
          !current ||
          current.watch.binding !== proof.binding ||
          current.claim.saved.intent.reviewDigest !== proof.reviewDigest ||
          current.revision?.digest !== revision?.digest
        )
          throw new Error("Stale roster delivery.");
        const existing = revision ? undefined : await existingRosterDraft(tx, run, current, kind);
        if (existing) throw new RosterDraftAlreadyAttached(existing.artifactId);
        if (revisionId) {
          const previous = await tx.agentWorkbenchRecord.findFirst({
            where: {
              id: revisionId,
              kind: revisionKind,
              status: "delivered",
              runId: run.id,
              spaceId: run.spaceId,
              userId: run.userId,
              botId: run.botId,
            },
            select: { payload: true },
          });
          if (previous) {
            const value = previous.payload;
            if (
              value &&
              typeof value === "object" &&
              "artifactId" in value &&
              typeof value.artifactId === "string"
            ) {
              const prior = await tx.artifact.findFirst({
                where: {
                  id: value.artifactId,
                  spaceId: run.spaceId,
                  userId: run.userId,
                  botId: run.botId,
                  runId: run.id,
                  branchId: run.branchId,
                  checkpointHidden: false,
                  hash: proof.sha256,
                },
                select: { id: true },
              });
              if (prior) throw new RosterDraftAlreadyAttached(prior.id);
            }
            throw new Error("The previous formatting receipt is unavailable.");
          }
        }
        committed = await persistMessageInTransaction(
          tx,
          run,
          "bot",
          [messageBlockForArtifact(artifact)],
          undefined,
          undefined,
          false,
          lease,
        );
        if (!revision)
          await recordDeliveredRosterDraft(tx, current.claim, {
            kind,
            artifactId: artifact.id,
            messageId: committed.message.id,
            solutionSha256: proof.solutionSha256,
            sha256: proof.sha256,
          });
        else if (revisionId)
          await tx.agentWorkbenchRecord.create({
            data: {
              id: revisionId,
              kind: revisionKind,
              status: "delivered",
              digest: revision.digest,
              spaceId: run.spaceId,
              userId: run.userId,
              botId: run.botId,
              runId: run.id,
              payload: { ...proof, artifactId: artifact.id, messageId: committed.message.id },
            },
          });
      },
    );
    if (committed)
      await deps.events
        .notify(run.threadId, committed.eventSeq, committed.firstResponseRunId)
        .catch(() =>
          getLogger().warn("Roster draft committed; the realtime signal was unavailable"),
        );
    return { ok: true, artifactId: saved.artifactId };
  } catch (error) {
    if (error instanceof RosterDraftAlreadyAttached)
      return { ok: true, artifactId: error.artifactId, reused: true };
    ctx.context.signal.throwIfAborted();
    return unavailable;
  }
}

/** Workspace files, attachments, plots and generated media. */
export const fileTools: ToolHandlers = {
  async list_files(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return listFilesFromTool(deps.sandbox, workspace, args);
  },
  async read_file(ctx, call) {
    const { deps } = ctx;
    const { args } = call;
    const workspace = runWorkspace(ctx, call);
    return readFileFromTool(
      deps.sandbox,
      workspace,
      args,
      (path, maxBytes) => readStoppedRunFile(ctx, path, maxBytes),
      ctx.computer.modelSeesImages,
    );
  },
  async write_file(ctx, call) {
    const { deps, bot, context } = ctx;
    const { name, args } = call;
    const filePath = String(args.path ?? "notes/result.txt");
    const content = new TextEncoder().encode(textContentArg(args.content, ""));
    ctx.computer.checkpoint.markDirty();
    try {
      await deps.sandbox.writeFile(
        await ctx.computer.get("tool", name),
        { path: resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath), content },
        context,
      );
    } catch (error) {
      await recordComputerAction(ctx, call, "write_file", filePath, {
        error: error instanceof Error ? error.message : "could not write file",
      });
      throw error;
    }
    await recordComputerAction(ctx, call, "write_file", filePath, { bytes: content.byteLength });
    return call.finish({ ok: true, path: filePath });
  },
  generate_image: generateMedia,
  generate_video: generateMedia,
  async render_plot(ctx, call) {
    const { deps, run } = ctx;
    const { args, executionId } = call;
    const workspace = runWorkspace(ctx, call);
    return renderPlotFromTool(deps, run, args, executionId, workspace, call.finish);
  },
  async attach_file(ctx, call) {
    const { deps, run, bot } = ctx;
    const owned = await ownedRosterDeliveryId(deps.prisma, run);
    if (owned) return call.finish(await attachOwnedRosterDraft(ctx, call, owned));
    if (isRosterDeliveryResume(run))
      return call.finish({ error: "There is no owned roster delivery for this turn." });
    const filePath = String(call.args.path ?? "");
    if (call.args.rosterOutput !== undefined) {
      const baseline = /^(rost-reviewed-jobs\/[a-f0-9]{64})\/exports\//u.exec(filePath)?.[1];
      if (!baseline || run.trigger !== "user") return call.finish(unverifiedRosterAttachment);
      return call.finish(await attachOwnedRosterDraft(ctx, call, { baselineOut: baseline }));
    }
    const managed = await requiresManagedRosterAttachment(ctx);
    const lease = runLeaseFor(deps, run.id);
    const mimeType = inferAttachmentMimeType(filePath);
    if (
      managed &&
      (!lease ||
        !mimeType ||
        run.trigger !== "user" ||
        ctx.thread.id !== run.threadId ||
        (ctx.source.conversationThreadId && ctx.source.conversationThreadId !== run.threadId))
    )
      return call.finish(unverifiedRosterAttachment);
    const fail = async (error: string) => {
      await recordComputerAction(ctx, call, "attach_file", filePath, { error });
      return call.finish({ error, path: filePath });
    };
    const expectedSha256 = call.args.expectedSha256;
    if (
      expectedSha256 !== undefined &&
      (typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(expectedSha256))
    )
      return fail("Use the 64-character SHA-256 from the saved-file readback receipt.");
    const read = await readWorkspaceFile(ctx, call, filePath);
    if ("error" in read)
      return managed ? call.finish(unverifiedRosterAttachment) : fail(read.error);
    try {
      const inputProof =
        managed && lease && mimeType
          ? {
              hash: createHash("sha256").update(read.bytes).digest("hex"),
              size: read.bytes.byteLength,
              mimeType,
            }
          : undefined;
      const original =
        inputProof && lease
          ? await sameTurnRosterInput(deps.prisma, run, lease, inputProof)
          : undefined;
      if (managed && !original) return call.finish(unverifiedRosterAttachment);
      // Background runs post no message (publishMessage drops attachment blocks).
      const background = isBackgroundRunTrigger(run.trigger);
      let committed: Awaited<ReturnType<typeof persistMessageInTransaction>> | undefined;
      const saved = await saveWorkspaceFile(
        ctx,
        call,
        filePath,
        read.bytes,
        { botId: bot.id, groupId: await artifactGroupId(ctx) },
        {
          name: original?.name ?? (typeof call.args.name === "string" ? call.args.name : undefined),
          expectedSha256,
          description:
            !managed && typeof call.args.description === "string"
              ? call.args.description
              : undefined,
        },
        // The message commits with the artifact row, so a post that fails leaves no artifact
        // the user was never shown.
        background
          ? undefined
          : async (tx, artifact) => {
              ctx.context.signal.throwIfAborted();
              if (
                original &&
                lease &&
                inputProof &&
                (await sameTurnRosterInput(tx, run, lease, inputProof))?.id !== original.id
              )
                throw new Error(
                  "The source attachment is no longer current. No file was attached.",
                );
              committed = await persistMessageInTransaction(
                tx,
                run,
                "bot",
                [messageBlockForArtifact(artifact)],
                run.trigger === "bot_message" ? false : undefined,
                undefined,
                false,
                lease,
              );
            },
      );
      if (committed)
        await deps.events
          .notify(run.threadId, committed.eventSeq, committed.firstResponseRunId)
          .catch((error) => getLogger().error("thread message realtime notification", error));
      await recordComputerAction(ctx, call, "attach_file", filePath);
      return call.finish({ ok: true, artifactId: saved.artifactId, path: filePath });
    } catch (error) {
      return fail(error instanceof Error ? error.message : "could not attach file");
    }
  },
};

/** Read a file from this bot's computer that can become an attachment, without saving it. */
export async function readWorkspaceFile(
  ctx: Pick<DraftFileContext, "deps" | "bot" | "context" | "computer">,
  call: Pick<FileCall, "name">,
  filePath: string,
): Promise<{ error: string } | { bytes: Uint8Array }> {
  const { deps, bot, context } = ctx;
  if (!deps.artifacts) return { error: "artifact storage unavailable" };
  if (!inferAttachmentMimeType(filePath)) return { error: "unsupported attachment type" };
  const maxBytes = deps.maxUploadSizeBytes ?? ATTACHMENT_MAX_BYTES;
  const tooLarge = { error: `file exceeds the ${attachmentSizeLabel(maxBytes)} attachment limit` };
  context.signal.throwIfAborted();
  const computer = await ctx.computer.get("tool", call.name);
  let bytes: Uint8Array;
  try {
    bytes = await deps.sandbox.readFile(
      computer,
      resolveBotWorkspacePath(ctx.computer.mode, bot.id, filePath),
      context,
      { maxBytes },
    );
  } catch (error) {
    context.signal.throwIfAborted();
    if (error instanceof SandboxFileTooLargeError) return tooLarge;
    if (isSandboxProviderOutage(error)) throw error;
    return { error: "file not found or unreadable" };
  }
  context.signal.throwIfAborted();
  if (bytes.byteLength > maxBytes) return tooLarge;
  return { bytes };
}

/**
 * Save a file read from this bot's computer as an attachment of the chat that will show it:
 * a bot's own chat, or a group's.
 */
export async function saveWorkspaceFile(
  ctx: Pick<DraftFileContext, "deps" | "run">,
  call: Pick<FileCall, "executionId">,
  filePath: string,
  bytes: Uint8Array,
  owner: { botId: string; groupId?: string },
  meta: { name?: string; description?: string; expectedSha256?: string } = {},
  onAttached?: (tx: Prisma.TransactionClient, artifact: Artifact) => Promise<void>,
): Promise<{ artifactId: string; block: AttachmentBlock }> {
  const { deps, run } = ctx;
  if (!deps.artifacts) throw new Error("artifact storage unavailable");
  return attachWorkspaceFileToThread(
    {
      prisma: deps.prisma,
      artifacts: deps.artifacts,
      maxUploadSizeBytes: deps.maxUploadSizeBytes,
      events: deps.events,
    },
    {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: owner.botId,
      groupId: owner.groupId,
      runId: run.id,
      filePath,
      bytes,
      operationId: call.executionId,
      name: meta.name,
      description: meta.description,
      expectedSha256: meta.expectedSha256,
      onAttached,
    },
  );
}
