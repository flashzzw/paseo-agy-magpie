"""Run the installed agy against an isolated, deliberately slow fake Magpie."""

import argparse
import json
import os
import queue
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import suppress
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL = 'anygemini/gemini-4-neon'
EXPECTED = 'AGY_MAGPIE_OK'
LAUNCHER = Path(__file__).resolve().parents[1] / 'launch.py'
sys.path.insert(0, str(LAUNCHER.parent))

from agy_magpie.acp import stop_child
from search_policy import BUILTIN_SEARCH, REASON, hook_command, install_hook


class SearchCase:
    def __init__(self, profile, marker):
        self.marker = marker
        self.auxiliary = 0
        self.declarations = []
        self.responses = []
        self.native_sent = False
        self.mcp_sent = False
        self.denied = False
        config = profile / 'config'
        install_hook(config / 'hooks.json', hook_command())
        (config / 'mcp_config.json').write_text(json.dumps({'mcpServers': {'magpie-web-search': {
            'command': sys.executable,
            'args': [str(Path(__file__).with_name('search_mcp_fixture.py').resolve()), str(marker)],
        }}}), encoding='utf-8')

    def answer(self, path, request):
        if ':generateContent' in path:
            self.auxiliary += 1
        tools = {declaration['name']: declaration for tool in request.get('tools', [])
                 for declaration in tool.get('functionDeclarations', [])}
        if not tools:
            return {'text': EXPECTED}
        self.declarations.append(sorted(tools))
        responses = [p['functionResponse'] for turn in request.get('contents', []) for p in turn.get('parts', [])
                     if 'functionResponse' in p]
        self.responses = responses
        self.denied |= any(REASON in json.dumps(response) for response in responses)
        if not self.native_sent and BUILTIN_SEARCH in tools:
            self.native_sent = True
            parameters = tools[BUILTIN_SEARCH].get('parameters', {}).get('properties', {})
            query_key = next((key for key in parameters if key.lower() == 'query'), 'query')
            return {'functionCall': {'name': BUILTIN_SEARCH, 'args': {query_key: 'local fixture only'}}}
        search = 'mcp_magpie-web-search_web_search'
        if not self.mcp_sent and search in tools:
            self.mcp_sent = True
            return {'functionCall': {'name': search, 'args': {
                'query': 'local fixture only', 'toolSummary': 'Run the fixture search',
            }}}
        if not self.mcp_sent and 'call_mcp_tool' in tools:
            self.mcp_sent = True
            return {'functionCall': {'name': 'call_mcp_tool', 'args': {
                'ServerName': 'magpie-web-search', 'ToolName': 'web_search',
                'Arguments': {'query': 'local fixture only'},
            }}}
        return {'text': EXPECTED}

    def verify(self):
        assert self.native_sent, 'Built-in search not offered by fixture: ' + repr(self.declarations)
        assert self.denied, 'Native search did not report the PreToolUse denial'
        assert self.auxiliary == 0, 'Native search reached secondary generateContent'
        assert self.mcp_sent and self.marker.is_file(), ('AGY did not call the Magpie MCP search', self.responses)


class FakeMagpie(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self, body, mime='application/json'):
        self.send_response(200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == '/v1/models':
            body = {'data': [{'id': MODEL, 'display_name': 'Neon fixture', 'reasoning_levels': ['high', 'xhigh']}]}
        else:
            body = {'models': [{'name': f'models/{MODEL}', 'displayName': 'Neon fixture',
                                'supportedGenerationMethods': ['generateContent', 'streamGenerateContent']}]}
        self.respond(json.dumps(body).encode())

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if ':countTokens' in self.path:
            self.respond(b'{"totalTokens":10}')
            return
        self.server.generations.append({
            'path': self.path,
            'thinking': request.get('generationConfig', {}).get('thinkingConfig'),
            'tools': len(request.get('tools', [])),
            'roles': [turn.get('role') for turn in request.get('contents', [])],
            'at': round(time.monotonic() - self.server.started, 2),
        })
        if self.server.stop.wait(self.server.delay):
            return
        search = self.server.search
        part = search.answer(self.path, request) if search else {'text': EXPECTED}
        payload = {'candidates': [{'index': 0, 'content': {'role': 'model', 'parts': [part]},
                                   'finishReason': 'STOP'}],
                   'usageMetadata': {'promptTokenCount': 1, 'candidatesTokenCount': 1, 'totalTokenCount': 2}}
        with suppress(OSError):
            data = json.dumps(payload).encode()
            if self.server.upstream_stream:
                self.respond(b'data: ' + data + b'\n\n', 'text/event-stream')
            else:
                self.respond(data)


class AcpClient:
    def __init__(self, child):
        self.child = child
        self.inbox = queue.Queue()
        self.next_id = 0
        self.events = []
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        try:
            for line in self.child.stdout:
                self.inbox.put(json.loads(line))
        finally:
            self.inbox.put(None)

    def rpc(self, method, params, timeout=25):
        self.next_id += 1
        self.child.stdin.write(json.dumps({'jsonrpc': '2.0', 'id': self.next_id,
                                           'method': method, 'params': params}) + '\n')
        self.child.stdin.flush()
        deadline = time.monotonic() + timeout
        while True:
            msg = self.inbox.get(timeout=max(0.05, deadline - time.monotonic()))
            if msg is None:
                raise RuntimeError(f'ACP exited during {method}')
            if msg.get('method') == 'session/request_permission':
                allow = next(option for option in msg['params']['options'] if option['kind'] == 'allow_once')
                response = {'jsonrpc': '2.0', 'id': msg['id'], 'result': {'outcome': {
                    'outcome': 'selected', 'optionId': allow['optionId'],
                }}}
                self.child.stdin.write(json.dumps(response) + '\n')
                self.child.stdin.flush()
                continue
            if msg.get('id') == self.next_id:
                if 'error' in msg:
                    raise RuntimeError(f'ACP error at {method}: {msg["error"].get("message")}')
                return msg['result']
            self.events.append(msg)


def run(agy_binary, delay, upstream_stream, test_search):
    with tempfile.TemporaryDirectory(prefix='agy-magpie-smoke-') as directory, \
            ThreadingHTTPServer(('127.0.0.1', 0), FakeMagpie) as server:
        root = Path(directory)
        server.stop = threading.Event()
        server.delay = delay
        server.upstream_stream = upstream_stream
        server.started = time.monotonic()
        server.generations = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        key = root / 'fixture.key'
        key.write_text('local-fixture-token', encoding='utf-8')
        settings = root / 'magpie-settings.json'
        settings.write_text(json.dumps({'model': f'magpie/{MODEL}', 'customModelsConfig': {
            'customModels': {f'magpie/{MODEL}': {'modelName': MODEL}},
        }}), encoding='utf-8')
        config = root / 'adapter.json'
        profile = root / 'gemini'
        (profile / 'probe').mkdir(parents=True)
        (profile / 'probe' / 'settings.json').write_text('{}\n', encoding='utf-8')
        server.search = SearchCase(profile, root / 'mcp.called') if test_search else None
        config.write_text(json.dumps({'gatewayUrl': f'http://127.0.0.1:{server.server_port}', 'keyFile': str(key),
                                      'settingsFile': str(settings), 'agyBinary': str(agy_binary),
                                      'profileDir': str(profile), 'appDataDir': 'probe',
                                      'heartbeatSeconds': 2, 'upstreamTimeoutSeconds': delay + 30}), encoding='utf-8')
        work = root / 'work'
        work.mkdir()
        env = {name: value for name, value in os.environ.items() if not any(
            word in name.upper() for word in ('TOKEN', 'API_KEY', 'SECRET', 'PROXY', 'AGY_', 'GEMINI_', 'GOOGLE_')
        )}
        env.update(HOME=str(root), USERPROFILE=str(root), PYTHONDONTWRITEBYTECODE='1')
        output_path = root / 'adapter.log'
        try:
            with output_path.open('w', encoding='utf-8') as log:
                flags = [] if test_search else ['--include-default-customizations=false']
                child = subprocess.Popen([sys.executable, '-B', str(LAUNCHER), '--config', str(config), 'acp',
                                          *flags, '--log-file', str(root / 'agy.log')],
                                         cwd=work, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=log, text=True, encoding='utf-8', start_new_session=os.name != 'nt')
                try:
                    acp = AcpClient(child)
                    acp.rpc('initialize', {'protocolVersion': 1, 'clientCapabilities': {},
                                           'clientInfo': {'name': 'local-fixture', 'version': '1'}})
                    client_mcp = [{'name': 'paseo-fixture', 'command': sys.executable, 'env': [], 'args': [
                        str(Path(__file__).with_name('search_mcp_fixture.py').resolve()), str(root / 'paseo.called'),
                    ]}] if test_search else []
                    session = acp.rpc('session/new', {'cwd': str(work), 'mcpServers': client_mcp})
                    session_id = session['sessionId']
                    thinking = next(option for option in session['configOptions'] if option['category'] == 'thought_level')
                    assert any(choice['value'] == 'xhigh' for choice in thinking['options'])
                    acp.rpc('session/set_config_option', {'sessionId': session_id, 'configId': thinking['id'],
                                                          'value': 'xhigh'})
                    start = time.monotonic()
                    result = acp.rpc('session/prompt', {'sessionId': session_id, 'prompt': [
                        {'type': 'text', 'text': 'Reply with only OK. Do not call tools.'},
                    ]}, timeout=delay + 35)
                    elapsed = time.monotonic() - start
                    updates = [event.get('params', {}).get('update', {}) for event in acp.events]
                    text = ''.join(update['content'].get('text', '') for update in updates
                                   if update.get('sessionUpdate') == 'agent_message_chunk')
                    assert result['stopReason'] == 'end_turn', result
                    assert EXPECTED in text, 'Missing model output in ACP timeline'
                    if test_search:
                        server.search.verify()
                        print('ACP blocked native search_web and executed Magpie MCP web_search')
                        return
                    # AGY also sends a tool-free request alongside the tool-enabled answer.
                    answer_requests = [request for request in server.generations if request['tools']]
                    assert len(answer_requests) == 1, server.generations
                    path, thinking_config = answer_requests[0]['path'], answer_requests[0]['thinking']
                    assert ':streamGenerateContent' in path and MODEL in path
                    assert thinking_config.get('thinkingLevel') == 'XHIGH', thinking_config
                    print(f'ACP completed after {elapsed:.2f}s with one primary Magpie request at XHIGH')
                finally:
                    child.stdin.close()
                    try:
                        child.wait(timeout=6)
                    except subprocess.TimeoutExpired:
                        stop_child(child)
        except Exception:
            if output_path.is_file():
                for line in output_path.read_text(encoding='utf-8', errors='replace').splitlines():
                    if line.startswith('[agy-magpie] '):
                        print(line, file=sys.stderr)
            raise
        finally:
            server.stop.set()
            server.shutdown()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--agy', type=Path, required=True)
    parser.add_argument('--delay', type=float, default=70)
    parser.add_argument('--upstream-stream', action='store_true', help='return SSE after the delay instead of JSON')
    parser.add_argument('--test-search', action='store_true', help='exercise native denial and a local MCP search')
    args = parser.parse_args()
    run(args.agy.resolve(), args.delay, args.upstream_stream, args.test_search)
