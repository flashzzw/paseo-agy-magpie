"""Local Gemini HTTP bridge for the Antigravity process."""

import hmac
import http.client
import json
import logging
import queue
import select
import socket
import threading
import time
from contextlib import suppress
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from .gemini import rewrite_gemini_request

LOG = logging.getLogger(__name__)
HOP_HEADERS = {
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade',
}
MAX_BODY = 64 * 1024 * 1024
MAX_EVENT = 8 * 1024 * 1024
HEARTBEAT = b': keepalive\n\n'
ERROR_NAMES = {
    400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED',
    404: 'NOT_FOUND', 408: 'DEADLINE_EXCEEDED', 429: 'RESOURCE_EXHAUSTED',
    500: 'INTERNAL', 502: 'UNAVAILABLE', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED',
    524: 'DEADLINE_EXCEEDED',
}


@dataclass(frozen=True)
class UpstreamError:
    status: int
    reason: str
    upstream: dict | None = None
    message: str | None = None

    def payload(self):
        payload = dict(self.upstream or {})
        error = dict(payload.get('error', {}))
        if 'code' in error and error['code'] != self.status:
            error.setdefault('upstreamCode', error['code'])
        error['code'] = self.status
        error.setdefault('status', ERROR_NAMES.get(self.status, 'UNKNOWN'))
        if not isinstance(error.get('message'), str):
            error['message'] = self.message or f'Magpie gateway: {self.reason} (HTTP {self.status})'
        payload['error'] = error
        return json.dumps(payload).encode('utf-8')


def http_status(value):
    return value if type(value) is int and 400 <= value <= 599 else 502


def gemini_error(payload, status=None):
    error = payload.get('error') if isinstance(payload, dict) else None
    if isinstance(error, dict):
        return UpstreamError(http_status(error.get('code') if status is None else status),
                             'upstream error', upstream=payload)
    return None


def read_event(response):
    """Read one complete upstream SSE event, preserving its original encoding."""
    event = bytearray()
    while True:
        line = response.readline(MAX_EVENT - len(event) + 1)
        if not line:
            if event:
                raise ValueError('Incomplete SSE event')
            return None
        event.extend(line)
        if len(event) > MAX_EVENT:
            raise ValueError('SSE event too large')
        if line in (b'\n', b'\r\n'):
            return bytes(event)


def sse_error(event):
    data = b'\n'.join(line[5:].lstrip(b' ') for line in event.splitlines() if line.startswith(b'data:'))
    candidate = data or event.lstrip()
    if candidate.startswith(b'{'):
        with suppress(ValueError, UnicodeError, RecursionError):
            return gemini_error(json.loads(candidate))
    return None


class Upstream:
    def __init__(self, server, method, path, headers, body, streaming):
        self.server = server
        self.method, self.path, self.headers, self.body = method, path, headers, body
        self.streaming = streaming
        self.started = time.monotonic()
        self.deadline = self.started + server.timeout
        self.stopped = threading.Event()
        self.events = queue.Queue(maxsize=16)
        self.transport = None
        self.status = None
        self.headers_ms = None

    def cancel(self):
        self.stopped.set()
        transport = self.transport
        if transport is not None:
            with suppress(OSError):
                transport.shutdown(socket.SHUT_RDWR)

    def emit(self, kind, value=None):
        while not self.stopped.is_set():
            try:
                self.events.put((kind, value), timeout=0.1)
                return
            except queue.Full:
                continue

    def request(self, body):
        gateway = self.server.gateway
        connect = http.client.HTTPSConnection if gateway.scheme == 'https' else http.client.HTTPConnection
        connection = connect(gateway.hostname, gateway.port, timeout=min(10, self.remaining()))
        try:
            connection.connect()
            self.transport = connection.sock
            if self.stopped.is_set():
                raise ConnectionAbortedError('Client disconnected')
            self.transport.settimeout(self.remaining())
            connection.request(self.method, gateway.path.rstrip('/') + self.path, body, self.headers)
            response = connection.getresponse()
            self.status = response.status
            self.headers_ms = round((time.monotonic() - self.started) * 1000)
            return connection, response
        except BaseException:
            connection.close()
            raise

    def remaining(self):
        seconds = self.deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError('Upstream deadline expired')
        return seconds

    def run(self):
        connection = response = None
        try:
            connection, response = self.request(self.body)
            if self.streaming:
                self.read_stream(response)
            else:
                self.emit('response', (response.status, response.getheaders(), self.read_body(response)))
        except TimeoutError:
            self.emit('error', UpstreamError(504, 'upstream timeout'))
        except (OSError, http.client.HTTPException):
            self.emit('error', UpstreamError(502, 'upstream transport failed'))
        except (ValueError, UnicodeError, RecursionError):
            self.emit('error', UpstreamError(502, 'invalid upstream response'))
        finally:
            if response is not None:
                response.close()
            if connection is not None:
                connection.close()

    def read_stream(self, response):
        if response.status != 200:
            body = self.read_body(response)
            error = None
            with suppress(ValueError, RecursionError):
                error = gemini_error(json.loads(body), response.status)
            self.emit('error', error or UpstreamError(http_status(response.status), 'upstream error',
                                                      message=body.decode('utf-8', errors='replace')))
            return
        if response.getheader('Content-Encoding', 'identity').lower() != 'identity':
            raise ValueError('Unexpected content encoding')
        mime = response.getheader('Content-Type', '').partition(';')[0].strip().lower()
        if mime == 'text/event-stream':
            while not self.stopped.is_set() and (event := read_event(response)) is not None:
                error = sse_error(event)
                if error:
                    self.emit('error', error)
                    return
                self.emit('event', event)
        elif mime in ('', 'application/json'):
            payload = json.loads(self.read_body(response))
            error = gemini_error(payload)
            if error:
                self.emit('error', error)
                return
            if not isinstance(payload, dict) or not ('candidates' in payload or 'promptFeedback' in payload):
                raise ValueError('Missing Gemini result')
            self.emit('event', b'data: ' + json.dumps(payload, ensure_ascii=False).encode('utf-8') + b'\n\n')
        else:
            raise ValueError('Unsupported upstream content type')
        self.emit('done')

    def read_body(self, response):
        try:
            body = response.read(MAX_BODY + 1)
        except http.client.IncompleteRead as error:
            if response.status < 400:
                raise
            body = error.partial
        if len(body) > MAX_BODY:
            raise ValueError('Upstream body too large')
        return body


class Gateway(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, gateway_url, upstream_token, local_token, level_for, *, heartbeat=10, timeout=300):
        self.gateway = urlsplit(gateway_url)
        self.upstream_token = upstream_token
        self.local_token = local_token
        self.level_for = level_for
        self.heartbeat = heartbeat
        self.timeout = timeout
        self.active = set()
        self.active_lock = threading.Lock()
        self.closing = False
        super().__init__(('127.0.0.1', 0), GatewayHandler)

    def start(self, request):
        with self.active_lock:
            if self.closing:
                return False
            self.active.add(request)
            threading.Thread(target=request.run, daemon=True).start()
            return True

    def release(self, request):
        request.cancel()
        with self.active_lock:
            self.active.discard(request)

    def server_close(self):
        with self.active_lock:
            self.closing = True
            for request in self.active:
                request.cancel()
        super().server_close()


class GatewayHandler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *_):
        return

    def do_GET(self):
        self.forward()

    def do_POST(self):
        self.forward()

    def forward(self):
        self.close_connection = True
        self.connection.settimeout(10)
        header = self.headers.get('Authorization', '')
        if not hmac.compare_digest(header.encode(), f'Bearer {self.server.local_token}'.encode()):
            self.reply_error(UpstreamError(401, 'invalid local credential'))
            return
        try:
            parsed = urlsplit(self.path)
        except ValueError:
            self.reply_error(UpstreamError(400, 'invalid local endpoint'))
            return
        if parsed.scheme or parsed.netloc or not any(
            parsed.path == root or parsed.path.startswith(root + '/') for root in ('/v1/models', '/v1beta/models')
        ):
            self.reply_error(UpstreamError(404, 'unknown local endpoint'))
            return
        body = None
        if self.command == 'POST':
            try:
                size = int(self.headers.get('Content-Length', ''))
                if not 0 < size <= MAX_BODY:
                    raise ValueError('Invalid body length')
                body = self.rfile.read(size)
                if len(body) != size or not isinstance(json.loads(body), dict):
                    raise ValueError('Invalid request body')
                body = rewrite_gemini_request(self.path, body, self.server.level_for)
            except (ValueError, OSError, TypeError, AttributeError, RecursionError):
                self.reply_error(UpstreamError(400, 'invalid Gemini request'))
                return
        dynamic = {s.strip().lower() for s in self.headers.get('Connection', '').split(',')}
        omit = HOP_HEADERS | dynamic | {'host', 'authorization', 'x-api-key', 'x-goog-api-key',
                                        'content-length', 'accept-encoding'}
        headers = {name: value for name, value in self.headers.items() if name.lower() not in omit}
        headers.update(Authorization=f'Bearer {self.server.upstream_token}', **{'Accept-Encoding': 'identity'})
        streaming = self.command == 'POST' and parsed.path.endswith(':streamGenerateContent')
        request = Upstream(self.server, self.command, self.path, headers, body, streaming)
        if not self.server.start(request):
            self.reply_error(UpstreamError(503, 'local gateway is closing'))
            return
        reason = 'client_canceled'
        try:
            if streaming:
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                self.send_header('Transfer-Encoding', 'chunked')
                self.send_header('Cache-Control', 'no-cache')
                self.send_header('Connection', 'close')
                self.end_headers()
                self.chunk(HEARTBEAT)
            reason = self.relay(request)
        except (OSError, ValueError):
            pass
        finally:
            self.server.release(request)
            LOG.info('stream=%s status=%s upstream_headers_ms=%s elapsed_ms=%d result=%s', streaming,
                     request.status, request.headers_ms, (time.monotonic() - request.started) * 1000, reason)

    def relay(self, request):
        heartbeat = time.monotonic() + self.server.heartbeat
        while not request.stopped.is_set() and not self.disconnected():
            try:
                remaining = request.remaining()
            except TimeoutError:
                self.deliver_error(request.streaming, UpstreamError(504, 'upstream timeout'))
                return 'upstream_timeout'
            delay = min(0.1, remaining)
            if request.streaming:
                if time.monotonic() >= heartbeat:
                    self.chunk(HEARTBEAT)
                    heartbeat = time.monotonic() + self.server.heartbeat
                delay = min(delay, max(0, heartbeat - time.monotonic()))
            try:
                kind, value = request.events.get(timeout=delay)
            except queue.Empty:
                continue
            if kind == 'event':
                self.chunk(value)
            elif kind == 'done':
                self.wfile.write(b'0\r\n\r\n')
                self.wfile.flush()
                return 'success'
            elif kind == 'response':
                self.reply(*value)
                return 'success' if value[0] < 400 else 'upstream_error'
            elif kind == 'error':
                self.deliver_error(request.streaming, value)
                return 'upstream_timeout' if value.reason == 'upstream timeout' else 'upstream_error'
        return 'client_canceled'

    def disconnected(self):
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable and not self.connection.recv(1, socket.MSG_PEEK))
        except (OSError, ValueError):
            return True

    def chunk(self, data):
        self.wfile.write(f'{len(data):x}\r\n'.encode() + data + b'\r\n')
        self.wfile.flush()

    def deliver_error(self, streaming, error):
        if streaming:
            # AGY 1.5.22 reads a bare JSON error line; leave the HTTP stream incomplete on failure.
            self.chunk(error.payload() + b'\n\n')
        else:
            self.reply_error(error)

    def reply_error(self, error):
        self.reply(error.status, [('Content-Type', 'application/json')], error.payload())

    def reply(self, status, headers, body):
        self.send_response(status)
        dynamic = {item.strip().lower() for key, value in headers if key.lower() == 'connection'
                   for item in value.split(',')}
        omit = HOP_HEADERS | dynamic | {'content-length', 'date', 'server'}
        for key, value in headers:
            if key.lower() not in omit:
                self.send_header(key, value)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.wfile.write(body)
