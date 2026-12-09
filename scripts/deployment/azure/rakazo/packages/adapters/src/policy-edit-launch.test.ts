import { afterEach, expect, it, vi } from 'vitest';
import { PolicyWorkflow, policyWorkflowInput } from './policy-workflow.js';
import { createRostJobWatch, pollRostJobWatch } from './rost-job-watch.js';

const actor = { userId:'u', spaceId:'s', email:'manager@example.invalid', isDeploymentOwner:false };
const request = { operation:'edit_review', reason:'Check new policy.', edit:{mode:'new_policy',
  candidate:{policy:'workspace/new.rost',publication:'workspace/new.cnl',workingDirectory:'workspace',selections:[]}}};

async function fixture(mode='manager_chat') {
  vi.stubEnv('ROST_POLICY_REVIEW_MODE',mode);
  const records=new Map<string,any>();
  const run={id:'r',status:'running',trigger:'user',userId:'u',spaceId:'s',botId:'b',threadId:'t',sourceMessageId:'m'};
  const source:any={id:'m',blocks:[{kind:'text',text:'Run this reviewed roster for 20 seconds.'}],replyTo:null};
  const snapshot={prepared:{delta:{mode:'new_policy',status:'full_review_required'}},snapshotSha256:'e'.repeat(64),
    candidate:{sourceSha256:'a'.repeat(64),compilerSha256:'c'.repeat(64)}};
  const launchCalls:any[]=[];
  const state={role:'admin',computerUser:'u',launchLost:false};
  const bot=()=>({computerId:'c',thread:{id:'t'},computer:{id:'c',kind:'docker',state:'running',scope:'dedicated',providerRef:'container',
    userId:state.computerUser,spaceId:'s',homeKey:'b'}});
  const db:any={spaceMember:{findUnique:async()=>({organizationId:'org',member:{role:state.role}})},teamMemberControl:{findUnique:async()=>null},
    bot:{findFirstOrThrow:async()=>bot()}, run:{findUniqueOrThrow:async()=>({...run})},
    message:{findFirstOrThrow:vi.fn(async()=>structuredClone(source))},
    agentWorkbenchRecord:{findMany:async()=>[],findUnique:async({where}:any)=>records.get(where.id),
      findFirstOrThrow:async({where}:any)=>{const record=records.get(where.id);if(!record||record.userId!==where.userId||record.spaceId!==where.spaceId||record.kind!==where.kind)throw Error('Foreign record');return structuredClone(record);},
      create:async({data}:any)=>{if(records.has(data.id))throw Error('Unique claim conflict');records.set(data.id,structuredClone(data));return data;},
      updateMany:async({where,data}:any)=>{const row=records.get(where.id);if(!row||row.status!==where.status||(where.digest&&row.digest!==where.digest))return {count:0};Object.assign(row,data);return {count:1};}},
    teamAudit:{create:vi.fn(async()=>({}))}};
  db.$transaction=async(fn:any)=>fn(db);
  const execute=vi.fn(async function*(_ref:any,args:any){
    const call=JSON.parse(Buffer.from(args.argv[4],'base64').toString());
    let value:any=snapshot;
    if(call.operation==='start_edit_job'){
      launchCalls.push(call);
      if(state.launchLost)throw Error('Runtime reply lost');
      value={out:'rost-reviewed-jobs/'+call.claimId,reservedSeconds:call.seconds,snapshotSha256:snapshot.snapshotSha256};
    }
    yield {type:'stdout',data:JSON.stringify(value)};yield {type:'exit',code:0};
  });
  const registerWatch=vi.fn(async (_input:{out:string;threadId:string})=> 'watch-one');
  const service=new PolicyWorkflow({prisma:db,sandbox:{execute} as any,registerWatch});
  const reviewed=await service.agent('r','review',request);
  if (!('id' in reviewed) || typeof reviewed.id !== 'string') throw Error('Expected one reviewed edit');
  const review=records.get(reviewed.id)!;
  const launch=(effect='launch')=>service.agent('r',effect,{operation:'launch_edit',id:review.id});
  return {records,db,run,source,snapshot,state,service,review,launch,launchCalls,registerWatch};
}
afterEach(()=>vi.unstubAllEnvs());

it('claims one signed manager allowance across concurrent starts and attaches one watch',async()=>{
  const f=await fixture();
  const outcomes=await Promise.all([f.launch('first'),f.launch('retry')]);
  expect(outcomes).toContainEqual(expect.objectContaining({status:'watching',reservedSeconds:20,solveStarted:true}));
  expect(outcomes).toContainEqual(expect.objectContaining({reusedClaim:true,dispatchAuthorized:false}));
  expect(f.launchCalls).toHaveLength(1);expect(f.registerWatch).toHaveBeenCalledTimes(1);
  expect(f.launchCalls[0]).toMatchObject({seconds:20,reviewedSnapshotSha256:f.snapshot.snapshotSha256});
  expect(f.registerWatch).toHaveBeenCalledWith(expect.objectContaining({threadId:'t',out:'rost-reviewed-jobs/'+f.launchCalls[0].claimId}));
  await expect(f.launch('after-restart')).resolves.toMatchObject({reusedClaim:true,status:'watching'});
});

it('binds the real read-only watcher to the newly launched path and wakes only on terminal evidence',async()=>{
  const f=await fixture();
  const scope={userId:'u',spaceId:'s',botId:'b'};
  const observation={binding:'a'.repeat(64),deadlineUtc:Date.now()/1000+20,status:'preparing'};
  const execute=vi.fn(async function*(){
    yield {type:'stdout',data:JSON.stringify(observation)};yield {type:'exit',code:0};
  });
  const deps={prisma:f.db,sandbox:{execute} as any};
  let watch:unknown;
  f.registerWatch.mockImplementation(async ({out,threadId})=>{
    watch=await createRostJobWatch(deps,scope,out,threadId);
    return 'watch-one';
  });
  await expect(f.launch()).resolves.toMatchObject({status:'watching'});
  expect(watch).toMatchObject({out:'rost-reviewed-jobs/'+f.launchCalls[0].claimId,lastStatus:'preparing'});
  observation.status='running';
  const running=await pollRostJobWatch(deps,scope,watch);
  expect(running.wakeReason).toBeUndefined();
  observation.status='completed';
  const completed=await pollRostJobWatch(deps,scope,running);
  expect(completed.wakeReason).toBe('completion');
  await expect(pollRostJobWatch(deps,scope,completed)).rejects.toThrow('consumed');
  expect(f.launchCalls).toHaveLength(1);
});

it('does not infer a grant from quoted/negated text, out-of-range time, model arguments or a timer',async()=>{
  const f=await fixture();
  expect(policyWorkflowInput.safeParse({operation:'launch_edit',id:f.review.id,seconds:60}).success).toBe(false);
  for(const text of ['Do not run for 20 seconds.','The operator said "Run for 20 seconds."','Run for 0 seconds.','Run for 25 hours.']){
    f.source.blocks=[{kind:'text',text}];
    await expect(f.launch()).resolves.toMatchObject({status:'allowance_required',solveStarted:false});
  }
  for(const trigger of ['routine','follow_up','messaging']){
    f.run.trigger=trigger;
    await expect(f.launch()).rejects.toThrow('direct');
  }
  f.run.trigger='user';f.state.role='member';
  await expect(f.launch()).rejects.toThrow('manager role');
  expect(f.launchCalls).toHaveLength(0);expect(f.records.size).toBe(1);
});

it('does not retry a consumed grant when the launch reply is lost',async()=>{
  const f=await fixture();f.state.launchLost=true;
  await expect(f.launch()).resolves.toMatchObject({status:'launch_unconfirmed',solveStarted:null});
  await expect(f.launch('retry')).resolves.toMatchObject({status:'launch_unconfirmed',reusedClaim:true});
  expect(f.launchCalls).toHaveLength(1);expect(f.registerWatch).not.toHaveBeenCalled();
});

it('requires the approved exact card reply in owner-review and does not restart when monitoring fails',async()=>{
  const f=await fixture('owner_review');f.registerWatch.mockRejectedValue(new Error('Watch unavailable'));
  await expect(f.launch()).rejects.toThrow('owner decision');
  await f.service.decide(actor,f.review.id,f.review.digest,'approve');
  await expect(f.launch()).rejects.toThrow('direct reply');
  f.source.replyTo={threadId:'t',role:'bot',blocks:[{kind:'policy_approval',reviewId:f.review.id,botId:'b'}]};
  await expect(f.launch()).resolves.toMatchObject({status:'watch_unconfirmed',solveStarted:true});
  await expect(f.launch('retry')).resolves.toMatchObject({status:'watch_unconfirmed',solveStarted:true,reusedClaim:true});
  expect(f.launchCalls).toHaveLength(1);expect(f.registerWatch).toHaveBeenCalledTimes(1);
});

it('refuses drift and a replaced private computer before backend launch',async()=>{
  const f=await fixture();
  f.snapshot.candidate.sourceSha256='b'.repeat(64);
  await expect(f.launch()).rejects.toThrow('no longer current');
  f.snapshot.candidate.sourceSha256='a'.repeat(64);f.state.computerUser='other';
  await expect(f.launch()).resolves.toMatchObject({status:'launch_unconfirmed',solveStarted:null});
  expect(f.launchCalls).toHaveLength(0);expect(f.registerWatch).not.toHaveBeenCalled();
});
