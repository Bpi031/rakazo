import test from 'node:test';
import assert from 'node:assert/strict';
import {CodexProtocolRuntime,runtimeFailure} from './rakazo/packages/adapters/src/codex-protocol.mjs';
import {safeNativeDiff,usageDelta} from './rakazo/packages/adapters/src/native-protocol.mjs';
const terminal=(id)=>({method:'turn/completed',params:{threadId:id,turn:{id:'v',status:'completed'}}});
const receipt={schema:'rakazo/completion/v1',kind:'answer',outcome:'complete',message:'Checked answer',deliverables:[],evidence:[]};
const fixturePng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2kAAAAASUVORK5CYII=','base64');
function fixture({mode='execute',action='none',previous=null,tool=null,wrongResume=false,malformed=false,beforeResume=[],beforeInitialize=[],usage}={}){
 const sent=[],events=[],observed=[],finished=[];let closed=0;
 const request={runId:'r',botId:'b',threadId:'host',model:{id:'approved'},history:[],prompt:'Current explicit request',instructions:'Private context',tools:[{name:'shell',description:'Write',inputSchema:{type:'object'}},{name:'workspace_read',description:'Read',inputSchema:{type:'object'}}],nativeControl:{mode,prepare:async()=>({mode,action,previous,persistent:true,sessionKey:'a'.repeat(64)}),observe:async(kind,payload)=>observed.push({kind,payload}),finish:async(v)=>finished.push(v),receipt:async(v)=>{assert.equal(v.schema,receipt.schema);return{message:v.message,status:'answer_recorded'};},tool:async()=>({text:'fixture'})},executeTool:async()=>{throw new Error('Unexpected write dispatch');}};
 const session={close:async()=>{closed++;},send:async m=>{
  sent.push(m);if(!m.method)return;
  let result={};
  if(m.method==='model/list')result={data:[{id:'approved',supportedReasoningEfforts:[{reasoningEffort:'high'}],inputModalities:['text']}]};
  if(m.method==='skills/list')result={data:[{skills:[]}]};
  if(m.method==='configRequirements/read')result={requirements:null};
  if(['thread/start','thread/resume','thread/fork'].includes(m.method))result={thread:{id:m.method==='thread/fork'?'branch':wrongResume?'wrong':'t'}};
  if(['turn/start','review/start'].includes(m.method))result={turn:{id:'v'}};
  if(m.method==='initialize')events.push(...beforeInitialize);
  if(m.method==='thread/resume')events.push(...beforeResume);
  events.push({id:m.id,result});
  if(m.method==='thread/compact/start'){
   events.push({method:'turn/started',params:{threadId:'t',turn:{id:'compact'}}},{method:'turn/completed',params:{threadId:'t',turn:{id:'compact',status:'completed'}}});
  }
  if(m.method==='turn/start'||m.method==='review/start'){
   const threadId=m.params.threadId;
   if(usage)events.push({method:'thread/tokenUsage/updated',params:{threadId,turnId:'v',tokenUsage:usage}});
   if(tool==='native-ask')events.push({id:100,method:'item/tool/requestUserInput',params:{threadId,turnId:'v',questions:[{id:'choice',header:'Choice',question:'Which distribution?',options:[{label:'A',description:'First'},{label:'B',description:'Second'}]}]}});
   else if(tool)events.push({id:100,method:'item/tool/call',params:{threadId,turnId:'v',callId:'call',tool:tool==='shell'?'rakazo__shell':tool==='ask'?'rakazo__ask_user':tool==='image'?'rakazo__test_image':'rakazo__workspace_read',arguments:tool==='ask'?{question:'Which distribution?',options:['A','B']}:{path:'workspace/a.md'}}});
   if(m.method==='review/start')events.push({method:'item/completed',params:{threadId,turnId:'v',item:{type:'exitedReviewMode',review:'Advisory findings'}}});
   else events.push({method:'item/agentMessage/delta',params:{threadId,turnId:'v',delta:malformed?'invalid':JSON.stringify(receipt)}});
   events.push(terminal(threadId));
  }
 },messages:{async *[Symbol.asyncIterator](){for(let i=0;i<100;i++){if(!events.length)break;yield events.shift();}}}};
 request.openRuntimeSession=async()=>session;
 return{request,sent,observed,finished,closed:()=>closed};
}
async function collect(f,options={}){const out=[];for await(const e of new CodexProtocolRuntime({baseUrl:'http://rost-inference:8080/v1',models:['approved'],key:'x'.repeat(64),validateQuestion:data=>({success:true,data}),...options}).run(f.request,{userId:'u',spaceId:'s',botId:'b',runId:'r'}))out.push(e);return out;}
test('discovery precedes a structured completion and is owner-observed',async()=>{
 const f=fixture();const events=await collect(f);assert.deepEqual(f.sent.filter(m=>m.method).map(m=>m.method),['initialize','initialized','model/list','skills/list','configRequirements/read','thread/start','fs/watch','turn/start']);
 assert.ok(f.sent.find(m=>m.method==='turn/start').params.outputSchema);assert.equal(events.find(e=>e.type==='text').text,'Checked answer');assert.equal(f.finished[0].completed,true);assert.equal(f.closed(),1);
});
test('Plan denies mutation before dispatch, while scoped reads execute',async()=>{
 const denied=fixture({mode:'plan',tool:'shell'});await collect(denied);assert.equal(denied.sent.find(m=>m.id===100).result.success,false);
 const read=fixture({mode:'plan',tool:'read'});await collect(read);assert.equal(read.sent.find(m=>m.id===100).result.success,true);
});
test('unsupported provider output schemas use exact JSON instructions and host validation',async()=>{
 const f=fixture();await collect(f,{structuredOutputs:{approved:false}});
 assert.equal(f.sent.find(m=>m.method==='turn/start').params.outputSchema,undefined);
 const instructions=f.sent.find(m=>m.method==='thread/start').params.developerInstructions;
 assert.ok(instructions.includes('no provider JSON-schema response format'));
 assert.ok(instructions.includes('"rakazo/completion/v1"'));
 assert.equal(f.finished[0].completed,true);
 const invalid=fixture({malformed:true});await assert.rejects(collect(invalid,{structuredOutputs:{approved:false}}));
 assert.equal(invalid.finished[0].completed,false);
});
test('an approved raster attachment reaches Codex together with the chosen effort and read tool',async()=>{
 const f=fixture({tool:'read'});
 f.request.model.thinkingLevel='medium';
 f.request.currentTurnImages=[{name:'figure.png',mimeType:'image/png',data:fixturePng}];
 await collect(f,{modalities:{approved:['text','image']},reasoning:{approved:{default:'medium',levels:['medium']}},structuredOutputs:{approved:false}});
 const turn=f.sent.find(m=>m.method==='turn/start').params;
 assert.equal(turn.effort,'medium');assert.equal(turn.outputSchema,undefined);
 assert.deepEqual(turn.input.slice(1),[
  {type:'text',text:'Attached image: figure.png'},
  {type:'image',url:`data:image/png;base64,${fixturePng.toString('base64')}`}
 ]);
 assert.equal(f.sent.find(m=>m.id===100).result.success,true);
 assert.equal(f.finished[0].completed,true);
});
test('unapproved uploads are blocked before launch, while history does not block a text-only turn or duplicate image replay',async()=>{
 const attachment={name:'earlier.png',mimeType:'image/png',data:fixturePng};
 const denied=fixture();denied.request.currentTurnImages=[attachment];
 await assert.rejects(collect(denied),/ROST_IMAGE_ROUTE_UNAVAILABLE/);
 assert.equal(denied.sent.length,0);
 assert.deepEqual(denied.finished,[{completed:false,paused:false}]);
 for(const [f, options] of [[fixture(),{}],[fixture({previous:{threadId:'t'}}),{modalities:{approved:['text','image']}}]]){
  f.request.history=[{role:'user',content:'Earlier message',images:[attachment]}];
  await collect(f,options);
  assert.equal(f.sent.find(m=>m.method==='turn/start').params.input.filter(v=>v.type==='image').length,0);
 }
});
test('more than four current and historical images pass when their decoded bytes fit',async()=>{
 const f=fixture();
 const image=name=>({name,mimeType:'image/png',data:fixturePng});
 f.request.history=[{role:'user',content:'Earlier images',images:[image('earlier-1.png'),image('earlier-2.png')]}];
 f.request.currentTurnImages=Array.from({length:5},(_,i)=>image(`new-${i+1}.png`));
 const options={modalities:{approved:['text','image']}};
 await collect(f,options);
 const input=f.sent.find(m=>m.method==='turn/start').params.input;
 assert.equal(input.filter(part=>part.type==='image').length,7);
 assert.deepEqual(input.slice(1).filter(part=>part.type==='text').map(part=>part.text),
   ['earlier-1.png','earlier-2.png','new-1.png','new-2.png','new-3.png','new-4.png','new-5.png'].map(name=>'Attached image: '+name));
 const oversized=fixture();
 oversized.request.currentTurnImages=Array.from({length:5},(_,i)=>({...image(`large-${i+1}.png`),
   data:Buffer.concat([fixturePng,Buffer.alloc(200_000)])}));
 await collect(oversized,options);
 assert.equal(oversized.sent.find(m=>m.method==='turn/start').params.input.filter(p=>p.type==='image').length,5);
 const invalid=fixture();
 invalid.request.currentTurnImages=[{...image('wrong.png'),data:Buffer.from('not a PNG')}];
 await assert.rejects(collect(invalid,options),/^Error: ROST_MODEL_IMAGE_INVALID:/);
 assert.equal(invalid.sent.length,0);
 assert.deepEqual(invalid.finished,[{completed:false,paused:false}]);
});
test('image rejection releases the native claim so a corrected turn can start',async()=>{
 let owned=false;
 const f=fixture(), control=f.request.nativeControl;
 const prepare=control.prepare, finish=control.finish;
 control.prepare=async fingerprint=>{
  if(owned) throw new Error('Native session already owned');
  owned=true;
  return prepare(fingerprint);
 };
 control.finish=async value=>{owned=false;await finish(value);};
 f.request.currentTurnImages=[{name:'large.png',mimeType:'image/png',data:Buffer.alloc(1_000_001)}];
 const options={modalities:{approved:['text','image']}};
 await assert.rejects(collect(f,options),/ROST_MODEL_IMAGE_INVALID/);
 assert.equal(f.sent.length,0);
 assert.equal(owned,false);
 f.request.currentTurnImages=[{name:'fixed.png',mimeType:'image/png',data:fixturePng}];
 await collect(f,options);
 assert.equal(f.finished.at(-1).completed,true);
});
test('vision permission changes retire an incompatible native resume',async()=>{
 let previous=null;
 const fingerprints=[];
 for(const allowed of [true,true,false,false,true]){
  const f=fixture(), prepare=f.request.nativeControl.prepare;
  f.request.history=[{role:'user',content:'Earlier photo',images:[{name:'earlier.png',mimeType:'image/png',data:fixturePng}]}];
  f.request.nativeControl.prepare=async fingerprint=>{
   fingerprints.push(fingerprint);
   return {...await prepare(),previous:previous?.fingerprint===fingerprint?previous:null};
  };
  await collect(f,{modalities:{approved:allowed?['text','image']:['text']}});
  const resumed=f.sent.some(m=>m.method==='thread/resume');
  const preceding=fingerprints.at(-2);
  assert.equal(resumed,fingerprints.length===2||fingerprints.length===4);
  assert.equal(f.sent.find(m=>m.method==='turn/start').params.input.filter(part=>part.type==='image').length,
   allowed&&!resumed?1:0);
  previous={fingerprint:fingerprints.at(-1),threadId:'t'};
  if(preceding) assert.equal(preceding===previous.fingerprint,resumed);
 }
});
test('native resume sends only the new request and rejects changed identity',async()=>{
 const f=fixture({previous:{threadId:'t',turnId:'old',usage:{inputTokens:1}}});await collect(f);
 assert.ok(f.sent.find(m=>m.method==='thread/resume'));assert.equal(f.sent.find(m=>m.method==='turn/start').params.input[0].text,'Current explicit request');
 await assert.rejects(collect(fixture({previous:{threadId:'t'},wrongResume:true})),/identity/);
});
test('returns image tool results only to approved image models',async()=>{
 for(const allowed of [true,false]){
  const f=fixture({tool:'image'});
  f.request.tools.push({name:'test_image',description:'Synthetic image',inputSchema:{type:'object'}});
  f.request.executeTool=async()=>({kind:'agent_tool_result',content:[
   {type:'text',text:'Image read'}, {type:'image',mimeType:'image/png',data:fixturePng.toString('base64')}]});
  await collect(f,{modalities:{approved:allowed?['text','image']:['text']}});
  const result=f.sent.find(m=>m.id===100).result;
  assert.equal(result.success,true);
  assert.deepEqual(result.contentItems[1], allowed
   ?{type:'inputImage',imageUrl:`data:image/png;base64,${fixturePng.toString('base64')}`}
   :{type:'inputText',text:'[tool image omitted: model does not support images]'});
 }
});
test('gateway image errors have actionable messages without raw diagnostics',()=>{
 for(const [source,target] of [['INFERENCE_IMAGE_BYTES','ROST_MODEL_IMAGE_BYTES'],
  ['INFERENCE_IMAGE_INVALID','ROST_MODEL_IMAGE_INVALID'],['INFERENCE_IMAGE_UNSUPPORTED','ROST_IMAGE_ROUTE_UNAVAILABLE']]){
  const error=runtimeFailure({message:`HTTP: ${source}: private text`});
  assert.ok(error.message.startsWith(target+':'));
  assert.ok(!error.message.includes('private text'));
 }
});
test('mutable scratchpad does not change stable session identity; authority and tools do',async()=>{
 const fingerprints=[];
 for(const [instructions,stable,tools] of [['notes one','authority',[]],['notes two','authority',[]],['notes two','changed authority',[]],['notes two','authority',[{name:'extra',inputSchema:{type:'object'}}]]]){
  const f=fixture();f.request.instructions=instructions;f.request.sessionInstructions=stable;f.request.tools.push(...tools);
  const prepare=f.request.nativeControl.prepare;f.request.nativeControl.prepare=async fingerprint=>{fingerprints.push(fingerprint);return prepare();};
  await collect(f);
  assert.ok(f.sent.find(m=>m.method==='thread/start').params.developerInstructions.includes(instructions));
 }
 assert.equal(fingerprints[0],fingerprints[1]);assert.notEqual(fingerprints[0],fingerprints[2]);assert.notEqual(fingerprints[0],fingerprints[3]);
});
test('resumed status is per-turn while accounting and the next resume keep their correct scopes',async()=>{
 const baseline={inputTokens:59035,cachedInputTokens:54219,outputTokens:226,reasoningOutputTokens:0,totalTokens:59261};
 const total={inputTokens:132026,cachedInputTokens:119124,outputTokens:362,reasoningOutputTokens:0,totalTokens:132388};
 const f=fixture({previous:{threadId:'t',turnId:'old',usage:baseline},usage:{total,last:{totalTokens:26152},modelContextWindow:258400}});
 const events=await collect(f);
 const status=events.find(e=>e.type==='status'&&e.value.usage).value.usage;
 assert.deepEqual(status,{scope:'turn',inputTokens:72991,cachedInputTokens:64905,outputTokens:136,reasoningTokens:0,totalTokens:73127,contextUsedTokens:26152,contextWindow:258400});
 const accounting=events.find(e=>e.type==='usage');
 assert.equal(accounting.inputTokens,8086);assert.equal(accounting.cacheReadTokens,64905);assert.equal(accounting.totalTokens,73127);
 assert.deepEqual(f.finished[0].usage,total);
});
test('first turn retains counts; reset or missing resume counters stay unknown, not fabricated zero',async()=>{
 const total={inputTokens:100,cachedInputTokens:20,outputTokens:10,reasoningOutputTokens:2,totalTokens:110};
 const first=await collect(fixture({usage:{total,last:{totalTokens:40},modelContextWindow:1000}}));
 assert.equal(first.find(e=>e.type==='status'&&e.value.usage).value.usage.totalTokens,110);
 const reset=await collect(fixture({previous:{threadId:'t',usage:{...total,totalTokens:120}},usage:{total,last:{totalTokens:40}}}));
 const value=reset.find(e=>e.type==='status'&&e.value.usage).value.usage;
 assert.equal(value.totalTokens,null);assert.equal(value.contextUsedTokens,40);
});
test('resume accepts only expected passive lifecycle metadata before its response',async()=>{
 const beforeResume=[{method:'thread/status/changed',params:{threadId:'t',status:{type:'idle'}}},
  {method:'warning',params:{threadId:'t',message:'Fixture metadata'}}];
 const f=fixture({previous:{threadId:'t',turnId:'old'},beforeResume});await collect(f);
 assert.equal(f.finished[0].completed,true);assert.equal(f.sent.filter(m=>m.method==='turn/start').length,1);
 for(const event of [
  {method:'thread/status/changed',params:{threadId:'other'}},
  {method:'item/agentMessage/delta',params:{threadId:'t',turnId:'old',delta:'historical text'}},
  {id:100,method:'item/tool/call',params:{threadId:'t',turnId:'old',tool:'rakazo__shell',callId:'old',arguments:{}}},
 ]){
  const denied=fixture({previous:{threadId:'t',turnId:'old'},beforeResume:[event]});
  await assert.rejects(collect(denied),/Cross-thread|bound/);assert.equal(denied.finished[0].completed,false);
  assert.equal(denied.sent.some(m=>m.method==='turn/start'),false);
 }
});
test('only notification-only app-scoped MCP startup events may have a null thread',async()=>{
 for(const method of ['mcpServer/startupStatus/updated','mcpServer/oauthLogin/completed']){
  const f=fixture({beforeInitialize:[{method,params:{threadId:null,name:'fixture'}}]});
  await collect(f);assert.equal(f.finished[0].completed,true);
 }
 for(const event of [
  {method:'thread/status/changed',params:{threadId:null}},
  {method:'mcpServer/startupStatus/updated',params:{threadId:'other'}},
  {id:100,method:'mcpServer/startupStatus/updated',params:{threadId:null}},
 ])await assert.rejects(collect(fixture({beforeInitialize:[event]})),/Cross-thread/);
});
test('fork creates a separate native thread, never copies files or starts a solver',async()=>{
 const f=fixture({mode:'plan',action:'fork',previous:{threadId:'t',turnId:'old'}});await collect(f);
 assert.equal(f.sent.find(m=>m.method==='thread/fork').params.lastTurnId,'old');assert.equal(f.sent.find(m=>m.method==='turn/start').params.threadId,'branch');assert.equal(f.finished[0].threadId,'branch');
});
test('compaction finishes before the one requested agent turn',async()=>{
 const f=fixture({action:'compact',previous:{threadId:'t',turnId:'old'}});await collect(f);assert.ok(f.sent.find(m=>m.method==='thread/compact/start'));assert.equal(f.sent.filter(m=>m.method==='turn/start').length,1);
});
test('review is an advisory native review turn, not a second execution turn',async()=>{
 const f=fixture({mode:'plan',action:'review'});const out=await collect(f);assert.equal(f.sent.filter(m=>m.method==='turn/start').length,0);assert.equal(out.find(e=>e.type==='text').text,'Advisory findings');assert.equal(f.observed.at(-1).payload.policyApprovalGranted,false);
});
test('malformed completion never commits a completed checkpoint',async()=>{
 const f=fixture({malformed:true});await assert.rejects(collect(f));assert.equal(f.finished[0].completed,false);assert.equal(f.closed(),1);
});
test('a native question closes and records a paused fence before exposing the choice',async()=>{
 const f=fixture({tool:'ask'});f.request.tools.push({name:'ask_user',description:'Ask',inputSchema:{type:'object'}});
 const out=await collect(f);assert.ok(out.some(e=>e.type==='ask'));assert.equal(f.finished[0].paused,true);assert.equal(f.finished[0].completed,false);assert.equal(f.closed(),1);
});
for(const tool of ['ask','native-ask'])test(`${tool} persists attributed usage before exposing a question and resumes without double counting`,async()=>{
 const baseline={inputTokens:100,cachedInputTokens:20,outputTokens:10,reasoningOutputTokens:0,totalTokens:110};
 const total={inputTokens:200,cachedInputTokens:70,outputTokens:30,reasoningOutputTokens:0,totalTokens:230};
 const f=fixture({tool,previous:{threadId:'t',usage:baseline},usage:{total}}),recorded=[];
 f.request.tools.push({name:'ask_user',description:'Ask',inputSchema:{type:'object'}});
 f.request.onUsage=async event=>{
  assert.equal(event.provider,'codex-foundry');assert.equal(event.model,'approved');
  assert.equal(f.closed(),1);recorded.push({...event});
 };
 const out=await collect(f);
 assert.equal(recorded.length,1);assert.equal(recorded[0].callId,'r:codex:t');
 assert.equal(recorded[0].inputTokens,50);assert.equal(recorded[0].cacheReadTokens,50);assert.equal(recorded[0].totalTokens,120);
 assert.equal(out.filter(e=>e.type==='ask').length,1);assert.equal(out.some(e=>e.type==='done'),false);
 assert.equal(f.finished.length,1);assert.equal(f.finished[0].paused,true);assert.deepEqual(f.finished[0].usage,total);
 const resumed=fixture({previous:f.finished[0],usage:{total:{...total,inputTokens:210,totalTokens:240}}});
 resumed.request.runId='r';const second=await collect(resumed);
 assert.equal(second.find(e=>e.type==='usage').totalTokens,10);
});
for(const tool of ['ask',null])test(`accounting failure at ${tool??'completion'} is an application error, not success or provider failure`,async()=>{
 const f=fixture({tool});f.request.tools.push({name:'ask_user',description:'Ask',inputSchema:{type:'object'}});
 const failure=new Error('private database payload');let writes=0;const out=[];
 f.request.onUsage=async()=>{writes++;throw failure;};
 await assert.rejects(async()=>{for await(const e of new CodexProtocolRuntime({models:['approved'],key:'x'.repeat(64)}).run(f.request,{spaceId:'s',userId:'u',botId:'b',runId:'r'}))out.push(e);},error=>{
  assert.match(error.message,/^ROST_USAGE_RECORD_FAILED:/);assert.equal(error.cause,failure);assert.ok(!error.message.includes('private database'));return true;
 });
 assert.equal(writes,1);assert.equal(out.some(e=>e.type==='ask'||e.type==='done'),false);assert.equal(f.finished[0].completed,false);
});
test('immediate answer continuation cannot be deleted by the old paused generator cleanup',async()=>{
 const runtime=new CodexProtocolRuntime({baseUrl:'http://rost-inference:8080/v1',models:['approved'],key:'x'.repeat(64)});
 const context={userId:'u',spaceId:'s',botId:'b',runId:'r'};
 const f=fixture({tool:'ask'});f.request.tools.push({name:'ask_user',description:'Ask',inputSchema:{type:'object'}});
 const first=runtime.run(f.request,context);
 while((await first.next()).value?.type!=='ask'){}
 assert.equal(runtime.active.size,0);
 const secondFixture=fixture();const second=runtime.run(secondFixture.request,context);
 await second.next();assert.equal(runtime.active.size,1);
 await first.return();assert.equal(runtime.active.size,1);
 await second.return();assert.equal(runtime.active.size,0);
});
test('diffs omit secret/outside paths and resumed usage never double-counts totals',()=>{
 assert.equal(safeNativeDiff('diff --git a/.env b/.env\n+++ b/.env\n+key').redacted,true);
 assert.equal(safeNativeDiff('+++ b/workspace/policy.rost\n+rule').redacted,false);
 assert.equal(usageDelta({totalTokens:120},{totalTokens:100}).totalTokens,20);
 assert.equal(usageDelta({totalTokens:20},{totalTokens:100}).totalTokens,null);
});
