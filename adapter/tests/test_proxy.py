import http.client
import json
import select
import socket
import threading
import unittest
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agy_magpie.proxy import Gateway

MODEL = 'anygemini/gemini-4-neon'
STREAM = f'/v1beta/models/{MODEL}:streamGenerateContent?alt=sse'
GENERATE = f'/v1beta/models/{MODEL}:generateContent'
FIRST = b'data: {"candidates":[{"content":{"parts":[{"text":"first"}]}}]}\n\n'
LAST = b'data: {"candidates":[{"finishReason":"STOP"}]}\r\n\r\n'
AUTH = {'Authorization': 'Bearer local-token', 'Content-Type': 'application/json'}


@contextmanager
def running(server):
    with server:
        worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.03}, daemon=True)
        worker.start()
        try:
            yield server
        finally:
            server.shutdown()
            worker.join(timeout=2)


class UpstreamHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        return

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.handle_request(self, body)

    def respond(self, status, body, mime='application/json'):
        self.close_connection = True
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)
        self.wfile.flush()


@contextmanager
def bridge(handler, *, heartbeat=0.04, timeout=3):
    with running(ThreadingHTTPServer(('127.0.0.1', 0), UpstreamHandler)) as upstream:
        upstream.handle_request = handler
        with running(Gateway(f'http://127.0.0.1:{upstream.server_port}', 'magpie-token', 'local-token',
                             lambda model: 'xhigh' if model == MODEL else None,
                             heartbeat=heartbeat, timeout=timeout)) as gateway:
            client = http.client.HTTPConnection('127.0.0.1', gateway.server_port, timeout=3)
            try:
                yield client
            finally:
                client.close()


class ProxyTests(unittest.TestCase):
    def test_delayed_headers_get_heartbeats_and_preserve_sse_events(self):
        release = threading.Event()
        seen = []

        def upstream(handler, body):
            seen.append((handler.path, handler.headers['Authorization'], body))
            if release.wait(2):
                handler.respond(200, FIRST + LAST, 'text/event-stream')

        with bridge(upstream) as client:
            try:
                body = {'generationConfig': {'thinkingConfig': {'thinkingBudget': 4000}}}
                client.request('POST', STREAM, json.dumps(body), AUTH)
                with client.getresponse() as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.readline(), b': keepalive\n')
                    self.assertEqual(response.readline(), b'\n')
                    self.assertEqual(response.readline(), b': keepalive\n')
                    release.set()
                    output = response.read()
                self.assertIn(FIRST + LAST, output)
                self.assertEqual(seen, [(STREAM, 'Bearer magpie-token', {
                    'generationConfig': {'thinkingConfig': {'thinkingLevel': 'XHIGH'}},
                })])
            finally:
                release.set()

    def test_cancel_closes_upstream_waiting_for_headers(self):
        waiting = threading.Event()
        canceled = threading.Event()

        def upstream(handler, _body):
            waiting.set()
            readable, _, _ = select.select([handler.connection], [], [], 2)
            if readable and handler.connection.recv(1, socket.MSG_PEEK) == b'':
                canceled.set()

        with bridge(upstream) as client:
            client.request('POST', STREAM, '{}', AUTH)
            response = client.getresponse()
            self.assertEqual(response.readline(), b': keepalive\n')
            self.assertTrue(waiting.wait(1))
            response.close()
            client.close()
            self.assertTrue(canceled.wait(1.5))

    def test_compaction_keeps_heartbeats_and_the_summary_instruction(self):
        release = threading.Event()
        incoming = []

        def upstream(handler, body):
            incoming.append(body)
            if release.wait(2):
                handler.respond(200, b'{"candidates":[{"finishReason":"STOP"}]}')

        with bridge(upstream) as client:
            try:
                body = {
                    'systemInstruction': {'parts': [{'text': 'You are a context summarization agent.'}]},
                    'contents': [{'role': 'model', 'parts': [{'text': 'Previous tool output.'}]}],
                }
                client.request('POST', STREAM, json.dumps(body), AUTH)
                with client.getresponse() as response:
                    self.assertEqual([response.readline() for _ in range(3)], [b': keepalive\n', b'\n', b': keepalive\n'])
                    release.set()
                    self.assertIn(b'finishReason', response.read())
                self.assertEqual(incoming[0]['contents'][-1], {'role': 'user', 'parts': [
                    {'text': 'Write the summary of the conversation above that the system prompt asks for.'},
                ]})
            finally:
                release.set()

    def test_upstream_429_after_stream_headers_is_visible_to_agy(self):
        payload = {'error': {'code': 429, 'status': 'RESOURCE_EXHAUSTED', 'message': 'Quota exceeded',
                             'details': [{'retryDelay': '2s'}]}}
        with bridge(lambda handler, _body: handler.respond(429, json.dumps(payload).encode())) as client:
            client.request('POST', STREAM, '{}', AUTH)
            with client.getresponse() as response:
                self.assertEqual(response.status, 200)
                with self.assertRaises(http.client.IncompleteRead) as error:
                    response.read()
                error_line = error.exception.partial.splitlines()[-2]
                self.assertEqual(json.loads(error_line), payload)

    def test_upstream_524_keeps_its_code_and_text(self):
        with bridge(lambda handler, _body: handler.respond(524, b'gateway timed out', 'text/plain')) as client:
            client.request('POST', STREAM, '{}', AUTH)
            with client.getresponse() as response:
                with self.assertRaises(http.client.IncompleteRead) as failure:
                    response.read()
                error = json.loads(failure.exception.partial.splitlines()[-2])['error']
                self.assertEqual((error['code'], error['status'], error['message']),
                                 (524, 'DEADLINE_EXCEEDED', 'gateway timed out'))

    def test_embedded_upstream_error_preserves_details(self):
        payload = {'error': {'code': 524, 'status': 'DEADLINE_EXCEEDED', 'message': 'Edge timed out',
                             'details': [{'origin': 'fixture'}]}}
        encoded = json.dumps(payload).encode()
        for mime, body in [('application/json', encoded), ('text/event-stream', b'data: ' + encoded + b'\n\n')]:
            with self.subTest(mime=mime), bridge(lambda handler, _: handler.respond(200, body, mime)) as client:
                client.request('POST', STREAM, '{}', AUTH)
                with client.getresponse() as response:
                    with self.assertRaises(http.client.IncompleteRead) as failure:
                        response.read()
                    self.assertEqual(json.loads(failure.exception.partial.splitlines()[-2]), payload)

    def test_upstream_json_success_becomes_a_single_sse_event(self):
        payload = {'candidates': [{'finishReason': 'STOP'}], 'usageMetadata': {'totalTokenCount': 2}}
        with bridge(lambda handler, _body: handler.respond(200, json.dumps(payload).encode())) as client:
            client.request('POST', STREAM, '{}', AUTH)
            with client.getresponse() as response:
                events = [json.loads(line[6:]) for line in response.read().splitlines() if line.startswith(b'data: ')]
                self.assertEqual(events, [payload])

    def test_total_timeout_is_reported_and_aborts_upstream(self):
        canceled = threading.Event()

        def upstream(handler, _body):
            readable, _, _ = select.select([handler.connection], [], [], 2)
            if readable and handler.connection.recv(1, socket.MSG_PEEK) == b'':
                canceled.set()

        with bridge(upstream, timeout=0.2) as client:
            client.request('POST', STREAM, '{}', AUTH)
            with client.getresponse() as response:
                with self.assertRaises(http.client.IncompleteRead) as error:
                    response.read()
                error_line = error.exception.partial.splitlines()[-2]
                self.assertEqual(json.loads(error_line)['error']['status'], 'DEADLINE_EXCEEDED')
            self.assertTrue(canceled.wait(1))

    def test_non_streaming_and_local_request_validation(self):
        paths = []

        def upstream(handler, _body):
            paths.append(handler.path)
            handler.respond(200, b'{"totalTokens":12}')

        with bridge(upstream) as client:
            client.request('POST', STREAM, '{}', {'Authorization': 'Bearer wrong'})
            with client.getresponse() as response:
                self.assertEqual(response.status, 401)
                response.read()
            client.request('POST', STREAM, '{', AUTH)
            with client.getresponse() as response:
                self.assertEqual(response.status, 400)
                response.read()
            count = f'/v1beta/models/{MODEL}:countTokens'
            client.request('POST', count, '{}', AUTH)
            with client.getresponse() as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(response.getheader('Content-Type'), 'application/json')
                self.assertEqual(json.loads(response.read()), {'totalTokens': 12})
            self.assertEqual(paths, [count])

    def test_generate_content_keeps_agy_thinking_config(self):
        seen = []
        request = {
            'generationConfig': {
                'thinkingConfig': {'includeThoughts': True, 'thinkingBudget': 2048},
            },
            'contents': [{'role': 'user', 'parts': [{'text': 'hello'}]}],
        }
        payload = {'candidates': [{'content': {'parts': [{'text': 'world'}]}}]}

        def upstream(handler, body):
            seen.append(body)
            handler.respond(200, json.dumps(payload).encode())

        with bridge(upstream) as client:
            client.request('POST', GENERATE, json.dumps(request), AUTH)
            with client.getresponse() as response:
                self.assertEqual(response.status, 200)
                self.assertEqual(json.loads(response.read()), payload)

        self.assertEqual(seen, [request])

    def test_model_turn_400_is_forwarded_without_resubmitting(self):
        seen = []
        error = {
            'error': {
                'code': 400,
                'message': 'requests ending with a model turn are not supported',
            },
        }
        request = {
            'contents': [{
                'role': 'model',
                'parts': [{'functionResponse': {'name': 'lookup', 'response': {'ok': True}}}],
            }],
        }

        def upstream(handler, body):
            seen.append(body)
            handler.respond(400, json.dumps(error).encode())

        with bridge(upstream) as client:
            client.request('POST', GENERATE, json.dumps(request), AUTH)
            with client.getresponse() as response:
                self.assertEqual(response.status, 400)
                self.assertEqual(response.read(), json.dumps(error).encode())

        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0]['contents'][-1]['role'], 'user')
        self.assertIn('functionResponse', seen[0]['contents'][-1]['parts'][0])
