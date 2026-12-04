"""Paseo command override for agy ACP, plus a model-catalog probe for the watcher."""

import argparse
import json
import logging
import math
import os
import secrets
import signal
import subprocess
import sys
import threading
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from agy_magpie.acp import Relay, SessionOptions, load_search_mcp, stop_child
from agy_magpie.catalog import load_catalog
from agy_magpie.proxy import Gateway

LOG = logging.getLogger('agy-magpie')


@dataclass(frozen=True)
class Config:
    gateway_url: str
    key_file: Path
    settings_file: Path
    agy_binary: str
    profile_dir: Path | None
    app_data_dir: str
    timeout: float
    heartbeat: float

    @classmethod
    def load(cls, file):
        try:
            options = json.loads(file.read_text(encoding='utf-8-sig'))
        except (OSError, ValueError):
            raise ValueError('cannot read adapter configuration') from None
        if not isinstance(options, dict):
            raise ValueError('adapter configuration must be a JSON object')

        def path(key, required=True):
            value = options.get(key)
            if value is None and not required:
                return None
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f'{key} must be a path')
            return file.parent / Path(value).expanduser()

        def seconds(key, default):
            value = options.get(key, default)
            if type(value) not in (float, int) or not math.isfinite(value) or value <= 0:
                raise ValueError(f'{key} must be positive and finite')
            return value

        gateway = options.get('gatewayUrl')
        if not isinstance(gateway, str):
            raise ValueError('gatewayUrl must be an HTTP(S) base URL')
        try:
            parsed = urlsplit(gateway)
            port = parsed.port
        except ValueError:
            raise ValueError('gatewayUrl has an invalid hostname or port') from None
        if (parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username is not None
                or parsed.query or parsed.fragment or port == 0):
            raise ValueError('gatewayUrl must be an HTTP(S) base URL without credentials, query or fragment')
        app_data = options.get('appDataDir', 'antigravity-acp')
        if not isinstance(app_data, str) or app_data in ('', '.', '..') or '/' in app_data or '\\' in app_data:
            raise ValueError('appDataDir must be one directory name')
        return cls(gateway, path('keyFile'), path('settingsFile'), str(path('agyBinary')),
                   path('profileDir', required=False), app_data, seconds('upstreamTimeoutSeconds', 300),
                   seconds('heartbeatSeconds', 10))

    def read_token(self):
        try:
            token = self.key_file.read_text(encoding='utf-8-sig').strip()
        except (OSError, UnicodeError):
            raise ValueError('cannot read the Magpie gateway key file') from None
        if not token or not token.isascii() or not token.isprintable() or any(c.isspace() for c in token):
            raise ValueError('the Magpie gateway key file must contain one printable token')
        return token


def serve(config, token, catalog, flags):
    options = SessionOptions(catalog)
    custom_root = config.profile_dir or Path.home() / '.gemini'
    search_mcp = load_search_mcp(custom_root / 'config' / 'mcp_config.json')
    local_token = secrets.token_urlsafe(32)
    with Gateway(config.gateway_url, token, local_token, options.level_for,
                 heartbeat=config.heartbeat, timeout=config.timeout) as proxy:
        listener = threading.Thread(target=proxy.serve_forever, daemon=True)
        listener.start()
        child = None
        try:
            default = catalog.default_model
            models = [default, *(model.id for model in catalog.models if model.id != default)]
            env = dict(os.environ, AGY_LLM_GATEWAY_URL=f'http://127.0.0.1:{proxy.server_port}',
                       AGY_LLM_GATEWAY_API_KEY=local_token, AGY_LLM_GATEWAY_WIRE_PROTOCOL='genai',
                       AGY_LLM_GATEWAY_MODELS=','.join(models))
            command = [config.agy_binary, 'acp', '--disable-telemetry']
            if config.profile_dir is not None:
                command.extend(['--gemini-dir', str(config.profile_dir), '--app-data-dir', config.app_data_dir])
                env['GEMINI_HOME'] = str(config.profile_dir)
            child = subprocess.Popen([*command, *flags], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     encoding='utf-8', start_new_session=os.name != 'nt')
            return Relay(child, options, search_mcp=search_mcp).run()
        finally:
            proxy.shutdown()
            if child is not None:
                with suppress(subprocess.TimeoutExpired, OSError):
                    stop_child(child)


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True, help='absolute path to the host configuration')
    parser.add_argument('--version', action='store_true', help='ask the configured agy for its version')
    parser.add_argument('--catalog-json', action='store_true', help='print the Magpie model snapshot and exit')
    parser.add_argument('command', nargs='?', choices=('acp',))
    parser.add_argument('agy_args', nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    if sum((args.version, args.catalog_json, args.command == 'acp')) != 1:
        parser.error('choose one of acp, --version or --catalog-json')
    return args


def main(argv=None):
    args = parse_args(argv)
    logging.basicConfig(level=logging.INFO, format='[agy-magpie] %(message)s', stream=sys.stderr)
    try:
        config = Config.load(args.config.resolve())
        if args.version:
            return subprocess.call([config.agy_binary, '--version'])
        token = config.read_token()
        catalog = load_catalog(config.gateway_url, token, config.settings_file)
        if args.catalog_json:
            print(json.dumps(catalog.as_dict(), ensure_ascii=True, sort_keys=True))
            return 0
        signal.signal(signal.SIGTERM, interrupt)
        return serve(config, token, catalog, args.agy_args)
    except (KeyboardInterrupt, BrokenPipeError):
        return 0
    except (ValueError, RuntimeError) as error:
        LOG.error('%s', error)
    except OSError as error:
        LOG.error('cannot launch adapter or agy (%s)', type(error).__name__)
    except subprocess.TimeoutExpired:
        LOG.error('agy did not exit after closing its ACP stream')
    return 1


def interrupt(_signal, _frame):
    raise KeyboardInterrupt


if __name__ == '__main__':
    sys.exit(main())
