import { randomUUID } from 'node:crypto';
import type { BackgroundJob, BackgroundJobHandlers, JobPublisher, SandboxProvider } from '@rakazo/adapter-kit';
import { runContinueJob } from '@rakazo/adapter-kit';
import { createDb, createPool, type PrismaClient, type ThreadEvents } from '@rakazo/db';
import { afterEach, expect, it, vi } from 'vitest';
import { PolicyWorkflow } from './policy-workflow.js';
import { createRunExecutor, type ExecutorDeps } from './executor.js';
import { createJobReconciler } from './job-reconciler.js';
import { createScheduleFromTool } from './schedule-tools.js';

// Opt in with a fresh, migrated database on loopback. Never use DATABASE_URL.
const database = process.env.ROST_POLICY_EDIT_TEST_DB;
function openFixtureDb() {
  const url = new URL(database!);
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port
      || !/^\/rost_policy_edit_[a-z0-9_]+$/.test(url.pathname) || url.search || url.hash)
    throw new Error('A disposable policy edit database on loopback is required');
  return createDb(database!, { poolMax: 1 });
}

async function verifyGraphileRecovery(prisma:PrismaClient, runId:string) {
  const {GraphileJobPublisher,GraphileJobWorkerHost} = await import('./wakeup.js');
  // The URL has already passed the disposable loopback pin. Use a separate
  // bounded pool for Graphile's listener and worker, not the one-slot fixture.
  const pool = createPool(database!,{poolMax:4});
  const publisher = new GraphileJobPublisher(pool);
  const worker = new GraphileJobWorkerHost(pool,{concurrency:1,pollInterval:100,noHandleSignals:true});
  const observed:string[] = [];
  const queue = {enqueue:async (job:BackgroundJob) => {
    // Other tests may share the disposable database. Never consume their runs.
    if (job.name === 'run.continue' && 'runId' in job.payload && job.payload.runId === runId)
      await publisher.enqueue(job);
  },cancel:async()=>{},close:async()=>{},enqueueIn:async()=>{},enqueueManyIn:async()=>{},cancelIn:async()=>{}};
  const reconciler = createJobReconciler({prisma,jobs:queue});
  try {
    // Republish twice while the worker is absent, then start a new worker.
    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();
    const key = runContinueJob(runId).replaceKey;
    const pending = await pool.query('select attempts,locked_at from graphile_worker._private_jobs where key=$1',[key]);
    expect(pending.rows).toEqual([{attempts:0,locked_at:null}]);
    await worker.start({'run.continue':async ({runId:id}) => {
      if (id !== runId) throw Error('Another run reached the dedicated policy fixture');
      observed.push(id);
      await prisma.run.updateMany({where:{id,status:'queued'},data:{status:'completed'}});
    }} as BackgroundJobHandlers);
    try {
      await vi.waitFor(async () => {
        expect(await prisma.run.findUnique({where:{id:runId}})).toMatchObject({status:'completed'});
      },{timeout:5000,interval:100});
    } catch (error) {
      const queued = await pool.query('select attempts,locked_at,last_error from graphile_worker._private_jobs where key=$1',[key]);
      throw Error(`Policy continuation was not delivered: ${JSON.stringify(queued.rows)}`,{cause:error});
    }
  } finally {
    await reconciler.stop();
    try { await worker.stop(); }
    finally {
      try { await publisher.close(); }
      finally { await pool.end(); }
    }
  }
  expect(observed).toEqual([runId]);
}

async function seed(db: PrismaClient) {
  const prefix = randomUUID();
  const userId = prefix + '-user', spaceId = prefix + '-space', botId = prefix + '-bot';
  const organizationId = prefix + '-org', threadId = prefix + '-thread';
  const computerId = prefix + '-computer', id = prefix + '-message';
  const createdAt = new Date();
  await db.user.create({data:{id:userId,name:'Synthetic manager',email:prefix+'@example.invalid'}});
  await db.organization.create({data:{id:organizationId,name:'Synthetic roster',slug:prefix,createdAt}});
  await db.member.create({data:{id:prefix+'-member',userId,organizationId,role:'owner',createdAt}});
  await db.space.create({data:{id:spaceId,organizationId,name:'Private fixture'}});
  await db.spaceMember.create({data:{id:prefix+'-access',userId,spaceId,organizationId,role:'owner',createdAt}});
  await db.computer.create({data:{id:computerId,spaceId,userId,scope:'dedicated',scopeKey:prefix,homeKey:prefix,
    kind:'docker',state:'running',providerRef:'fixture-no-container'}});
  await db.bot.create({data:{id:botId,userId,spaceId,computerId,name:'Fixture',color:'#445566'}});
  await db.thread.create({data:{id:threadId,userId,spaceId,botId}});
  await db.message.create({data:{id,threadId,seq:1,role:'user',blocks:[{kind:'text',text:'Run this reviewed roster for 20 seconds.'}]}});
  const scope = {userId,spaceId,botId,threadId};
  const task = await db.task.create({data:{...scope,prompt:'Synthetic reviewed roster',status:'running'}});
  const run = await db.run.create({data:{...scope,taskId:task.id,sourceMessageId:id,status:'running',trigger:'user'}});
  return {scope,run,taskId:task.id};
}

afterEach(() => vi.unstubAllEnvs());

it.runIf(Boolean(database)).each(['manager_chat', 'owner_review'])(
  '%s persists one launch and recovers one completion across reconnects', async (mode) => {
    vi.stubEnv('ROST_POLICY_REVIEW_MODE',mode);
    let connection = openFixtureDb();
    let launchCount = 0;
    let status = 'preparing';
    let rejectContinuation = false;
    const enqueue = vi.fn(async (job: BackgroundJob) => {
      if (rejectContinuation && job.name === 'run.continue') throw new Error('Fixture queue offline');
    });
    const unexpectedQueueCall = async () => { throw new Error('Unexpected queue operation in the watch fixture'); };
    const testPublisher = {enqueue,cancel:unexpectedQueueCall,close:unexpectedQueueCall,
      enqueueIn:unexpectedQueueCall,enqueueManyIn:unexpectedQueueCall,cancelIn:unexpectedQueueCall};
    const jobs: JobPublisher = testPublisher;
    const events = {append:vi.fn(async()=>{})} as unknown as ThreadEvents;
    const providerRun = vi.fn(() => { throw new Error('Model execution must not run in the watcher'); });
    const snapshot = {prepared:{delta:{mode:'new_policy',status:'full_review_required'}},snapshotSha256:'e'.repeat(64),
      candidate:{sourceSha256:'a'.repeat(64),compilerSha256:'c'.repeat(64)}};
    const deadlineUtc = Date.now()/1000+20;
    const sandbox = {execute: async function* (_ref, args) {
      let value:unknown;
      if (args.argv[4]?.startsWith('rost-reviewed-jobs/')) {
        value = {binding:'f'.repeat(64),deadlineUtc,status};
      } else {
        const request = JSON.parse(Buffer.from(args.argv[4]!, 'base64').toString('utf8'));
        if (request.operation === 'start_edit_job') {
          launchCount++;
          value = {out:'rost-reviewed-jobs/'+request.claimId,reservedSeconds:request.seconds,snapshotSha256:snapshot.snapshotSha256};
        } else value = snapshot;
      }
      yield {type:'stdout',data:JSON.stringify(value)};
      yield {type:'exit',code:0};
    }} satisfies Pick<SandboxProvider,'execute'> as unknown as SandboxProvider;
    function workflow(prisma:PrismaClient) {
      return new PolicyWorkflow({prisma,sandbox,registerWatch:async ({out,...scope}) => {
        const scheduled = await createScheduleFromTool({prisma,sandbox,jobs,events},{...scope,rostJobOut:out,
          name:'Fixture completion',prompt:'Read owned result only',schedule:{every:1,unit:'minutes'}});
        if (!('routineId' in scheduled) || !scheduled.routineId || scheduled.rostJobOut !== out)
          throw new Error('Expected a persisted owned job watch');
        return scheduled.routineId;
      }});
    }
    try {
      const {scope,run,taskId} = await seed(connection.prisma);
      const actor = {userId:scope.userId,spaceId:scope.spaceId,email:'synthetic@example.invalid',isDeploymentOwner:false};
      const service = workflow(connection.prisma);
      const reviewed = await service.agent(run.id,'review',{operation:'edit_review',reason:'Check synthetic roster',
        edit:{mode:'new_policy',candidate:{policy:'workspace/new.rost',workingDirectory:'workspace',publication:'workspace/new.cnl',selections:[]}}});
      if (!('id' in reviewed) || typeof reviewed.id !== 'string')
        throw new Error('Expected a persisted review');
      const request = {operation:'launch_edit',id:reviewed.id};
      let executionId = run.id;
      if (mode === 'owner_review') {
        await expect(service.agent(run.id,'too-soon',request)).rejects.toThrow('owner decision');
        const cardReview = await service.get(actor,reviewed.id);
        await service.decide(actor,reviewed.id,cardReview.digest,'approve');
        expect(launchCount).toBe(0);
        await expect(service.agent(run.id,'no-reply',request)).rejects.toThrow('direct reply');
        const card = await connection.prisma.message.create({data:{threadId:scope.threadId,seq:2,role:'bot',botId:scope.botId,
          blocks:[{kind:'policy_approval',reviewId:reviewed.id,botId:scope.botId}]}});
        const reply = await connection.prisma.message.create({data:{threadId:scope.threadId,seq:3,role:'user',replyToMessageId:card.id,
          blocks:[{kind:'text',text:'Run this reviewed roster for 20 seconds.'}]}});
        const directRun = await connection.prisma.run.create({data:{...scope,taskId,sourceMessageId:reply.id,status:'running',trigger:'user'}});
        executionId = directRun.id;
      }
      await expect(service.agent(executionId,'launch',request)).resolves.toMatchObject({status:'watching',reservedSeconds:20});
      expect(launchCount).toBe(1);
      await connection.prisma.$disconnect();
      await connection.pool.end();
      connection = openFixtureDb();
      let db = connection.prisma;
      await expect(workflow(db).agent(executionId,'restart',request)).resolves.toMatchObject({reusedClaim:true,status:'watching'});
      expect(launchCount).toBe(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(await db.agentWorkbenchRecord.count({where:{kind:'policy_edit_job_claim',botId:scope.botId}})).toBe(1);
      const routines = await db.routine.findMany({where:scope});
      expect(routines).toHaveLength(1);
      const routineId = routines[0]!.id;
      const wake = (prisma:PrismaClient) => createRunExecutor({prisma,sandbox,jobs,events,
        runtime:{run:providerRun,describe:()=>({id:'codex'})}} as unknown as ExecutorDeps);
      const due = async () => {
        const nextRunAt = new Date(Date.now()-2000);
        await db.routine.update({where:{id:routineId},data:{nextRunAt}});
        return nextRunAt.toISOString();
      };
      status = 'running';
      await wake(db).wakeRoutine(routineId,await due());
      expect(await db.run.count({where:{routineId}})).toBe(0);
      expect(enqueue.mock.lastCall?.[0].name).toBe('routine.wakeup');
      expect(await db.routine.findUnique({where:{id:routineId}})).toMatchObject({active:true,jobWatch:{lastStatus:'running'}});
      status = 'completed';
      rejectContinuation = true;
      const scheduled = await due();
      const terminalCalls = await Promise.allSettled([wake(db).wakeRoutine(routineId,scheduled),wake(db).wakeRoutine(routineId,scheduled)]);
      expect(terminalCalls.filter(result => result.status === 'rejected')).toEqual([
        expect.objectContaining({reason:expect.objectContaining({message:'Fixture queue offline'})}),
      ]);
      const queued = await db.run.findMany({where:{routineId},include:{task:true}});
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({status:'queued',trigger:'routine',...scope});
      expect(queued[0]!.task.prompt).toContain('"reason":"completion"');
      expect(await db.routine.findUnique({where:{id:routineId}})).toMatchObject({active:false,nextRunAt:null,
        jobWatch:{wakeReason:'completion'}});
      await db.run.updateMany({where:{...scope,trigger:'user'},data:{status:'completed'}});

      await db.$disconnect();
      await connection.pool.end();
      connection = openFixtureDb();
      db = connection.prisma;
      rejectContinuation = false;
      enqueue.mockClear();
      const reconciler = createJobReconciler({prisma:db,jobs});
      try { await reconciler.reconcileOnce(); } finally { await reconciler.stop(); }
      expect(enqueue.mock.calls.flat()).toContainEqual(expect.objectContaining({name:'run.continue',
        payload:{runId:queued[0]!.id},keepExisting:true}));
      if (process.env.ROST_POLICY_EDIT_TEST_GRAPHILE === '1') await verifyGraphileRecovery(db,queued[0]!.id);
      await wake(db).wakeRoutine(routineId,scheduled);
      expect(await db.run.count({where:{routineId}})).toBe(1);
      expect(providerRun).not.toHaveBeenCalled();
      expect(launchCount).toBe(1);
    } finally {
      await connection.prisma.$disconnect();
      await connection.pool.end();
    }
  },30_000);
