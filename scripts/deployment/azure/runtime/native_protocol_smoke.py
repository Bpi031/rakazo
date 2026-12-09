"""Pinned Codex lifecycle and guarded gateway smoke against a loopback upstream."""
import argparse
import base64
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import hmac
import json
import os
from pathlib import Path
import selectors
import signal
import socket
import subprocess
import tempfile
import threading
import time
import importlib.util

spec=importlib.util.spec_from_file_location('gateway_fixture',Path(__file__).with_name('inference_gateway.py'))
gateway=importlib.util.module_from_spec(spec);spec.loader.exec_module(gateway)


def gateway_sources():
    root=Path(__file__).resolve().parent
    def sha(path):
        with path.open('rb') as stream:
            return hashlib.file_digest(stream,'sha256').hexdigest()
    return {'gatewaySha256':sha(root/'inference_gateway.py'),
            'gatewayModules':{f'gateway/{path.name}':sha(path) for path in (root/'gateway').glob('*.py')}}


def smoke(binary, *, source_first=False, server_compaction_fixture=False, guarded_fixture=False, loopback_proxy=False,
          proxy_factory=None, gateway_port=0):
    if guarded_fixture and server_compaction_fixture:
        raise ValueError('the initial guarded fixture does not qualify compaction')
    if (loopback_proxy or proxy_factory) and not guarded_fixture:
        raise ValueError('the proxy fixture requires guarded streaming')
    if loopback_proxy and proxy_factory:
        raise ValueError('select exactly one fixture proxy')
    if gateway_port and proxy_factory is None:
        raise ValueError('a fixed gateway port requires an explicit proxy fixture')
    requests=[]
    rejection=None
    skill_sha256=None
    compaction={'id':'cmp_fixture','type':'compaction','encrypted_content':'opaque-compaction-fixture'}
    listened=threading.Event()
    early_text='Offline guarded text before terminal'
    private_item={'id':'rs_offline','type':'reasoning','summary':[],
                  'encrypted_content':'offline-private-provider-fixture'}
    gateway_handler=gateway.handler({}, '', None)

    def guarded_events(response):
        yield 'response.created', {'response': {**response, 'status': 'in_progress', 'output': []}}
        for index,item in enumerate(response['output']):
            added={**item,'status':'in_progress'}
            if item['type']=='message':added['content']=[]
            elif item['type']=='function_call':added['arguments']=''
            yield 'response.output_item.added', {'output_index':index,'item':added}
            position={'output_index':index,'item_id':item['id']}
            if item['type']=='message':
                for part_index,part in enumerate(item['content']):
                    position['content_index']=part_index
                    yield 'response.content_part.added', {**position,'part':{**part,'text':''}}
                    yield 'response.output_text.delta', {**position,'delta':part['text']}
                    yield 'response.output_text.done', {**position,'text':part['text']}
                    yield 'response.content_part.done', {**position,'part':part}
            elif item['type']=='function_call':
                yield 'response.function_call_arguments.delta', {**position,'delta':item['arguments']}
                yield 'response.function_call_arguments.done', {**position,'arguments':item['arguments']}
            yield 'response.output_item.done', {'output_index':index,'item':item}
        yield 'response.completed', {'response':response}

    class Handler(BaseHTTPRequestHandler):
        error=gateway_handler.error
        def log_message(self,*_args):pass
        def do_POST(self):
            size=int(self.headers.get('Content-Length','0'))
            if not 0<size<2*1024**2 or len(requests)>=(14 if guarded_fixture else 13):self.send_error(400);return
            scope={'model':'offline-native','nativeLane':'plan'}
            try:
                raw=json.loads(self.rfile.read(size))
                if guarded_fixture:
                    if (raw.get('model')!='offline-native' or raw.get('store') is not False
                            or raw.get('parallel_tool_calls') is not False or raw.get('stream') is not True
                            or self.path!='/v1/responses'):
                        raise ValueError('wrong guarded upstream request')
                    body,allowed=raw,{}
                else:
                    checked=gateway.checked_request(raw,scope,output_cap=gateway.MAX_ROUTE_OUTPUT)
                    body,allowed=gateway.native_tools(checked,scope)
            except ValueError as error:
                self.send_error(400,str(error));return
            names=[]
            for tool in body.get('tools',[]):
                if tool.get('type')=='namespace':names.extend(t.get('name','') for t in tool.get('tools',[]))
                else:names.append(tool.get('name',''))
            if any(n in {'exec_command','shell','apply_patch','write_stdin','spawn_agent','run_agent','view_image','create_goal','update_goal'} for n in names):
                self.send_error(400);requests.append({'unsafe_tools':names});return
            requests.append({'path':self.path,'tools':names})
            if len(requests)==2 and not any(
                item.get('type')=='function_call_output' and item.get('call_id')=='read_fixture'
                and 'Fixture read-only content' in json.dumps(item.get('output'))
                for item in body.get('input',[]) if isinstance(item,dict)
            ):
                self.send_error(400);return
            if server_compaction_fixture and len(requests) in (2,3) and not any(
                item.get('type')=='compaction' and item.get('encrypted_content')==compaction['encrypted_content']
                for item in body.get('input',[]) if isinstance(item,dict)
            ):
                self.send_error(400,'Codex did not replay the opaque compaction fixture');return
            if rejection and rejection!='guarded_invalid':
                if guarded_fixture:self.send_error(504);return
                if rejection in ('output_limit','response_body_limit'):self.error(422,response_reason=rejection)
                else:gateway_handler.upstream_error(self,rejection)
                return
            if guarded_fixture and len(requests)>1 and not any(
                item.get('type')=='reasoning' and item.get('id')==private_item['id']
                and item.get('encrypted_content')==private_item['encrypted_content']
                for item in body.get('input',[]) if isinstance(item,dict)
            ):
                self.send_error(400,'Missing restored private reasoning');return
            receipt={'schema':'rakazo/completion/v1','kind':'answer','outcome':'complete','message':'Offline reviewed answer','deliverables':[],'evidence':[]}
            item={'id':'msg_'+str(len(requests)),'type':'message','role':'assistant','status':'completed','content':[{'type':'output_text','text':json.dumps(receipt),'annotations':[]}]}
            if len(requests)==1:
                item={'id':'call_read','type':'function_call','name':'rakazo__workspace_read','call_id':'read_fixture','arguments':json.dumps({'path':'workspace/a.md'}),'status':'completed'}
            output=[compaction,item] if server_compaction_fixture and len(requests)==1 else [item]
            if guarded_fixture and len(requests)==1:
                output[:0]=[{'id':'msg_before_tool','type':'message','role':'assistant','phase':'commentary',
                            'status':'completed','content':[{'type':'output_text','text':early_text,'annotations':[]}]},
                            private_item]
            if rejection=='guarded_invalid':
                output.append({'id':'call_never','type':'function_call','name':'rakazo__workspace_read',
                     'call_id':'never_dispatch_fixture','arguments':'{"path":"workspace/a.md"}','status':'completed'})
            response={'id':'resp_'+str(len(requests)),'object':'response','created_at':1,'status':'completed','model':'offline-native','output':output,'usage':{'input_tokens':10,'output_tokens':3,'total_tokens':13,'input_tokens_details':{'cached_tokens':0},'output_tokens_details':{'reasoning_tokens':0}}}
            if guarded_fixture:
                from gateway.responses import sse_event
                self.send_response(200);self.send_header('content-type','text/event-stream');self.end_headers()
                for seq,(kind,fields) in enumerate(guarded_events(response)):
                    if rejection=='guarded_invalid' and kind=='response.completed':
                        fields={'response':{**response,'output':[*output[:-1],{**output[-1],'arguments':'{}'}]}}
                    self.wfile.write(sse_event(kind,seq,**fields));self.wfile.flush()
                    if fields.get('delta')==early_text and not listened.wait(timeout=10):
                        raise TimeoutError('Codex did not emit the early text before the fixture terminal')
                return
            gateway.native_output(response,allowed)
            framed=gateway.completed_response_stream(response)
            assert gateway.passthrough_usage(framed,True)==response['usage']
            self.send_response(200);self.send_header('content-type','text/event-stream');self.end_headers()
            self.wfile.write(framed);self.wfile.flush()
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler);server.daemon_threads=True
    worker=threading.Thread(target=server.serve_forever,daemon=True);worker.start()
    class Client:
        def __init__(self,home,cwd):
            config={'model':client_model,'model_provider':'fixture','model_providers.fixture.name':'Offline fixture','model_providers.fixture.base_url':f'http://127.0.0.1:{client_port}/v1','model_providers.fixture.env_key':'OFFLINE_KEY','model_providers.fixture.wire_api':'responses','model_providers.fixture.request_max_retries':0,'model_providers.fixture.stream_max_retries':0,'web_search':'disabled','history.persistence':'none','analytics.enabled':False,'feedback.enabled':False,'otel.metrics_exporter':'none','otel.trace_exporter':'none','otel.exporter':'none'}
            for name in ['shell_tool','unified_exec','code_mode_host','code_mode','multi_agent','apps','plugins','browser_use','computer_use','image_generation','in_app_browser','hooks','shell_snapshot','skill_mcp_dependency_install']:config['features.'+name]=False
            config.update({'tools.view_image':False,'features.goals':False})
            argv=[str(binary)]
            for k,v in config.items():argv.extend(['-c',k+'='+json.dumps(v)])
            self.p=subprocess.Popen([*argv,'app-server','--listen','stdio://'],cwd=cwd,env={'PATH':os.environ['PATH'],'HOME':str(home),'CODEX_HOME':str(home),'OFFLINE_KEY':client_key},stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True)
            self.selector=selectors.DefaultSelector();self.selector.register(self.p.stdout,selectors.EVENT_READ);self.buffer=bytearray();self.queue=[];self.seq=0;self.early=''
            self.rpc('initialize',{'clientInfo':{'name':'rost_native_fixture','version':'1'},'capabilities':{'experimentalApi':True}});self.send({'method':'initialized','params':{}})
        def send(self,v):self.p.stdin.write(json.dumps(v).encode()+b'\n');self.p.stdin.flush()
        def event(self,seconds=25):
            end=time.monotonic()+seconds
            while time.monotonic()<end:
                if self.queue:
                    value=self.queue.pop(0)
                    if guarded_fixture and not listened.is_set() and value.get('method')=='item/agentMessage/delta':
                        self.early+=value['params']['delta']
                        if early_text in self.early:listened.set()
                    return value
                if not self.selector.select(timeout=.1):continue
                chunk=os.read(self.p.stdout.fileno(),65536)
                if not chunk:raise ValueError('Native protocol EOF')
                self.buffer.extend(chunk)
                if len(self.buffer)>2*1024**2:raise ValueError('Native frame cap')
                while b'\n' in self.buffer:
                    line,_,rest=self.buffer.partition(b'\n');self.buffer[:]=rest;self.queue.append(json.loads(line))
            raise TimeoutError('Native protocol deadline')
        def rpc(self,method,params):
            self.seq+=1;expected=self.seq;self.send({'id':expected,'method':method,'params':params})
            while True:
                value=self.event()
                if value.get('id')==expected:
                    if 'error' in value:raise ValueError('Native method rejected: '+method+' '+str(value['error'].get('code')))
                    return value['result']
        def complete(self, *, expect_gateway_code=None):
            called=False
            while True:
                e=self.event()
                if e.get('method')=='item/tool/call':
                    assert not expect_gateway_code, 'Rejected model reply dispatched a tool'
                    assert not called and e['params']['tool']=='rakazo__workspace_read';called=True
                    self.send({'id':e['id'],'result':{'success':True,'contentItems':[{'type':'inputText','text':'Fixture read-only content'}]}})
                    continue
                if e.get('method')=='turn/completed':
                    if expect_gateway_code:
                        turn=e['params']['turn']; error=turn.get('error') or {}
                        assert turn['status']=='failed', turn['status']
                        assert any(expect_gateway_code in (error.get(key) or '')
                                   for key in ('message','additionalDetails')), error
                        return turn['id'],called
                    assert e['params']['turn']['status']=='completed',{'native_error':e['params']['turn'].get('error'),'catalogs':requests}
                    return e['params']['turn']['id'],called
                if e.get('id') is not None:raise ValueError('Unexpected native server request: '+str(e.get('method'))+' '+str(e.get('error')))
        def close(self):
            self.selector.close();self.p.stdin.close()
            try:os.killpg(self.p.pid,signal.SIGTERM)
            except ProcessLookupError:pass
            try:self.p.wait(timeout=5)
            except subprocess.TimeoutExpired:os.killpg(self.p.pid,signal.SIGKILL);self.p.wait()
            self.p.stdout.close()
    try:
      with ExitStack() as stack:
        directory=stack.enter_context(tempfile.TemporaryDirectory(prefix='rost-native-smoke-'))
        root=Path(directory);home=root/'state';home.mkdir()
        client_port=server.server_port
        client_model='offline-native'
        client_key='not-a-real-key'
        if guarded_fixture:
            proxy_spec=importlib.util.spec_from_file_location('socket_proxy_fixture',
                Path(__file__).with_name('gateway_proxy_smoke.py'))
            fixture=importlib.util.module_from_spec(proxy_spec);proxy_spec.loader.exec_module(fixture)
            from gateway.qualification import compile_offline_probe
            key='offline-codex-gateway-pair-'*3
            secret=root/'fake-credential';secret.write_text('offline-fixture-not-a-provider-key')
            row={'model':'native-fixture','upstream_model':client_model,'provider':'openai',
                 'base_url':'https://native-fixture.invalid/v1','credential_file':str(secret),
                 'auth_header':'Authorization','guarded_responses':True,'upstream_api':'responses',
                 'reasoning_effort':'medium','enabled':False}
            ledger=gateway.Ledger(root/'usage.sqlite')
            continuations=gateway.Continuations(root/'continuations.sqlite')
            profile={**gateway.guarded_runtime_profile(),'budget':{}}
            contract=compile_offline_probe(row,profile,output_cap=gateway.MAX_OUTPUT)
            client_model=contract.session_model
            scope={'space':'smoke-space','user':'smoke-user','bot':'smoke-bot','run':'smoke-run',
                   'model':client_model,'nativeLane':'plan','exp':int(time.time())+180}
            encode=lambda raw:base64.urlsafe_b64encode(raw).decode().rstrip('=')
            payload=encode(json.dumps(scope).encode())
            client_key=payload+'.'+encode(hmac.digest(key.encode(),payload.encode(),'sha256'))

            def dial(host,port,watch):
                if (host,port)!=('native-fixture.invalid',443):
                    raise AssertionError('fixture refused an external dial')
                connection=socket.create_connection(('127.0.0.1',server.server_port),timeout=2)
                watch.attach(connection)
                return connection

            def transport(outbound,**kwargs):
                return gateway.open_guarded(outbound,dial=dial,**kwargs)

            stack.callback(setattr,gateway,'FAILURE_LOG',gateway.FAILURE_LOG)
            gateway.FAILURE_LOG=root/'failures.jsonl'
            prepared=gateway.handler({row['model']:row},key,ledger,continuations,guarded_transport=transport,
                                     guarded_contracts=(contract,),offline_qualification=True)
            client_port=stack.enter_context(fixture.running(ThreadingHTTPServer(('127.0.0.1',gateway_port),prepared)))
        if proxy_factory:
            client_port=stack.enter_context(proxy_factory(client_port))
        elif loopback_proxy:
            client_port=stack.enter_context(fixture.relay(client_port))
        version=subprocess.run([str(binary),'--version'],env={'PATH':os.environ['PATH'],'HOME':str(home),'CODEX_HOME':str(home)},
                               capture_output=True,text=True,timeout=15,check=True).stdout.strip()
        if source_first:
            rost_source = os.environ.get("ROST_SOURCE_CHECKOUT")
            if not rost_source:
                raise ValueError("--source-first requires ROST_SOURCE_CHECKOUT")
            spec=importlib.util.spec_from_file_location('source_first_bundle',
                Path(rost_source)/'scripts/deployment/office_harness/prepare.py')
            bundle=importlib.util.module_from_spec(spec);spec.loader.exec_module(bundle)
            bundle.prepare(None,root/'bundle','source-first');workspace=root/'bundle/workspace'
            manifest=json.loads((root/'bundle/manifest.json').read_bytes())
        else:
            workspace=root/'workspace';workspace.mkdir()
        (workspace/'a.md').write_text('fixture')
        c=Client(home,workspace)
        try:
            for method,params in [('model/list',{'limit':100}),('skills/list',{'cwds':[str(workspace)],'forceReload':True}),('configRequirements/read',{})]:
                result=c.rpc(method,params)
                if source_first and method=='skills/list':
                    skills=[skill for entry in result['data'] for skill in entry['skills'] if skill['name']=='rost']
                    assert len(skills)==1,{'rost_skills':len(skills)}
                    skill_path=Path(skills[0]['path']).resolve()
                    assert skill_path==(workspace/'skills/rost/SKILL.md').resolve()
                    skill_sha256=hashlib.sha256(skill_path.read_bytes()).hexdigest()
                    assert skill_sha256==manifest['files']['workspace/skills/rost/SKILL.md']
            thread=c.rpc('thread/start',{'model':client_model,'cwd':str(workspace),'approvalPolicy':'never','sandbox':'read-only','ephemeral':False,'dynamicTools':[{'type':'function','name':'rakazo__workspace_read','description':'Read fixture','inputSchema':{'type':'object','properties':{'path':{'type':'string'}},'required':['path']}}]})['thread']['id']
            c.rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Read the fixture with workspace_read and return a JSON completion receipt.'}],
                                **({} if guarded_fixture else {'outputSchema':{'type':'object'}})})
            turn,called=c.complete();assert called
            if guarded_fixture:assert listened.is_set()
        finally:c.close()
        c=Client(home,workspace)
        try:
            assert c.rpc('thread/resume',{'threadId':thread,'excludeTurns':True})['thread']['id']==thread
            if guarded_fixture:
                history=list(home.rglob('rollout-*.jsonl'))
                assert history, 'Codex did not persist its native session'
                saved=b'\n'.join(path.read_bytes() for path in history)
                assert gateway.GUARDED_REFERENCE_PREFIX.encode() in saved, 'Codex did not persist a signed reference'
                assert private_item['encrypted_content'].encode() not in saved, 'Codex persisted private provider bytes'
                c.rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Use the same reviewed history.'}]})
                _,called=c.complete();assert not called and len(requests)==3
                assert 'rakazo__workspace_read' in requests[-1]['tools'], 'Resume lost scoped tools'
                for rejection,code in (('timeout','INFERENCE_MODEL_WAIT_EXPIRED'),
                                       ('guarded_invalid','stream closed before response.completed')):
                    count=len(requests)
                    c.rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Exercise a rejected reply.'}]})
                    _,called=c.complete(expect_gateway_code=code)
                    assert not called and len(requests)==count+1, f'Codex retried a rejected request: {code}'
                return {'schema':'rost/gateway-codex-loopback-smoke/v2',**gateway_sources(),
                        'status':'passed','native_cli':True,'version':version,'live_provider':False,
                        'solver_started':False,'license_read':False,'provider_requests':len(requests),
                        'guarded_gateway_handler':True,'guarded_private_replay_after_resume':True,
                        'guarded_early_text_before_terminal':listened.is_set(),
                        'guarded_rejection_no_tool_or_retry':True,'scoped_tool_call':True,
                        'resume_new_process':True,'gateway_errors_reported_no_retry':True,
                        'guarded_loopback_proxy':loopback_proxy,'guarded_injected_proxy_fixture':proxy_factory is not None}
            c.rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Return an answer using the same registered private tools.'}],'outputSchema':{'type':'object'}});c.complete()
            assert 'rakazo__workspace_read' in requests[-1]['tools'],'Resume lost scoped tools'
            fork=c.rpc('thread/fork',{'threadId':thread,'lastTurnId':turn,'excludeTurns':True,'sandbox':'read-only'})['thread']['id'];assert fork!=thread
            c.rpc('fs/watch',{'watchId':'fixture','path':str(workspace)})
            (workspace/'changed.md').write_text('fixture update')
            end=time.monotonic()+5;changed=False
            while time.monotonic()<end:
                e=c.event(seconds=5)
                if e.get('method')=='fs/changed':changed=True;break
            assert changed
            c.rpc('thread/compact/start',{'threadId':thread});c.complete()
            c.rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Return the checked JSON receipt.'}],'outputSchema':{'type':'object'}});c.complete()
            assert 'rakazo__workspace_read' in requests[-1]['tools'],'Compaction lost scoped tools'
            c.rpc('turn/start',{'threadId':fork,'input':[{'type':'text','text':'Discuss the copied history without tools.'}],'outputSchema':{'type':'object'}});c.complete()
            fork_tools=set(requests[-1]['tools'])
            assert fork_tools <= {'request_user_input','update_plan','rakazo__workspace_read'}, f'Fork received tools outside read-only scope: {sorted(fork_tools)}'
            c.rpc('review/start',{'threadId':fork,'delivery':'inline','target':{'type':'custom','instructions':'Read-only review of the explicit fixture. Do not edit files.'}});c.complete()
            for rejection,code in (('output_limit','INFERENCE_OUTPUT_LIMIT'),
                                   ('response_body_limit','INFERENCE_REPLY_BYTES'),
                                   ('context_limit','INFERENCE_CONTEXT_LIMIT'),
                                   ('credits','INFERENCE_CREDITS'),
                                   ('model_missing','INFERENCE_MODEL_NOT_FOUND'),
                                   ('timeout','INFERENCE_MODEL_WAIT_EXPIRED')):
                count=len(requests)
                c.rpc('turn/start',{'threadId':thread,'input':[{'type':'text','text':'Return the checked JSON receipt.'}]})
                c.complete(expect_gateway_code=code)
                assert len(requests)==count+1, f'Codex retried a rejected request: {code}'
        finally:c.close()
        assert not any('unsafe_tools' in r for r in requests)
        return {'status':'passed','native_cli':True,'version':version,'skill_sha256':skill_sha256,'source_first_skill_discovered':source_first,'resume_new_process':True,'fork':True,'fork_tool_inheritance':'rakazo__workspace_read' in fork_tools,'fork_execution_enabled':False,'compaction':True,'server_compaction_replay':server_compaction_fixture,'review':True,'watch':True,'scoped_tool_call':True,'output_limit_reported_no_retry':True,'gateway_errors_reported_no_retry':True,'provider_requests':len(requests),'live_provider':False,'solver_started':False,'license_read':False,'tool_catalogs':requests,'guarded_early_text_before_terminal':guarded_fixture and listened.is_set(),'guarded_rejection_no_tool_or_retry':guarded_fixture,'guarded_loopback_proxy':loopback_proxy,'guarded_injected_proxy_fixture':proxy_factory is not None}
    finally:server.shutdown();server.server_close();worker.join(timeout=5)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--codex',type=Path,required=True)
    p.add_argument('--source-first',action='store_true')
    p.add_argument('--server-compaction-fixture',action='store_true')
    p.add_argument('--guarded-fixture',action='store_true')
    p.add_argument('--loopback-proxy',action='store_true');args=p.parse_args()
    print(json.dumps(smoke(args.codex,source_first=args.source_first,server_compaction_fixture=args.server_compaction_fixture,
                           guarded_fixture=args.guarded_fixture,loopback_proxy=args.loopback_proxy),indent=2))
