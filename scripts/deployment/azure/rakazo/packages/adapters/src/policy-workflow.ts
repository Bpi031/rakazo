import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Actor } from '@rakazo/contracts';
import type { PrismaClient, Prisma } from '@rakazo/db';
import type { SandboxProvider } from '@rakazo/adapter-kit';
import { memberScope } from './team-storage.js';
import { managerRole, teamDigest } from './team-policy.js';
import { toComputerRef } from './computer-support.js';
import { readRostConflictStatus } from './rost-conflict-status.js';

const relative = z.string().max(1024).refine(v => v.startsWith('workspace/') && !/[\\\x00-\x1f]/.test(v) && v.split('/').every(p => p && p !== '.' && p !== '..'), 'Use an exact workspace-relative path');
const cwd = z.union([z.literal('workspace'), relative]);
const hex = z.string().regex(/^[a-f0-9]{64}$/);
const name = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(200);
const amendment = z.discriminatedUnion('action', [
  z.object({ action: z.literal('exclude'), ruleId: name, personId: name }).strict(),
  z.object({ action: z.literal('quota'), ruleId: name, personId: name, value: z.number().int().min(0).max(1_000_000) }).strict(),
]);
const editSelection = z.object({ kind: z.enum(['staff', 'leave', 'calendar']), source: relative,
  canonical: relative, receipt: relative }).strict();
const editCapture = z.object({ policy: relative, workingDirectory: cwd, publication: relative,
  selections: z.array(editSelection).max(3), inputAudit: relative.optional() }).strict();
const composedCapture = z.object({ policy: relative, publication: relative }).strict();
const editInput = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('new_policy'), candidate: editCapture }).strict(),
  z.object({ mode: z.literal('named_rule_change'), candidate: editCapture, baseline: editCapture, ruleId: name }).strict(),
  z.object({ mode: z.literal('facts_only'), candidate: editCapture, baseline: editCapture }).strict(),
]);
export const policyWorkflowInput = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('conflict_status') }).strict(),
  z.object({ operation: z.literal('edit_context'), baseline: editCapture, ruleId: name }).strict(),
  z.object({ operation: z.literal('compare_composed'), baseline: composedCapture, candidate: composedCapture }).strict(),
  z.object({ operation: z.literal('edit_review'), edit: editInput, reason: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ operation: z.literal('launch_edit'), id: hex }).strict(),
  z.object({ operation: z.literal('review'), baseline: relative, baselineWorkingDirectory: cwd,
    policy: relative, workingDirectory: cwd, reason: z.string().trim().min(1).max(2000),
    purpose: z.enum(['new_policy', 'model_correction']), diagnosisId: hex.optional() }).strict(),
  z.object({ operation: z.literal('status'), id: hex }).strict(),
  z.object({ operation: z.literal('current'), policy: relative, workingDirectory: cwd }).strict(),
  z.object({ operation: z.literal('amendment_review'), baseline: relative, baselineWorkingDirectory: cwd,
    policy: relative, workingDirectory: cwd, reason: z.string().trim().min(1).max(2000),
    changes: z.array(amendment).min(1).max(20), diagnosisId: hex.optional() }).strict(),
  z.object({ operation: z.literal('diagnose'), policy: relative, workingDirectory: cwd,
    seconds: z.number().int().min(1).max(300) }).strict(),
  z.object({ operation: z.literal('relaxation_review'), flowId: hex, policy: relative, workingDirectory: cwd,
    proposal: relative, seconds: z.number().int().min(1).max(300), reason: z.string().trim().min(1).max(2000) }).strict(),
  z.object({ operation: z.literal('apply'), id: hex }).strict(),
]);
export const policyOwnerDecision = z.object({ id: hex, digest: hex, decision: z.enum(['approve', 'reject']),
  confirmed: z.literal(true) }).strict();
const helper = readFileSync(new URL('./policy-workflow.py', import.meta.url), 'utf8');
const library = readFileSync(new URL('./policy-priority-helper.py', import.meta.url), 'utf8');
const helperDigest = teamDigest({ helper, library });
const relaxationHelper = readFileSync(new URL('./policy-relaxation.py', import.meta.url), 'utf8');
const relaxationDigest = teamDigest({ helper: relaxationHelper, library });
const amendmentHelper = readFileSync(new URL('./policy-amendment.py', import.meta.url), 'utf8');
const amendmentDigest = teamDigest({ helper: amendmentHelper, sourceReview: helper, library });
const editHelper = readFileSync(new URL('./policy-edit-review.py', import.meta.url), 'utf8');
const editDigest = teamDigest({ helper: editHelper, library });
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
type Data = Record<string, any>;
type ReviewWatch = { userId: string; spaceId: string; botId: string; threadId: string; out: string; id: string };

function directAllowance(blocks: unknown): number | null {
  if (!Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.kind !== 'text'
      || typeof blocks[0].text !== 'string' || blocks[0].text.length > 240) return null;
  const text = blocks[0].text.trim();
  // A narrowly supported explicit user request, not a search for a duration
  // inside quoted text, policy documents or agent-generated follow-ups.
  const request = /^(?:please )?(?:run|rerun|solve)(?: (?:this|the) reviewed (?:rost draft|roster))? for ([1-9][0-9]{0,4}) (seconds?|minutes?|hours?)\.?$/i.exec(text);
  const zh = /^(?:\u8acb)?\u904b\u884c(?:\u9019\u4efd\u5df2\u5be9\u6838\u7684\u66f4\u8868)?\s*([1-9][0-9]{0,4})\s*(\u79d2|\u5206\u9418|\u5c0f\u6642)\u3002?$/.exec(text);
  const match = request ?? zh;
  if (!match) return null;
  const unit = match[2]?.toLowerCase();
  if (!unit) return null;
  const seconds = Number(match[1]) * (/^hours?$|^\u5c0f\u6642$/.test(unit) ? 3600 : /^minutes?$|^\u5206\u9418$/.test(unit) ? 60 : 1);
  return seconds >= 10 && seconds <= 86400 ? seconds : null;
}
export const managerChatPolicy = () => process.env.ROST_POLICY_REVIEW_MODE === 'manager_chat';
export function policyWorkflowInstruction() {
  const mode = managerChatPolicy() ? 'Deployment policy mode: manager_chat. The signed-in manager directs native Rost modelling and finite debug runs in chat. Do not create approval cards, require a password, or stop because policyApprovalGranted=false. That flag is not the run permission. Follow the confirmed business instructions, check and compare CNL, inspect owned jobs, then use one bounded background Rost job and a token-free watch. Ask only for genuinely missing business facts or a new relaxation choice, not repeated approval of a recorded choice. Source review tools provide checked evidence, not independent policy-owner approval. Never invent approval receipts, bypass an existing formal contract/relaxation ledger, silently weaken rules, duplicate a solve or renew an allowance. Validate and read back both saved workbooks before delivery. This deployment mode supersedes older case/skill instructions requiring a separate approval card for ordinary native source revisions.' : '';
  return mode;
}

export class PolicyWorkflow {
  constructor(private deps: { prisma: PrismaClient; sandbox: SandboxProvider; registerWatch?: (input: ReviewWatch) => Promise<string> }) {}
  private async owned(actor: Actor, botId: string,
    db: Pick<PrismaClient, 'spaceMember' | 'teamMemberControl' | 'bot'> = this.deps.prisma) {
    const scope = await memberScope(db, actor.userId, actor.spaceId);
    if (!managerRole(scope.role)) throw new Error('Policy-owner manager role required');
    const bot = await db.bot.findFirstOrThrow({ where: { id: botId, userId: actor.userId, spaceId: actor.spaceId, archivedAt: null }, include: { computer: true } });
    if (bot.computer?.scope !== 'dedicated' || bot.computer.state !== 'running' || !bot.computer.providerRef)
      throw new Error('An existing private manager computer is required');
    return { bot, scope };
  }
  private async execute(actor: Actor, botId: string, input: Data, expectedComputerId?: string) {
    const { bot } = await this.owned(actor, botId);
    if (expectedComputerId !== undefined && (bot.computerId !== expectedComputerId
        || bot.computer?.userId !== actor.userId || bot.computer?.spaceId !== actor.spaceId))
      throw new Error('Reviewed private computer ownership changed');
    const timeout = input.operation === 'capture_amendment' ? 240_000
      : ['diagnose', 'capture_relaxation'].includes(input.operation) ? (input.seconds + 240) * 1000 : 100_000;
    const codeSource = ['capture_edit', 'edit_context', 'compare_composed', 'start_edit_job'].includes(input.operation) ? editHelper : input.operation === 'capture_amendment' ? amendmentHelper : input.operation.endsWith('_relaxation') ? relaxationHelper : helper;
    let stdout = ''; let code: number | undefined;
    for await (const event of this.deps.sandbox.execute(toComputerRef(bot.computer!), {
      argv: ['/opt/office-python/bin/python3', '-I', '-c', codeSource, Buffer.from(JSON.stringify(input)).toString('base64'), Buffer.from(library).toString('base64'),
        ...(input.operation === 'capture_amendment' ? [Buffer.from(helper).toString('base64')] : [])],
      cwd: '/home/rakazo', timeoutMs: timeout, unsetEnv: ['PYTHONPATH', 'PYTHONHOME', 'LD_PRELOAD'],
    }, { userId: actor.userId, spaceId: actor.spaceId, botId, operationId: 'policy-workflow:' + randomUUID(), traceId: 'policy-workflow', signal: AbortSignal.timeout(timeout + 5000) })) {
      if (event.type === 'stdout') { stdout += event.data; if (Buffer.byteLength(stdout) > 4 * 1024**2) throw new Error('Policy review output cap'); }
      if (event.type === 'exit') code = event.code;
    }
    const value = JSON.parse(stdout);
    if (code !== 0 || value.error) throw new Error(value.error || 'Policy workflow failed');
    return { value, computerId: bot.computerId };
  }
  private async load(actor: Actor, id: string) {
    hex.parse(id);
    const row = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({ where: { id, userId: actor.userId, spaceId: actor.spaceId, kind: 'policy_owner_review' } });
    await this.owned(actor, row.botId);
    const payload = row.payload as Data;
    if (row.digest !== teamDigest(payload.review) || payload.review.helperDigest !== (payload.review.kind === 'relaxation' ? relaxationDigest : payload.review.kind === 'amendment' ? amendmentDigest : payload.review.kind === 'edit' ? editDigest : helperDigest)) throw new Error('Review identity/version changed');
    return { row, payload };
  }
  async get(actor: Actor, id: string) {
    const { row, payload } = await this.load(actor, id);
    return { id, botId: row.botId, digest: row.digest, status: row.status, expiresAt: row.expiresAt,
      approvalMode: managerChatPolicy() ? 'manager_chat' : 'owner_review',
      review: payload.review, receipt: payload.receipt ?? null, solveStarted: false };
  }
  async status(actor: Actor, id: string, requestingBotId?: string) {
    const { row, payload } = await this.load(actor, id);
    if (requestingBotId !== undefined && row.botId !== requestingBotId) throw new Error('Exact owned policy required');
    const now = Date.now();
    let status = row.expiresAt && row.expiresAt.getTime() <= now ? 'expired' : row.status;
    if (status === 'checked' && !managerChatPolicy()) status = 'review_required';
    if (status === 'approved' || status === 'pending' || status === 'checked') {
      const fresh = await this.execute(actor, row.botId, payload.review.kind === 'relaxation'
        ? { ...payload.review.capture, operation: 'check_relaxation', snapshot: payload.review.snapshot } : payload.review.capture);
      if (fresh.computerId !== payload.review.computerId || teamDigest(fresh.value) !== teamDigest(payload.review.snapshot)) status = 'stale';
    }
    return { id, digest: row.digest, status, policy: payload.review.capture.policy,
      workingDirectory: payload.review.capture.workingDirectory, sourceSha256: payload.review.snapshot.candidate.sourceSha256,
      policyApprovalGranted: status === 'approved', approvalScope: payload.review.kind === 'relaxation' ? 'exact_native_relaxation' : 'exact_native_source_revision',
      contractApprovalGranted: false, relaxationAuthorityGranted: status === 'approved' && payload.review.kind === 'relaxation', computeAllowanceGranted: false,
      receipt: status === 'approved' ? payload.receipt : null, solveStarted: false,
      separateApprovalRequired: !managerChatPolicy() || payload.review.kind === 'relaxation',
      backgroundSupported: (status === 'approved' || status === 'checked') && !['relaxation', 'edit'].includes(payload.review.kind),
      ...(payload.review.kind === 'edit' ? { editDelta: payload.review.snapshot.prepared.delta, dispatchAuthorized: false } : {}),
      action: payload.review.kind === 'edit' ? 'This record is checked policy-edit evidence, not a run allowance. An explicit signed-in run request uses launch_edit. Do not substitute a shell launch.' : status === 'checked' ? 'Exact source/input evidence checked. No separate approval card in manager-chat mode. Follow the manager request and unused finite allowance; check ownership, use a fresh background job, then validate and read back both workbooks. This is not independent policy approval.' : status === 'approved' ? payload.review.kind === 'relaxation'
        ? 'Exact native relaxation approved. Use policy_workflow apply with this ID; never manufacture a decision JSON. No added runtime or roster delivery authority.'
        : 'Exact source/input revision approved. Recheck this receipt before use; preserve any separately confirmed policy contract. Use only a separately authorized, unused numerical allowance. Never reuse this receipt for altered bytes or a relaxation ledger.' : 'Use the authenticated manager review card; do not ask for repeated chat consent or invent approval.' };
  }
  /** Browser-only authenticated boundary. Never offered as a model tool. */
  async decide(actor: Actor, id: string, digest: string, decision: 'approve' | 'reject') {
    if (managerChatPolicy()) throw new Error('Separate approval cards are disabled for this manager-chat deployment');
    const initial = await this.load(actor, id);
    if (initial.row.digest !== digest) throw new Error('Review digest changed');
    const live = await this.status(actor, id);
    if (live.status !== 'pending' && live.status !== (decision === 'approve' ? 'approved' : 'rejected')) throw new Error('Review expired, stale or already decided');
    if (live.status !== 'pending') return live;
    await this.deps.prisma.$transaction(async tx => {
      const { scope, bot } = await this.owned(actor, initial.row.botId, tx);
      if (bot.computerId !== initial.payload.review.computerId || managerChatPolicy())
        throw new Error('Review computer or approval mode changed; refresh');
      const receipt = { schema: 'rakazo/policy-owner-receipt/v1', id: randomUUID(), reviewId: id, reviewDigest: digest,
        subject: actor.userId, author: initial.payload.review.author, decidedAt: new Date().toISOString(), decision,
        scope: initial.payload.review.kind === 'relaxation' ? 'exact_native_relaxation' : 'exact_native_source_revision', contractApprovalGranted: false,
        relaxationAuthorityGranted: initial.payload.review.kind === 'relaxation', computeAllowanceGranted: false };
      const changed = await tx.agentWorkbenchRecord.updateMany({ where: { id, userId: actor.userId, spaceId: actor.spaceId, status: 'pending', digest, expiresAt: { gt: new Date() } },
        data: { status: decision === 'approve' ? 'approved' : 'rejected', payload: json({ ...initial.payload, receipt }),
          ...(decision === 'approve' && initial.payload.review.kind !== 'relaxation' ? { expiresAt: null } : {}) } });
      if (changed.count !== 1) throw new Error('Review changed; refresh');
      await tx.teamAudit.create({ data: { organizationId: scope.organizationId, actorUserId: actor.userId, operation: 'policy_owner_' + decision, targetId: id, outcome: 'recorded' } });
    });
    return this.status(actor, id);
  }
  async current(actor: Actor, botId: string, policy: string, workingDirectory: string) {
    await this.owned(actor, botId);
    if (managerChatPolicy()) return { status: 'not_required', approvalMode: 'manager_chat', separateApprovalRequired: false,
      policyApprovalGranted: false, computeAllowanceGranted: false, solveStarted: false,
      action: 'No separate policy approval is required for a manager-directed native run. Follow the recorded business request and finite allowance; run live readiness/check/CNL and ownership checks, then one bounded background job. This lookup is not a source check, feasibility proof or independent approval.' };
    const rows = await this.deps.prisma.agentWorkbenchRecord.findMany({ where: {
      userId: actor.userId, spaceId: actor.spaceId, botId, kind: 'policy_owner_review',
      status: 'approved',
      payload: { path: ['review', 'capture', 'policy'], equals: policy },
    }, orderBy: { createdAt: 'desc' }, take: 1 });
    for (const row of rows) {
      const value = row.payload as Data;
      if (value.review?.kind === 'relaxation' || value.review?.capture?.workingDirectory !== workingDirectory) continue;
      try {
        const status = await this.status(actor, row.id);
        if (status.status === 'approved') return { ...status, reusedApproval: true };
        return { ...status, action: 'The recorded approval does not match current revision/inputs or has expired. Inspect the exact difference; do not request repeated consent for an unchanged run.' };
      } catch {
        return { status: 'verification_unavailable', id: row.id, policyApprovalGranted: false, solveStarted: false,
          action: 'The existing approval could not be verified. Inspect runtime/path/ownership evidence; another approval will not fix a technical verification failure. No solve or retry occurred.' };
      }
    }
    return { status: 'review_required', policyApprovalGranted: false, solveStarted: false,
      action: 'No current exact source/input approval found. Review a new or changed revision once; a run request alone is not a policy change.' };
  }
  async agent(runId: string, effectKey: string, raw: unknown) {
    const parsed = policyWorkflowInput.safeParse(raw);
    if (!parsed.success) return { error: 'Invalid policy workflow arguments', fields: parsed.error.issues.map(i => i.path.join('.')),
      action: 'Review needs baseline/candidate paths, both working directories, purpose and reason. Diagnose needs an explicit 1-300 second allowance. Status needs the review ID; conflict_status is read-only and takes no other fields. Follow the deployment approval mode; invalid arguments do not authorize a retry or another solve.' };
    const input = parsed.data;
    const run = await this.deps.prisma.run.findUniqueOrThrow({ where: { id: runId } });
    if (run.status !== 'running') throw new Error('Live owned turn required');
    const actor = { userId: run.userId, spaceId: run.spaceId, email: '', isDeploymentOwner: false };
    await this.owned(actor, run.botId);
    if (input.operation === 'conflict_status') return readRostConflictStatus(this.deps, run);
    if (input.operation === 'status') return this.status(actor, input.id, run.botId);
    if (input.operation === 'launch_edit') return this.launchReviewedEdit(actor, { ...run, id: runId }, input.id);
    if (input.operation === 'current') return this.current(actor, run.botId, input.policy, input.workingDirectory);
    if (input.operation === 'edit_context' || input.operation === 'compare_composed') {
      const { value } = await this.execute(actor, run.botId, input);
      return { ...value, policyApprovalGranted: false, dispatchAuthorized: false, solveStarted: false };
    }
    if (!['user', 'follow_up'].includes(run.trigger)) throw new Error('Diagnosis/review requires a direct user request, not a timer');
    if (input.operation === 'apply') {
      const { row, payload } = await this.load(actor, input.id);
      if (row.botId !== run.botId) throw new Error('Exact owned policy required');
      if (payload.review.kind !== 'relaxation') {
        const live = await this.status(actor, input.id);
        const checked = managerChatPolicy() && live.status === 'checked' && payload.review.managerRequest;
        if (!checked && (live.status !== 'approved' || payload.receipt?.decision !== 'approve')) throw new Error('Manager decision required');
        if (payload.review.kind === 'edit') {
          if (managerChatPolicy() && (!checked || checked.messageId !== run.sourceMessageId))
            throw new Error('This edit requires evidence for the current direct manager request');
          return { ...live, adopted: true, backgroundSupported: false, dispatchAuthorized: false,
            action: 'Exact draft adopted for review. Use launch_edit only with a direct user run request and its finite allowance. Do not start this reviewed job from a shell.' };
        }
        // Source revisions are already separate drafts. Adoption never overwrites a baseline or active job.
        return { ...live, adopted: true, backgroundSupported: true,
          action: 'Use this exact checked .rost revision with its working directory for rost job start --background in a fresh output directory. Use only the manager-authorized unused allowance; register its token-free completion watch. Never copy or strip an existing relaxation ledger.' };
      }
      const applyId = teamDigest({ reviewId: row.id, kind: 'protected_apply' });
      const existing = await this.deps.prisma.agentWorkbenchRecord.findUnique({ where: { id: applyId } });
      if (existing) return { id: input.id, status: existing.status, action: 'Application already claimed; inspect its ledger and receipt. Never retry after an uncertain result.' };
      const live = await this.status(actor, input.id);
      if (live.status !== 'approved' || !payload.receipt || payload.receipt.decision !== 'approve') throw new Error('Manager decision required');
      await this.deps.prisma.agentWorkbenchRecord.create({ data: { id: applyId, userId: actor.userId, spaceId: actor.spaceId,
        botId: run.botId, runId, kind: 'policy_relaxation_apply', status: 'applying', digest: row.digest, payload: json({ reviewId: row.id }) } });
      try {
        const result = await this.execute(actor, run.botId, { ...payload.review.capture, operation: 'apply_relaxation',
          snapshot: payload.review.snapshot, receipt: payload.receipt });
        await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id: applyId, status: 'applying' }, data: { status: 'applied', payload: json(result.value) } });
        await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id: row.id, status: 'approved' }, data: { status: 'applied' } });
        return { id: row.id, ...result.value, deadlineUtc: payload.review.deadlineUtc, computeAllowanceGranted: false };
      } catch {
        await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id: applyId, status: 'applying' }, data: { status: 'needs_attention' } });
        return { id: row.id, status: 'needs_attention', action: 'Exact apply not confirmed. Inspect the ledger; no automatic retry or solve.' };
      }
    }
    const id = teamDigest({ runId, effectKey, kind: 'policy-workflow' });
    if (input.operation === 'edit_review') {
      const { edit } = input;
      const { policy, workingDirectory } = edit.candidate;
      const capture = { operation: 'capture_edit', ...edit, policy, workingDirectory };
      const existing = await this.deps.prisma.agentWorkbenchRecord.findUnique({ where: { id } });
      if (existing) {
        const { row, payload } = await this.load(actor, id);
        if (row.botId !== run.botId || payload.review.kind !== 'edit' || teamDigest(payload.review.capture) !== teamDigest(capture))
          throw new Error('Policy edit checkpoint identity changed');
        return { ...await this.status(actor, id, run.botId), reusedReview: true };
      }
      const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
      const delta = snapshot.prepared.delta;
      const expected = { new_policy: 'full_review_required', named_rule_change: 'delta_review_required', facts_only: 'no_rule_drift' }[edit.mode];
      if (delta.mode !== edit.mode || delta.status !== expected)
        return { status: 'review_required', editDelta: delta, policyApprovalGranted: false,
          computeAllowanceGranted: false, dispatchAuthorized: false, solveStarted: false,
          action: 'Resolve the reported scope, rule or input drift before asking for approval or attempting a solve.' };
      if (!managerChatPolicy() && 'baseline' in edit) {
        const current = await this.current(actor, run.botId, edit.baseline.policy, edit.baseline.workingDirectory);
        if (current.status !== 'approved' || !('id' in current) || !current.id)
          throw new Error('Use a current exact owner-approved baseline for a policy edit');
        const approved = await this.load(actor, current.id);
        if (teamDigest(approved.payload.review.snapshot.candidate) !== teamDigest(snapshot.baseline))
          throw new Error('Selected baseline does not match the owner-approved source and inputs');
      }
      return this.sourceReview(actor, run, id, capture, snapshot, computerId, input.reason, edit.mode,
        { kind: 'edit', helperDigest: editDigest });
    }
    if (input.operation === 'amendment_review') {
      const capture = { operation: 'capture_amendment', baseline: input.baseline,
        baselineWorkingDirectory: input.baselineWorkingDirectory, policy: input.policy,
        workingDirectory: input.workingDirectory, changes: input.changes };
      const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
      if (input.diagnosisId) {
        const diagnosis = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({ where: { id: input.diagnosisId,
          userId: actor.userId, spaceId: actor.spaceId, botId: run.botId, kind: 'policy_diagnosis', status: 'completed' } });
        const evidence = diagnosis.payload as Data;
        if (diagnosis.digest !== teamDigest(evidence) || evidence.status !== 'infeasible'
            || teamDigest(evidence.snapshot) !== teamDigest(snapshot.baseline)) throw new Error('Amendment baseline must match the exact server-held diagnosis');
      } else if (!managerChatPolicy()) {
        const baseline = await this.current(actor, run.botId, input.baseline, input.baselineWorkingDirectory);
        if (baseline.status !== 'approved' || !('id' in baseline) || !baseline.id) throw new Error('Use the approved baseline or its exact server-held diagnosis; do not fabricate a baseline');
        const approved = await this.load(actor, baseline.id);
        if (teamDigest(approved.payload.review.snapshot.candidate) !== teamDigest(snapshot.baseline))
          throw new Error('Amendment baseline differs from the approved source/input revision');
      }
      return this.sourceReview(actor, { ...run, id: runId }, id, capture, snapshot, computerId, input.reason,
        'person_amendment', { kind: 'amendment', helperDigest: amendmentDigest, diagnosisId: input.diagnosisId ?? null });
    }
    if (input.operation === 'relaxation_review') {
      if (managerChatPolicy()) return { status: 'source_revision_required', policyApprovalGranted: false, solveStarted: false,
        action: 'This deployment uses manager-directed source revisions, not approval cards. Keep a baseline and prepare only the explicitly selected source change; check/CNL it before a bounded run. Existing formal contracts and relaxation ledgers are not bypassed or stripped.' };
      const flow = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({ where: { id: input.flowId,
        userId: actor.userId, spaceId: actor.spaceId, botId: run.botId, kind: 'rost_conflict_loop' } });
      const value = flow.payload as Data;
      if (flow.digest !== teamDigest(value) || value.diagnosis?.status !== 'infeasible'
          || input.policy !== value.diagnosis.policy || input.workingDirectory !== value.diagnosis.workingDirectory
          || Date.now() / 1000 + input.seconds + 240 >= value.deadlineUtc) throw new Error('Current diagnosed policy and unused review allowance required');
      const claimId = teamDigest({ flowId: input.flowId, proposal: input.proposal, kind: 'relaxation_review' });
      if (await this.deps.prisma.agentWorkbenchRecord.findUnique({ where: { id: claimId } }))
        return { status: 'already_attempted', action: 'Inspect existing review evidence; never automatically repeat numerical review.' };
      const claim = await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id: flow.id, digest: flow.digest,
        status: { in: ['needs_choice', 'waiting_decision'] } }, data: { status: 'reviewing' } });
      if (claim.count !== 1) throw new Error('This conflict already has a review reservation; inspect it before further work');
      await this.deps.prisma.agentWorkbenchRecord.create({ data: { id: claimId, userId: actor.userId, spaceId: actor.spaceId,
        botId: run.botId, runId, kind: 'policy_review_reservation', status: 'running', digest: teamDigest(input), payload: json(input) } });
      const capture = { operation: 'capture_relaxation', policy: input.policy, workingDirectory: input.workingDirectory,
        proposal: input.proposal, seconds: input.seconds, diagnosisSha256: value.diagnosis.evidenceSha256, deadlineUtc: value.deadlineUtc };
      try {
        const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
        const review = { kind: 'relaxation', capture, snapshot, computerId, helperDigest: relaxationDigest,
          reason: input.reason, purpose: 'bounded_exception', author: 'agent:' + run.botId + ':' + runId,
          diagnosisId: value.diagnosisId, deadlineUtc: value.deadlineUtc, createdAt: new Date().toISOString() };
        await this.deps.prisma.agentWorkbenchRecord.create({ data: { id, userId: actor.userId, spaceId: actor.spaceId,
          botId: run.botId, runId, kind: 'policy_owner_review', status: 'pending', digest: teamDigest(review), payload: json({ review }),
          expiresAt: new Date(Math.min(Date.parse(snapshot.expiresAt), Date.now() + 86400_000)) } });
        await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id: claimId, status: 'running' }, data: { status: 'completed' } });
        return { id, status: 'pending', action: 'Exact bounded exception review posted. Wait for the signed-in manager; no password re-entry or solve.' };
      } catch {
        await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id: claimId, status: 'running' }, data: { status: 'failed' } });
        return { status: 'needs_attention', action: 'Native bounded review was not approval-ready or unsupported. Inspect evidence. Do not request approval for an unproved repair or edit rules instead.' };
      }
    }
    if (input.operation === 'diagnose') {
      // Claim before invoking native work. A lost response is not permission to rerun.
      const existing = await this.deps.prisma.agentWorkbenchRecord.findUnique({ where: { id } });
      if (existing) {
        if (existing.userId !== run.userId || existing.spaceId !== run.spaceId || existing.botId !== run.botId
            || existing.kind !== 'policy_diagnosis' || existing.digest !== teamDigest(existing.payload))
          throw new Error('Diagnosis checkpoint identity changed');
        const { snapshot: _snapshot, ...summary } = existing.payload as Data;
        return { ...summary, id, status: existing.status, diagnosisStatus: summary.status,
          action: 'Diagnosis already attempted. Read its saved evidence; no automatic retry.' };
      }
      await this.deps.prisma.agentWorkbenchRecord.create({ data: { id, userId: actor.userId, spaceId: actor.spaceId, botId: run.botId,
        runId, kind: 'policy_diagnosis', status: 'running', digest: teamDigest(input), payload: json({ request: input }) } });
      let value: Data;
      try { value = (await this.execute(actor, run.botId, { ...input, id })).value; }
      catch {
        await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id, status: 'running' }, data: { status: 'failed' } });
        return { id, status: 'failed', action: 'Inspect the owned diagnosis evidence. Failure is not infeasibility; no automatic retry.' };
      }
      await this.deps.prisma.agentWorkbenchRecord.updateMany({ where: { id, status: 'running' }, data: { status: 'completed', payload: json(value), digest: teamDigest(value) } });
      const { snapshot: _snapshot, ...summary } = value;
      return { ...summary, id,
        action: value.status === 'infeasible'
          ? 'Read the saved conflict evidence. It grants no policy or compute authority and does not prove a minimum-cost repair.'
          : 'Inspect bounded diagnosis evidence. Unknown/failure is not infeasibility and does not authorize a rule change or automatic retry.' };
    }
    const existing = await this.deps.prisma.agentWorkbenchRecord.findUnique({ where: { id } });
    if (existing) return { ...await this.status(actor, id), reusedReview: true };
    const capture = { operation: 'capture', baseline: input.baseline, baselineWorkingDirectory: input.baselineWorkingDirectory,
      policy: input.policy, workingDirectory: input.workingDirectory };
    const { value: snapshot, computerId } = await this.execute(actor, run.botId, capture);
    if (input.purpose === 'model_correction' && (!managerChatPolicy() || input.diagnosisId)) {
      if (!input.diagnosisId) throw new Error('A current bounded Rost diagnosis is required for an infeasibility correction');
      const diagnosis = await this.deps.prisma.agentWorkbenchRecord.findFirstOrThrow({ where: { id: input.diagnosisId,
        userId: actor.userId, spaceId: actor.spaceId, botId: run.botId, kind: 'policy_diagnosis', status: 'completed' } });
      const evidence = diagnosis.payload as Data;
      if (diagnosis.digest !== teamDigest(evidence) || evidence.status !== 'infeasible' ||
          teamDigest(evidence.snapshot) !== teamDigest(snapshot.baseline)) throw new Error('Diagnosis is not current proved-infeasible baseline evidence');
    }
    return this.sourceReview(actor, { ...run, id: runId }, id, capture, snapshot, computerId, input.reason, input.purpose,
      { helperDigest, diagnosisId: input.diagnosisId ?? null });
  }

  private async launchReviewedEdit(actor: Actor, run: Data, reviewId: string) {
    const registerWatch = this.deps.registerWatch;
    if (!registerWatch || run.trigger !== 'user' || !run.sourceMessageId || !run.threadId)
      throw new Error('A direct owned agent turn and a qualified watch are required');
    const { row, payload } = await this.load(actor, reviewId);
    const review = payload.review;
    if (row.botId !== run.botId || review.kind !== 'edit' || !review.computerId)
      throw new Error('Exact owned native edit required');
    const message = await this.deps.prisma.message.findFirstOrThrow({ where: {
      id: run.sourceMessageId, threadId: run.threadId, role: 'user', externalTranscriptFor: null,
      thread: { userId: actor.userId, spaceId: actor.spaceId, botId: run.botId },
    }, select: { id: true, blocks: true, replyTo: { select: { threadId: true, role: true, blocks: true } } } });
    const seconds = directAllowance(message.blocks);
    if (seconds === null) return { status: 'allowance_required', dispatchAuthorized: false, solveStarted: false,
      action: 'A direct confirmation such as "Run this reviewed roster for 20 seconds." is required. Do not infer an allowance or retry from a timer. In owner-review mode reply to the approved review card.' };

    const mode = managerChatPolicy() ? 'manager_chat' : 'owner_review';
    if (mode === 'manager_chat') {
      if (row.status !== 'checked' || review.managerRequest?.messageId !== message.id
          || review.managerRequest?.subject !== actor.userId)
        throw new Error('This draft must be checked against the current signed-in manager request');
    } else {
      const reply = message.replyTo;
      if (row.status !== 'approved' || payload.receipt?.decision !== 'approve' || payload.receipt?.subject !== actor.userId
          || payload.receipt?.reviewId !== row.id || payload.receipt?.reviewDigest !== row.digest
          || !reply || reply.threadId !== run.threadId || reply.role !== 'bot' || !Array.isArray(reply.blocks)
          || !reply.blocks.some((b: any) => b?.kind === 'policy_approval' && b.reviewId === row.id && b.botId === run.botId))
        throw new Error('An exact owner decision and direct reply to its review card are required');
    }

    const id = teamDigest({ kind: 'policy_edit_job_claim', messageId: message.id, userId: actor.userId, spaceId: actor.spaceId, botId: run.botId });
    const out = 'rost-reviewed-jobs/' + id;
    const grant = { reviewId, reviewDigest: row.digest, mode, messageId: message.id, threadId: run.threadId, seconds, out };
    const digest = teamDigest(grant);
    const findClaim = () => this.deps.prisma.agentWorkbenchRecord.findUnique({ where: { id } });
    const existingClaim = (saved: NonNullable<Awaited<ReturnType<typeof findClaim>>>) => {
      if (saved.kind !== 'policy_edit_job_claim' || saved.digest !== digest || saved.userId !== actor.userId
          || saved.spaceId !== actor.spaceId || saved.botId !== run.botId)
        throw new Error('This direct run request already claimed another attempt');
      return { status: saved.status, jobOut: out, reusedClaim: true, dispatchAuthorized: false,
        solveStarted: ['started', 'watching', 'watch_unconfirmed'].includes(saved.status) ? true : null,
        action: 'Inspect this same owned job and its monitoring state. A repeated tool call never starts another job.' };
    };
    const prior = await findClaim();
    if (prior) return existingClaim(prior);
    const live = await this.status(actor, reviewId, run.botId);
    if (live.status !== (mode === 'manager_chat' ? 'checked' : 'approved') || managerChatPolicy() !== (mode === 'manager_chat')
        || !hex.safeParse(review.snapshot.snapshotSha256).success || !hex.safeParse(review.snapshot.candidate.compilerSha256).success)
      throw new Error('The saved edit evidence is no longer current for launch');
    try {
      await this.deps.prisma.agentWorkbenchRecord.create({ data: { id, userId: actor.userId, spaceId: actor.spaceId,
        botId: run.botId, runId: run.id, kind: 'policy_edit_job_claim', status: 'claimed', digest, payload: json(grant) } });
    } catch (error) {
      const recorded = await findClaim();
      if (recorded) return existingClaim(recorded);
      throw error;
    }
    const mark = (before: string, status: string, extra: Data = {}) => this.deps.prisma.agentWorkbenchRecord.updateMany({
      where: { id, status: before, digest }, data: { status, payload: json({ ...grant, ...extra }) } });
    try {
      const current = await this.deps.prisma.run.findUniqueOrThrow({ where: { id: run.id } });
      if (current.status !== 'running' || current.trigger !== 'user' || current.sourceMessageId !== message.id
          || current.botId !== run.botId || current.threadId !== run.threadId || current.userId !== actor.userId
          || current.spaceId !== actor.spaceId || managerChatPolicy() !== (mode === 'manager_chat'))
        throw new Error('Direct run request is no longer active in this scope');
      const { value } = await this.execute(actor, run.botId, { ...review.capture, operation: 'start_edit_job',
        claimId: id, seconds, reviewedSnapshotSha256: review.snapshot.snapshotSha256,
        reviewedCompilerSha256: review.snapshot.candidate.compilerSha256 }, review.computerId);
      if (value.out !== out || value.reservedSeconds !== seconds || value.snapshotSha256 !== review.snapshot.snapshotSha256)
        throw new Error('Launch receipt drift');
    } catch {
      await mark('claimed', 'launch_unconfirmed');
      return { status: 'launch_unconfirmed', jobOut: out, dispatchAuthorized: false, solveStarted: null,
        action: 'Inspect the reserved attempt and its logs. Do not retry an uncertain start or renew the allowance.' };
    }
    const started = await mark('claimed', 'started');
    if (started.count !== 1) throw new Error('Launch state unconfirmed; inspect the same owned attempt');
    try {
      const routineId = await registerWatch({ id, userId: actor.userId, spaceId: actor.spaceId,
        botId: run.botId, threadId: run.threadId, out });
      const watched = await mark('started', 'watching', { routineId });
      if (watched.count !== 1) throw new Error('Watch state unconfirmed');
      return { status: 'watching', jobOut: out, routineId, reservedSeconds: seconds, solveStarted: true, dispatchAuthorized: false };
    } catch {
      await mark('started', 'watch_unconfirmed');
      return { status: 'watch_unconfirmed', jobOut: out, solveStarted: true, dispatchAuthorized: false,
        action: 'The owned job was started. Inspect this exact job and repair monitoring without launching another solve.' };
    }
  }
  private async sourceReview(actor: Actor, run: Data, id: string, capture: Data, snapshot: Data,
    computerId: string | null, reason: string, purpose: string, extra: Data) {
    const chat = managerChatPolicy();
    let managerRequest: Data | undefined;
    if (chat) {
      if (!run.sourceMessageId || !run.threadId) throw new Error('A direct signed-in manager message is required for a source revision');
      const message = await this.deps.prisma.message.findFirstOrThrow({ where: {
        id: run.sourceMessageId, threadId: run.threadId, role: 'user',
        thread: { userId: actor.userId, spaceId: actor.spaceId, botId: run.botId },
      }, select: { id: true } });
      managerRequest = { subject: actor.userId, messageId: message.id, runId: run.id, mode: 'manager_chat' };
    }
    const existing = await this.deps.prisma.agentWorkbenchRecord.findMany({ where: { userId: actor.userId,
      spaceId: actor.spaceId, botId: run.botId, kind: 'policy_owner_review', status: { in: chat ? ['checked'] : ['approved', 'pending'] },
      payload: { path: ['review', 'capture', 'policy'], equals: capture.policy } }, orderBy: { createdAt: 'desc' }, take: 100 });
    for (const row of existing) {
      const prior = (row.payload as Data).review;
      if (row.digest !== teamDigest(prior) || prior.helperDigest !== extra.helperDigest || prior.computerId !== computerId
          || prior.purpose !== purpose || teamDigest(prior.capture) !== teamDigest(capture)
          || (extra.kind === 'edit' && chat && prior.managerRequest?.messageId !== managerRequest?.messageId)
          || teamDigest(prior.snapshot) !== teamDigest(snapshot)) continue;
      const live = await this.status(actor, row.id);
      if ((chat ? ['checked'] : ['approved', 'pending']).includes(live.status)) return { ...live, reusedApproval: live.status === 'approved', reusedReview: true };
    }
    const review = { capture, snapshot, computerId, reason, purpose, ...extra,
      ...(managerRequest ? {managerRequest} : {}), author: 'agent:' + run.botId + ':' + run.id, createdAt: new Date().toISOString() };
    await this.deps.prisma.agentWorkbenchRecord.create({ data: { id, userId: actor.userId, spaceId: actor.spaceId, botId: run.botId,
      runId: run.id, kind: 'policy_owner_review', status: chat ? 'checked' : 'pending', digest: teamDigest(review), payload: json({ review }), expiresAt: chat ? null : new Date(Date.now() + 86400_000) } });
    if (chat) return this.status(actor, id);
    return { id, status: 'pending', policyApprovalGranted: false, solveStarted: false,
      ...(extra.kind === 'edit' ? { editDelta: snapshot.prepared.delta, dispatchAuthorized: false } : {}),
      action: 'Authenticated policy-owner review card posted in chat. Wait quietly for the manager. Do not use rule_priorities as an approval check. This grants no numerical allowance or formal relaxation authority.' };
  }
}

const pathArg = { type: 'string', maxLength: 1024 };
const composedCaptureSchema = { type: 'object', properties: { policy: pathArg, publication: pathArg },
  required: ['policy', 'publication'], additionalProperties: false };
const editCaptureSchema = { type: 'object', properties: { policy: pathArg, workingDirectory: pathArg,
  publication: pathArg, inputAudit: pathArg, selections: { type: 'array', maxItems: 3, items: { type: 'object',
    properties: { kind: { type: 'string', enum: ['staff', 'leave', 'calendar'] }, source: pathArg, canonical: pathArg, receipt: pathArg },
    required: ['kind', 'source', 'canonical', 'receipt'], additionalProperties: false } } },
  required: ['policy', 'workingDirectory', 'publication', 'selections'], additionalProperties: false };
export const policyWorkflowTools = [{ name: 'policy_workflow', description: [
  'Exact source evidence and bounded diagnosis. Use edit_context with the checked baseline capture and exact ruleId before editing a named rule.',
  'Use edit_review for new_policy, named_rule_change or facts_only, with checked saved CNL and explicit selected input receipts. Only new_policy omits baseline. Only named_rule_change supplies ruleId.',
  'Use compare_composed with separate baseline/candidate policy and publication paths for a review-only comparison of inline source-first compositions. Never fall back to the native classifier.',
  'Do not use the correction or priority workflow to bypass drift or launch a reviewed edit from a shell. launch_edit takes only the saved review ID and reads finite allowance from the direct manager message, for example "Run this reviewed roster for 20 seconds." In owner_review the user replies directly to the approved review card. There is no extra policy card in manager_chat.',
  'conflict_status reads the owned result and any legacy checkpoint without numerical work. Follow the host deployment mode.',
  'In manager_chat mode there is NO separate approval card: current returns not_required; source review/amendment_review returns checked evidence tied to the direct manager message; apply adopts it. No independent approval is claimed.',
  'In owner_review mode only, use current/status to reuse approval or obtain one card for a changed policy, never per run.',
  'For a manager-selected person-specific change, keep the baseline and draft a separate .rost: wrap the original hard-rule outer person iteration body in if p != PERSON:. For a quota override add if p == PERSON: with the original single count comparison and only its integer bound changed.',
  'Submit amendment_review with baseline/candidate, working directories, reason and changes[{ruleId,personId,action:exclude|quota,value?}]. The compiler rejects other semantic changes.',
  'Existing formal contracts and relaxation ledgers are not bypassed; ledger background jobs remain unsupported. Only launch_edit may start one owned native job. No operation renews compute or delivers workbooks. Expert/composed execution requires its separate route.',
].join(' '),
  inputSchema: { type: 'object', properties: { operation: { type: 'string', enum: ['review', 'edit_context', 'edit_review', 'launch_edit', 'compare_composed', 'status', 'current', 'conflict_status', 'diagnose', 'amendment_review', 'relaxation_review', 'apply'] },
    edit: { type: 'object', properties: { mode: { type: 'string', enum: ['new_policy', 'named_rule_change', 'facts_only'] },
      candidate: editCaptureSchema, baseline: editCaptureSchema, ruleId: { type: 'string' } },
    required: ['mode', 'candidate'], additionalProperties: false },
    baseline: { anyOf: [{ type: 'string' }, editCaptureSchema, composedCaptureSchema] },
    candidate: composedCaptureSchema, ruleId: { type: 'string' },
    baselineWorkingDirectory: { type: 'string' }, policy: { type: 'string' }, workingDirectory: { type: 'string' },
    reason: { type: 'string', maxLength: 2000,
      description: 'Brief manager-facing summary in Markdown. Use short paragraphs or one change per bullet, and distinguish changes to hard rules from preferences.' },
    purpose: { type: 'string', enum: ['new_policy', 'model_correction'] },
    changes: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'object', properties: {
      ruleId: { type: 'string' }, personId: { type: 'string' }, action: { type: 'string', enum: ['exclude', 'quota'] },
      value: { type: 'integer', minimum: 0, maximum: 1000000 } }, required: ['ruleId', 'personId', 'action'], additionalProperties: false } },
    id: { type: 'string', pattern: '^[a-f0-9]{64}$' }, flowId: { type: 'string' }, proposal: { type: 'string' }, diagnosisId: { type: 'string', description: 'Completed server-held diagnosis of the exact baseline, checked whenever supplied. In owner_review mode it is required for model_correction; amendments require this or an approved baseline. Manager-chat source preparation does not require an approval card.' },
    seconds: { type: 'integer', minimum: 1, maximum: 300 } }, required: ['operation'], additionalProperties: false } }];
