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
          proxy_factory=None, gateway_port=0, wire_error_checks=False, roster_action_fixture=False,
          required_version=None):
    if guarded_fixture and server_compaction_fixture:
        raise ValueError('the initial guarded fixture does not qualify compaction')
    if (loopback_proxy or proxy_factory or wire_error_checks) and not guarded_fixture:
        raise ValueError('proxy and wire-error fixtures require guarded streaming')
    if loopback_proxy and proxy_factory:
        raise ValueError('select exactly one fixture proxy')
    if gateway_port and proxy_factory is None:
        raise ValueError('a fixed gateway port requires an explicit proxy fixture')
    if roster_action_fixture and (source_first or server_compaction_fixture or wire_error_checks):
        raise ValueError('roster action has its own bounded tool fixture')
    requests=[]
    rejection=None
    skill_sha256=None
    compaction={'id':'cmp_fixture','type':'compaction','encrypted_content':'opaque-compaction-fixture'}
    listened=threading.Event()
    early_text='Offline guarded text before terminal'
    private_item={'id':'rs_offline','type':'reasoning','summary':[],
                  'encrypted_content':'offline-private-provider-fixture'}
    roster_tool = 'rakazo__roster_action'
    roster_request = 'Rerun January and send the draft call list, please.'
    roster_calls = [
        ({'operation': 'list_reruns'}, {'months': ['2027-01'], 'solveStarted': False}),
        ({'operation': 'request_rerun', 'case': '2027-01',
          'duration': {'mode': 'usual'}, 'outputs': ['call_list_draft']},
         {'status': 'watching', 'seconds': 3600, 'solveStarted': True}),
    ]
    roster_tool_schema = {
        'type': 'object', 'required': ['operation'], 'additionalProperties': False,
        'properties': {'operation': {'enum': ['list_reruns', 'request_rerun']},
                       'case': {'type': 'string'}, 'duration': {'type': 'object'},
                       'outputs': {'type': 'array', 'items': {'type': 'string'}}},
    }
    lane = 'execute' if roster_action_fixture else 'plan'
    if roster_action_fixture:
        catalog = {'tools': [{'type': 'function', 'name': roster_tool,
                              'parameters': roster_tool_schema}]}
        for readonly_lane in ('plan', 'helper'):
            _, offered = gateway.native_tools(catalog, {'nativeLane': readonly_lane})
            if roster_tool in offered:
                raise ValueError('read-only lane exposed a roster action')
    gateway_handler=gateway.handler({}, '', None)
    rejected_tool_replies = ('guarded_invalid', 'wire_error_late', 'wire_utf16', 'wire_surrogate',
                             'wire_conflicting_terminal', 'wire_truncated_tail', 'wire_truncated_chunk')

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
                    kind = part['type']
                    key = 'refusal' if kind == 'refusal' else 'text'
                    yield 'response.content_part.added', {**position,'part':{**part,key:''}}
                    yield f'response.{kind}.delta', {**position,'delta':part[key]}
                    yield f'response.{kind}.done', {**position,key:part[key]}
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
            cap = 3 if roster_action_fixture else 14 if guarded_fixture else 13
            if not 0<size<2*1024**2 or len(requests)>=cap:self.send_error(400);return
            scope={'model':'offline-native','nativeLane':lane}
            raw={}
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
                if isinstance(raw, dict) and isinstance(raw.get('tools'), list):
                    requests.append({'rejected_tool_catalog': [
                        [tool.get('type'), tool.get('name'), [child.get('name')
                         for child in (tool.get('tools') or []) if isinstance(child, dict)]]
                        for tool in raw.get('tools', []) if isinstance(tool, dict)
                    ]})
                self.send_error(400,str(error));return
            names=[]
            for tool in body.get('tools',[]):
                if tool.get('type')=='namespace':names.extend(t.get('name','') for t in tool.get('tools',[]))
                else:names.append(tool.get('name',''))
            if any(n in {'exec_command','shell','apply_patch','write_stdin','spawn_agent','run_agent','view_image','create_goal','update_goal'} for n in names):
                self.send_error(400);requests.append({'unsafe_tools':names});return
            requests.append({'path':self.path,'tools':names})
            if roster_action_fixture:
                index = len(requests) - 1
                if roster_tool not in names or (roster_request not in json.dumps(body['input'])):
                    self.send_error(400, 'Roster action or current request was not passed');return
                if index and not any(
                    item.get('type') == 'function_call_output'
                    and item.get('call_id') == f'roster_step_{index - 1}'
                    and json.dumps(roster_calls[index - 1][1], sort_keys=True)
                        == json.dumps(json.loads(item.get('output', 'null')), sort_keys=True)
                    for item in body.get('input', []) if isinstance(item, dict)
                ):
                    self.send_error(400, 'A roster tool receipt did not round-trip');return
            elif len(requests)==2 and not any(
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
            if rejection == 'wire_error_early':
                from gateway.responses import sse_event
                self.send_response(200);self.send_header('content-type','text/event-stream');self.end_headers()
                self.wfile.write(sse_event('error', 0, code='deadline_exceeded', message='private upstream fixture'))
                return
            if rejection and rejection not in (*rejected_tool_replies, 'wire_refusal'):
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
            if rejection == 'wire_refusal':
                item['content'] = [{'type': 'refusal', 'refusal': 'private refusal fixture'}]
            if roster_action_fixture and len(requests) <= len(roster_calls):
                index = len(requests) - 1
                item = {'id': f'call_roster_{index}', 'type': 'function_call', 'name': roster_tool,
                        'call_id': f'roster_step_{index}', 'arguments': json.dumps(roster_calls[index][0]),
                        'status': 'completed'}
            elif not roster_action_fixture and len(requests)==1:
                item={'id':'call_read','type':'function_call','name':'rakazo__workspace_read','call_id':'read_fixture','arguments':json.dumps({'path':'workspace/a.md'}),'status':'completed'}
            output=[compaction,item] if server_compaction_fixture and len(requests)==1 else [item]
            if guarded_fixture and len(requests)==1:
                output[:0]=[{'id':'msg_before_tool','type':'message','role':'assistant','phase':'commentary',
                            'status':'completed','content':[{'type':'output_text','text':early_text,'annotations':[]}]},
                            private_item]
            if rejection in rejected_tool_replies:
                output.append({'id':'call_never','type':'function_call','name':'rakazo__workspace_read',
                     'call_id':'never_dispatch_fixture','arguments':'{"path":"workspace/a.md"}','status':'completed'})
                if rejection == 'wire_surrogate':
                    output[-1]['arguments'] = r'{"path":"workspace/\ud800.md"}'
            response={'id':'resp_'+str(len(requests)),'object':'response','created_at':1,'status':'completed','model':'offline-native','output':output,'usage':{'input_tokens':10,'output_tokens':3,'total_tokens':13,'input_tokens_details':{'cached_tokens':0},'output_tokens_details':{'reasoning_tokens':0}}}
            if guarded_fixture:
                from gateway.responses import sse_event
                chunked = rejection == 'wire_truncated_chunk' or (wire_error_checks and len(requests) == 1)
                if chunked: self.protocol_version = 'HTTP/1.1'
                self.send_response(200);self.send_header('content-type','text/event-stream')
                if chunked: self.send_header('Transfer-Encoding', 'chunked')
                self.end_headers()
                for seq,(kind,fields) in enumerate(guarded_events(response)):
                    if rejection == 'wire_error_late' and kind == 'response.completed':
                        self.wfile.write(sse_event('error', seq, code='server_error', message='private upstream fixture'))
                        break
                    if rejection=='guarded_invalid' and kind=='response.completed':
                        fields={'response':{**response,'output':[*output[:-1],{**output[-1],'arguments':'{}'}]}}
                    if rejection == 'wire_conflicting_terminal' and kind == 'response.completed':
                        fields = {'response': {**response, 'incomplete_details': {'reason': 'max_output_tokens'}}}
                    frame = sse_event(kind,seq,**fields)
                    if rejection == 'wire_utf16' and kind == 'response.completed':
                        header, separator, payload = frame.partition(b'data: ')
                        frame = header + separator + payload.rstrip(b'\n').decode('utf-8').encode('utf-16le') + b'\n\n'
                    if chunked: frame = f'{len(frame):x}\r\n'.encode() + frame + b'\r\n'
                    self.wfile.write(frame);self.wfile.flush()
                    if fields.get('delta')==early_text and not listened.wait(timeout=10):
                        raise TimeoutError('Codex did not emit the early text before the fixture terminal')
                if rejection == 'wire_truncated_tail':
                    self.wfile.write(b'event: response.failed\r\n')
                if chunked:
                    self.wfile.write(b'0\r\n' if rejection == 'wire_truncated_chunk' else b'0\r\n\r\n')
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
            config.update({'tools.view_image':False,'features.view_image':False,'features.goals':False,
                           'features.unbounded_connection_retries':False})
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
        def rpc(self,method,params,*,expect_error=False):
            self.seq+=1;expected=self.seq;self.send({'id':expected,'method':method,'params':params})
            while True:
                value=self.event()
                if value.get('id')==expected and 'method' not in value:
                    if expect_error:
                        error=value.get('error')
                        assert 'result' not in value and isinstance(error,dict) and type(error.get('code')) is int
                        return error
                    if 'error' in value:raise ValueError('Native method rejected: '+method+' '+str(value['error'].get('code')))
                    return value['result']
        def complete(self, *, expect_gateway_code=None):
            called=False
            confirmed=False
            while True:
                e=self.event()
                if e.get('method')=='item/tool/call':
                    assert not expect_gateway_code, 'Rejected model reply dispatched a tool'
                    assert not called and e['params']['tool']=='rakazo__workspace_read';called=True
                    call=e['params']
                    result={'success':True,'contentItems':[{'type':'inputText','text':'Fixture read-only content'}]}
                    self.send({'id':e['id'],'result':result})
                    continue
                params=e.get('params') or {}
                item=params.get('item') or {}
                if called and e.get('method')=='item/completed' and item.get('type')=='dynamicToolCall':
                    assert not confirmed and item.get('id')==call['callId'] and item.get('tool')==call['tool']
                    assert (params.get('threadId'),params.get('turnId'))==(call['threadId'],call['turnId'])
                    assert item.get('status')=='completed' and item.get('error') is None
                    assert all(item.get(key)==value for key,value in result.items())
                    confirmed=True
                if e.get('method')=='turn/completed':
                    if expect_gateway_code:
                        turn=e['params']['turn']; error=turn.get('error') or {}
                        assert turn['status']=='failed', turn['status']
                        assert any(expect_gateway_code in (error.get(key) or '')
                                   for key in ('message','additionalDetails')), error
                        return turn['id'],called
                    assert e['params']['turn']['status']=='completed',{'native_error':e['params']['turn'].get('error'),'catalogs':requests}
                    assert not called or confirmed, 'Codex did not echo the completed tool result'
                    return e['params']['turn']['id'],called
                if e.get('id') is not None:raise ValueError('Unexpected native server request: '+str(e.get('method'))+' '+str(e.get('error')))
        def complete_roster(self):
            calls, confirmed = {}, set()
            while True:
                event = self.event()
                method, params = event.get('method'), event.get('params') or {}
                item = params.get('item') or {}
                if method == 'item/tool/call':
                    index = len(calls)
                    assert index < len(roster_calls), 'Roster action was dispatched twice'
                    args, receipt = roster_calls[index]
                    call_id = f'roster_step_{index}'
                    assert params['tool'] == roster_tool and params['callId'] == call_id
                    assert params['arguments'] == args
                    result = {'success': True, 'contentItems': [{'type': 'inputText', 'text': json.dumps(receipt)}]}
                    calls[call_id] = result
                    self.send({'id': event['id'], 'result': result})
                elif method == 'item/completed' and item.get('type') == 'dynamicToolCall':
                    call_id = item['id']
                    assert call_id in calls and call_id not in confirmed
                    assert item['tool'] == roster_tool and item['status'] == 'completed'
                    assert all(item.get(key) == value for key, value in calls[call_id].items())
                    confirmed.add(call_id)
                elif method == 'turn/completed':
                    assert params['turn']['status'] == 'completed', params['turn'].get('error')
                    assert confirmed == set(calls) and len(calls) == len(roster_calls)
                    return
                elif event.get('id') is not None:
                    raise ValueError('Unexpected roster request: ' + str(method))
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
                   'model':client_model,'nativeLane':lane,'exp':int(time.time())+180}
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
        if required_version and version != 'codex-cli ' + required_version:
            raise ValueError('Codex does not match the packaged test pin')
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
            if roster_action_fixture:
                thread = c.rpc('thread/start', {
                    'model': client_model, 'cwd': str(workspace), 'approvalPolicy': 'never',
                    'sandbox': 'workspace-write', 'ephemeral': True,
                    'dynamicTools': [{'type': 'function', 'name': roster_tool,
                                      'description': 'Propose an exact managed roster action.',
                                      'inputSchema': roster_tool_schema}],
                })['thread']['id']
                c.rpc('turn/start', {'threadId': thread, 'input': [{'type': 'text', 'text': roster_request}]})
                c.complete_roster()
                assert len(requests) == 3, 'Unexpected model request or retry'
                return {'schema': 'rost/codex-roster-action-loopback/v1', 'status': 'passed', **gateway_sources(),
                        'fixtureSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                        'version': version, 'provider_requests': len(requests),
                        'roster_tool_calls': len(roster_calls), 'guarded_transport': guarded_fixture,
                        'guarded_loopback_proxy': loopback_proxy, 'synthetic_tool_receipts': True,
                        'read_only_roster_action_suppressed': True,
                        'live_provider': False, 'solver_started': False}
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
            count=len(requests)
            error=c.rpc('turn/steer',{'threadId':thread,'expectedTurnId':turn,
                        'input':[{'type':'text','text':'Add input to the already completed turn.'}]},expect_error=True)
            assert 'no active turn' in error.get('message','').lower(), error
            assert len(requests)==count, 'Rejected steering dispatched a model request'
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
                rejections = [('timeout','INFERENCE_MODEL_WAIT_EXPIRED'),
                              ('guarded_invalid','stream closed before response.completed')]
                if wire_error_checks:
                    rejections.extend([('wire_error_early','INFERENCE_MODEL_WAIT_EXPIRED'),
                                       ('wire_error_late','INFERENCE_UNAVAILABLE'),
                                       ('wire_utf16','stream closed before response.completed'),
                                       ('wire_surrogate','stream closed before response.completed'),
                                       ('wire_conflicting_terminal','stream closed before response.completed'),
                                       ('wire_truncated_tail','stream closed before response.completed'),
                                       ('wire_truncated_chunk','stream closed before response.completed'),
                                       ('wire_refusal','INFERENCE_RESPONSE_FILTERED')])
                for rejection,code in rejections:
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
                        'late_steering_rejection_without_model_request':True,
                        'guarded_unicode_faults_rejected':wire_error_checks,
                        'guarded_conflicting_terminal_rejected':wire_error_checks,
                        'guarded_truncated_tail_rejected':wire_error_checks,
                        'guarded_truncated_chunk_rejected':wire_error_checks,
                        'guarded_refusal_reported':wire_error_checks,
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
        return {'status':'passed','native_cli':True,'version':version,'skill_sha256':skill_sha256,'source_first_skill_discovered':source_first,'resume_new_process':True,'fork':True,'fork_tool_inheritance':'rakazo__workspace_read' in fork_tools,'fork_execution_enabled':False,'compaction':True,'server_compaction_replay':server_compaction_fixture,'review':True,'watch':True,'scoped_tool_call':True,'output_limit_reported_no_retry':True,'gateway_errors_reported_no_retry':True,'late_steering_rejection_without_model_request':True,'provider_requests':len(requests),'live_provider':False,'solver_started':False,'license_read':False,'tool_catalogs':requests,'guarded_early_text_before_terminal':guarded_fixture and listened.is_set(),'guarded_rejection_no_tool_or_retry':guarded_fixture,'guarded_loopback_proxy':loopback_proxy,'guarded_injected_proxy_fixture':proxy_factory is not None}
    finally:server.shutdown();server.server_close();worker.join(timeout=5)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('--codex',type=Path,required=True)
    p.add_argument('--source-first',action='store_true')
    p.add_argument('--server-compaction-fixture',action='store_true')
    p.add_argument('--guarded-fixture',action='store_true')
    p.add_argument('--wire-error-checks',action='store_true')
    p.add_argument('--roster-action-fixture', action='store_true')
    p.add_argument('--required-version')
    p.add_argument('--loopback-proxy',action='store_true');args=p.parse_args()
    print(json.dumps(smoke(args.codex,source_first=args.source_first,server_compaction_fixture=args.server_compaction_fixture,
                           guarded_fixture=args.guarded_fixture,loopback_proxy=args.loopback_proxy,
                           wire_error_checks=args.wire_error_checks,
                           roster_action_fixture=args.roster_action_fixture,
                           required_version=args.required_version),indent=2))
