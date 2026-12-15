import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { JobPublisher, SandboxProvider } from '@rakazo/adapter-kit';
import { createAuth } from '@rakazo/auth';
import { PolicyWorkflow } from '@rakazo/adapters';
import { createDb, createThreadMessage, IsolationError, requireMembership, type ThreadEvents } from '@rakazo/db';
import { Hono } from 'hono';
import { afterEach, expect, it, vi } from 'vitest';
import { mountPolicyWorkflow } from './policy-workflow-http.js';
import { getOwnedArtifact } from './artifacts.js';
import { resolveThreadTarget, sendThreadMessage } from './thread-target.js';
import { createScheduleFromTool } from '../../../packages/adapters/src/schedule-tools.js';
import { createRunExecutor, type ExecutorDeps } from '../../../packages/adapters/src/executor.js';
import { LocalArtifactStore } from '../../../packages/adapters/src/artifacts.js';
import { attachWorkspaceFileToThread } from '../../../packages/adapters/src/thread-artifacts.js';

const database = process.env.ROST_POLICY_EDIT_TEST_DB;
afterEach(() => vi.unstubAllEnvs());

it.runIf(Boolean(database)).each(['manager_chat','owner_review'])(
  '%s binds reviewed edits to a real browser session and saved chat message', async (mode) => {
    vi.stubEnv('ROST_POLICY_REVIEW_MODE',mode);
    const url = new URL(database!);
    if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !url.port
        || !/^\/rost_policy_edit_[a-z0-9_]+$/.test(url.pathname) || url.search || url.hash)
      throw new Error('A disposable policy edit database on loopback is required');
    const {prisma,pool} = createDb(database!,{poolMax:1});
    const tag = randomUUID();
    const userId = tag+'-user', organizationId = tag+'-org', spaceId = tag+'-space';
    const computerId = tag+'-computer', botId = tag+'-bot', threadId = tag+'-thread';
    const email = tag+'@example.invalid', password = randomBytes(24).toString('hex');
    const origin = 'http://localhost:5173';
    const auth = createAuth(prisma,{secret:randomBytes(32).toString('hex'),baseURL:origin,webOrigin:origin,
      signupsEnabled:'false',signupAllowlist:undefined});
    const native = process.env.ROST_POLICY_EDIT_TEST_AUTHORIZE_NATIVE === 'synthetic-20s-only';
    const nativeRoot = native ? await mkdtemp('/tmp/rost-policy-session-') : undefined;
    const callNative = async (action:string, ...args:string[]) => {
      const python = process.env.ROST_POLICY_EDIT_TEST_NATIVE_RUNTIME ?? '';
      const cwd = process.env.ROST_POLICY_EDIT_TEST_NATIVE_REPO ?? '';
      if (!nativeRoot || !isAbsolute(python) || !isAbsolute(cwd)) throw new Error('Supply the pinned fixture runtime and repository');
      const {stdout} = await promisify(execFile)(python,['-B','-m','tools.policy_edit_rakazo_native_fixture',nativeRoot,action,...args],
        {cwd,timeout:45_000,maxBuffer:4*1024**2});
      return JSON.parse(stdout);
    };
    const app = new Hono();
    app.on(['GET','POST'],'/api/auth/*',c => auth.handler(c.req.raw));
    const actor = async (request:Request) => {
      const session = await auth.api.getSession({headers:request.headers});
      if (!session?.user) return null;
      try { return await requireMembership(prisma,session.user.id,request.headers.get('x-rakazo-space-id')); }
      catch (error) { if (error instanceof IsolationError) return null; throw error; }
    };
    let launches = 0;
    const snapshot = {prepared:{delta:{mode:'new_policy',status:'full_review_required'}},snapshotSha256:'d'.repeat(64),
      candidate:{sourceSha256:'a'.repeat(64),compilerSha256:'b'.repeat(64)}};
    const sandbox = {execute:async function* (_ref,args) {
      const argument = args.argv[4]!;
      let value:unknown;
      if (native && argument.startsWith('rost-reviewed-jobs/')) {
        value = await callNative('observe',argument);
      } else {
        const request = JSON.parse(Buffer.from(argument,'base64').toString('utf8'));
        if (request.operation==='start_edit_job') launches++;
        value = native ? await callNative('edit',argument) : request.operation==='start_edit_job'
          ? {out:'rost-reviewed-jobs/'+request.claimId,reservedSeconds:request.seconds,snapshotSha256:snapshot.snapshotSha256}
          : snapshot;
      }
      yield {type:'stdout',data:JSON.stringify(value)};
      yield {type:'exit',code:0};
    }} satisfies Pick<SandboxProvider,'execute'> as unknown as SandboxProvider;
    const noop = async () => {};
    const testPublisher = {enqueue:noop,cancel:noop,close:noop,enqueueIn:noop,enqueueManyIn:noop,cancelIn:noop};
    const jobs:JobPublisher = testPublisher;
    const events = {notify:noop,append:noop} as unknown as ThreadEvents;
    const service = new PolicyWorkflow({prisma,sandbox,registerWatch:async ({out,...scope}) => {
      if (!native) return 'synthetic-watch';
      const scheduled = await createScheduleFromTool({prisma,sandbox,jobs,events},{...scope,rostJobOut:out,
        name:'Fixture completion',prompt:'Read owned result only',schedule:{every:1,unit:'minutes'}});
      if (!('routineId' in scheduled) || !scheduled.routineId || scheduled.rostJobOut !== out)
        throw new Error('Expected a persisted owned job watch');
      return scheduled.routineId;
    }});
    mountPolicyWorkflow(app,{service,actor,webOrigin:origin});

    try {
      if (native) await expect(callNative('prepare')).resolves.toMatchObject({ok:true});
      const createdAt = new Date();
      await prisma.user.create({data:{id:userId,name:'Fixture manager',email,emailVerified:true}});
      await prisma.account.create({data:{id:tag+'-account',userId,providerId:'credential',accountId:userId,
        password:await (await auth.$context).password.hash(password)}});
      await prisma.organization.create({data:{id:organizationId,name:'Fixture roster',slug:tag,createdAt}});
      await prisma.member.create({data:{id:tag+'-member',userId,organizationId,role:'owner',createdAt}});
      await prisma.space.create({data:{id:spaceId,organizationId,name:'Fixture private space'}});
      await prisma.spaceMember.create({data:{id:tag+'-access',userId,spaceId,organizationId,role:'owner',createdAt}});
      await prisma.computer.create({data:{id:computerId,spaceId,userId,scope:'dedicated',scopeKey:tag,homeKey:tag,
        kind:'docker',state:'running',providerRef:'fixture-no-container'}});
      await prisma.bot.create({data:{id:botId,userId,spaceId,computerId,name:'Fixture roster bot',color:'#445566'}});
      await prisma.thread.create({data:{id:threadId,userId,spaceId,botId}});
      const post = (path:string, body:unknown, extra:Record<string,string>={}) => app.request(origin+path,{
        method:'POST',headers:{origin,'content-type':'application/json',...extra},body:JSON.stringify(body),
      });
      const login = await post('/api/auth/sign-in/email',{email,password});
      expect(login.status).toBe(200);
      const cookie = login.headers.getSetCookie().find(value=>value.includes('session_token='))?.split(';')[0];
      if (!cookie) throw new Error('Sign-in did not establish a browser session');
      const headers = {cookie,'x-rakazo-space-id':spaceId};
      const identity = await actor(new Request(origin,{headers}));
      if (!identity) throw new Error('Signed-in manager membership was not confirmed');
      const target = await resolveThreadTarget(prisma,identity,{botId});
      const allowance = 'Run this reviewed roster for 20 seconds.';
      const send = async (text:string, replyToMessageId?:string) => {
        const sent = await sendThreadMessage({prisma,events,jobs},identity,target,{text,replyToMessageId,clientNonce:randomUUID()});
        // The fixture executes only the policy tool, not a model turn.
        await prisma.run.update({where:{id:sent.runId},data:{status:'running'}});
        return sent.runId;
      };
      const reviewRun = await send(mode==='manager_chat'?allowance:'Review the exact prepared roster draft.');
      const result = await service.agent(reviewRun,'review',{operation:'edit_review',reason:'Fixture policy review',
        edit:{mode:'new_policy',candidate:{policy:'workspace/new.rost',workingDirectory:'workspace',publication:'workspace/new.cnl',selections:[]}}});
      if (!('id' in result) || typeof result.id !== 'string') throw new Error('Expected a persisted policy review');
      const id = result.id;
      const reviewUrl = origin+'/api/policy-workflow/review/'+id;
      expect((await app.request(reviewUrl)).status).toBe(401);
      expect((await app.request(reviewUrl,{headers:{...headers,'x-rakazo-space-id':tag+'-foreign'}})).status).toBe(401);
      const current = await app.request(reviewUrl,{headers});
      expect(current.status).toBe(200);
      const body = await current.json() as {digest:string;status:string};
      expect(body.status).toBe(mode==='manager_chat'?'checked':'pending');
      const launch = {operation:'launch_edit',id};
      let launchRun = reviewRun;
      if (mode==='owner_review') {
        const card = await createThreadMessage(prisma,{threadId,botId,role:'bot',blocks:[{kind:'policy_approval',reviewId:id,botId}]});
        await prisma.run.update({where:{id:reviewRun},data:{status:'completed'}});
        const decision = {id,digest:body.digest,decision:'approve',confirmed:true};
        expect((await post('/api/policy-workflow/decide',decision,{...headers,origin:'http://localhost:9000'})).status).toBe(403);
        expect((await post('/api/policy-workflow/decide',decision,headers)).status).toBe(200);
        expect(launches).toBe(0);
        const noReply = await send(allowance);
        await expect(service.agent(noReply,'not-a-card-reply',launch)).rejects.toThrow('direct reply');
        await prisma.run.update({where:{id:noReply},data:{status:'completed'}});
        launchRun = await send(allowance,card.id);
      }
      const started = await service.agent(launchRun,'launch',launch);
      expect(started).toMatchObject({status:'watching',reservedSeconds:20});
      await expect(service.agent(launchRun,'duplicate',launch)).resolves.toMatchObject({reusedClaim:true});
      expect(launches).toBe(1);
      if (native) {
        if (!('routineId' in started) || typeof started.routineId !== 'string' || !('jobOut' in started) || typeof started.jobOut !== 'string')
          throw new Error('The native fixture did not reserve an owned attempt and completion watch');
        await expect(callNative('wait',started.jobOut)).resolves.toMatchObject({outcome:'candidate_needs_validation'});
        const nextRunAt = new Date(Date.now()-2000);
        await prisma.routine.update({where:{id:started.routineId},data:{nextRunAt}});
        const model = vi.fn(() => { throw Error('Model use is disabled in this fixture'); });
        const worker = createRunExecutor({prisma,sandbox,jobs,events,
          runtime:{run:model,describe:()=>({id:'codex'})}} as unknown as ExecutorDeps);
        await worker.wakeRoutine(started.routineId,nextRunAt.toISOString());
        await expect(prisma.run.count({where:{routineId:started.routineId,threadId,status:'queued'}})).resolves.toBe(1);
        await expect(prisma.routine.findUnique({where:{id:started.routineId}})).resolves.toMatchObject({active:false,
          jobWatch:{wakeReason:'completion',outcome:'candidate_needs_validation'}});
        const exported = await callNative('finish',started.jobOut);
        expect(exported).toMatchObject({ok:true,job:started.jobOut,validated:true,readback:'matched',delivery_authorized:false});
        const continuation = await prisma.run.findFirstOrThrow({where:{routineId:started.routineId,threadId,status:'queued'}});
        const file = await readFile(exported.workbook);
        const digest = (bytes:Uint8Array) => createHash('sha256').update(bytes).digest('hex');
        expect(digest(file)).toBe(exported.workbook_sha256);
        const artifacts = new LocalArtifactStore(nativeRoot!);
        const attach = await attachWorkspaceFileToThread({prisma,artifacts},{spaceId,userId,botId,runId:continuation.id,
          filePath:'workspace/roster.xlsx',bytes:file,operationId:'fixture-verified-workbook'});
        const attached = await createThreadMessage(prisma,{threadId,botId,role:'bot',runId:continuation.id,blocks:[attach.block]});
        expect(attached.blocks).toMatchObject([{kind:'file',artifactId:attach.artifactId,name:'roster.xlsx'}]);
        const owned = {botId,artifactId:attach.artifactId};
        const fetched = await getOwnedArtifact({prisma,artifacts},identity,owned);
        expect(digest(Buffer.from(fetched.contentBase64,'base64'))).toBe(exported.workbook_sha256);
        for (const other of [{...identity,spaceId:tag+'-foreign'},{...identity,userId:tag+'-foreign'}])
          await expect(getOwnedArtifact({prisma,artifacts},other,owned)).rejects.toBeInstanceOf(IsolationError);
        await expect(getOwnedArtifact({prisma,artifacts},identity,{...owned,botId:tag+'-foreign'})).rejects.toBeInstanceOf(IsolationError);
        expect(model).not.toHaveBeenCalled();
        expect(launches).toBe(1);
      }
    } finally {
      await prisma.$disconnect();
      await pool.end();
    }
  },90_000);
