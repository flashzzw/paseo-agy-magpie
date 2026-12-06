"""Expose Magpie thinking choices while retaining agy's ACP session behavior."""

import json
import logging
import os
import signal
import subprocess
import sys
import threading
from collections import Counter
from contextlib import suppress
from pathlib import Path

from .gemini import DEFAULT

LOG = logging.getLogger(__name__)
THINKING_ID = 'magpie_thinking_level'
LABELS = {DEFAULT: 'Auto', 'xhigh': 'Extra High'}
MAGPIE_SEARCH = 'magpie-web-search'
SESSION_OPEN_METHODS = {'session/new', 'session/load', 'session/resume'}


def load_search_mcp(path):
    """Use the native Magpie entry when an ACP client supplies its own MCP list."""
    try:
        config = json.loads(path.read_text(encoding='utf-8-sig'))
    except FileNotFoundError:
        return None
    servers = config.get('mcpServers', {}) if isinstance(config, dict) else None
    if not isinstance(servers, dict):
        raise ValueError('AGY mcp_config.json must contain a server map')
    server = servers.get(MAGPIE_SEARCH)
    if server is None:
        return None
    if not isinstance(server, dict):
        raise ValueError('magpie-web-search must be configured as a stdio MCP server')
    if server.get('disabled') or server.get('enabled') is False:
        return None
    command, args, env = server.get('command'), server.get('args', []), server.get('env', {})
    if (not isinstance(command, str) or not command.strip() or not isinstance(args, list)
            or not all(isinstance(arg, str) for arg in args) or not isinstance(env, dict)
            or not all(isinstance(v, str) for v in env.values())):
        raise ValueError('magpie-web-search must be configured as a stdio MCP server')
    return {'name': MAGPIE_SEARCH, 'command': command, 'args': args,
            'env': [{'name': name, 'value': value} for name, value in env.items()]}


class SessionOptions:
    def __init__(self, catalog):
        self.models = {model.id: model for model in catalog.models}
        names = Counter(model.name for model in catalog.models)
        self.model_names = {model.id: (f'{model.name} ({model.id.rpartition("/")[0] or model.id})'
                                      if names[model.name] > 1 else model.name) for model in catalog.models}
        self.model = catalog.default_model
        self.selected = DEFAULT if catalog.default_level == 'auto' else catalog.default_level
        self.turn_level = self.selected
        self.lock = threading.Lock()

    def choices(self):
        model = self.models.get(self.model)
        return (DEFAULT, *model.levels) if model else (DEFAULT,)

    def expose(self, native):
        controls = []
        for option in native:
            if option.get('category') == 'thought_level':
                continue
            if option.get('category') == 'model':
                value = option.get('currentValue')
                if isinstance(value, str):
                    self.model = value
                option = dict(option, options=self.label_models(option.get('options', [])))
            controls.append(option)
        choices = self.choices()
        if self.selected not in choices:
            self.selected = DEFAULT
        controls.append({
            'id': THINKING_ID, 'category': 'thought_level', 'type': 'select',
            'name': 'Thinking level', 'currentValue': self.selected,
            'options': [{'value': value, 'name': LABELS.get(value, value.title())} for value in choices],
        })
        return controls

    def label_models(self, options):
        labeled = []
        for item in options:
            if isinstance(item.get('options'), list):
                labeled.append(dict(item, options=self.label_models(item['options'])))
            else:
                name = self.model_names.get(item.get('value'))
                labeled.append(dict(item, name=name) if name else item)
        return labeled

    def level_for(self, model_id):
        with self.lock:
            model = self.models.get(model_id)
            if model is None:
                return None
            return self.turn_level if self.turn_level in model.levels else DEFAULT

    def begin_turn(self):
        with self.lock:
            self.turn_level = self.selected


class Relay:
    def __init__(self, child, options, source=None, target=None, *, search_mcp=None):
        self.child = child
        self.options = options
        self.source = input_lines() if source is None else source
        self.target = sys.stdout if target is None else target
        self.native = []
        self.search_mcp = search_mcp
        self.output_lock = threading.Lock()

    def emit(self, message):
        with self.output_lock:
            self.target.write(json.dumps(message, ensure_ascii=True) + '\n')
            self.target.flush()

    def decorate(self, message):
        result = message.get('result')
        params = message.get('params')
        update = params.get('update') if isinstance(params, dict) else None
        container = update if isinstance(update, dict) else result
        if not isinstance(container, dict):
            return
        with self.options.lock:
            controls = container.get('configOptions')
            if isinstance(controls, list):
                self.native = controls
                container['configOptions'] = self.options.expose(self.native)
            elif container.get('sessionUpdate') == 'current_mode_update':
                self.native = [dict(option, currentValue=container.get('currentModeId'))
                               if option.get('category') == 'mode' else option for option in self.native]

    def set_thinking(self, request, value):
        with self.options.lock:
            if value == 'auto':
                value = DEFAULT
            if value not in self.options.choices():
                result = {'error': {'code': -32602, 'message': 'Unsupported Magpie thinking level'}}
            else:
                self.options.selected = value
                result = {'result': {'configOptions': self.options.expose(self.native)}}
        self.emit({'jsonrpc': '2.0', 'id': request.get('id'), **result})

    def forward_input(self):
        try:
            for line in self.source:
                try:
                    request = json.loads(line)
                except (ValueError, RecursionError):
                    LOG.warning('ACP input contains invalid JSON')
                    request = None
                if isinstance(request, dict):
                    method = request.get('method')
                    params = request.get('params')
                    params = params if isinstance(params, dict) else {}
                    if method == 'session/set_config_option' and params.get('configId') == THINKING_ID:
                        self.set_thinking(request, params.get('value'))
                        continue
                    if method == 'session/prompt':
                        self.options.begin_turn()
                    if isinstance(method, str) and method in SESSION_OPEN_METHODS and self.search_mcp:
                        servers = params.get('mcpServers') or []
                        if isinstance(servers, list) and not any(
                            isinstance(server, dict) and server.get('name') == MAGPIE_SEARCH for server in servers
                        ):
                            request['params'] = dict(params, mcpServers=[*servers, self.search_mcp])
                            line = json.dumps(request) + '\n'
                self.child.stdin.write(line)
                self.child.stdin.flush()
        except BrokenPipeError:
            pass
        except (OSError, ValueError) as error:
            LOG.warning('Failed to forward ACP input (%s)', type(error).__name__)
        finally:
            try:
                self.child.stdin.close()
            except BrokenPipeError:
                pass
            except (OSError, ValueError) as error:
                LOG.warning('Failed to close ACP input (%s)', type(error).__name__)

    def run(self):
        threading.Thread(target=self.forward_input, daemon=True).start()
        for line in self.child.stdout:
            if not line.strip():
                continue
            try:
                message = json.loads(line)
            except (ValueError, RecursionError):
                LOG.warning('Ignoring non-JSON line from agy ACP stdout')
                continue
            if not isinstance(message, dict):
                LOG.warning('Ignoring non-object message from agy ACP stdout')
                continue
            self.decorate(message)
            self.emit(message)
        return self.child.wait(timeout=3)


def input_lines():
    # Use UTF-8 on Windows pipes. A raw read also avoids holding a Python stdio lock during shutdown.
    descriptor = sys.stdin.fileno()
    pending = b''
    while chunk := os.read(descriptor, 65536):
        lines = (pending + chunk).split(b'\n')
        pending = lines.pop()
        for line in lines:
            yield (line + b'\n').decode('utf-8')
    if pending:
        yield pending.decode('utf-8') + '\n'


def stop_child(child):
    if child.poll() is not None:
        return
    if os.name == 'nt':
        taskkill = Path(os.environ.get('SystemRoot', 'C:/Windows')) / 'System32' / 'taskkill.exe'
        with suppress(OSError, subprocess.TimeoutExpired):
            subprocess.run([str(taskkill), '/PID', str(child.pid), '/T', '/F'], timeout=5,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if child.poll() is None:
            child.kill()
    else:
        with suppress(ProcessLookupError):
            os.killpg(child.pid, signal.SIGTERM)
        try:
            child.wait(timeout=2)
            return
        except subprocess.TimeoutExpired:
            with suppress(ProcessLookupError):
                os.killpg(child.pid, signal.SIGKILL)
    child.wait(timeout=3)
