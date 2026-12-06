"""Paseo command override for agy ACP, plus a model-catalog probe for the watcher."""

import argparse
import json
import logging
import os
import secrets
import signal
import subprocess
import sys
import threading
from contextlib import suppress
from pathlib import Path

from agy_magpie.acp import Relay, SessionOptions, load_search_mcp, stop_child
from agy_magpie.catalog import load_catalog
from agy_magpie.config import Config as Config
from agy_magpie.proxy import Gateway

LOG = logging.getLogger('agy-magpie')


def _default_mcp_root():
    if sys.platform == 'win32':
        user_profile = os.environ.get('USERPROFILE')
        local_app_data = os.environ.get('LOCALAPPDATA')
        gemini = Path(user_profile) / '.gemini' if user_profile else None
        agy = Path(local_app_data) / 'agy' if local_app_data else None
        if gemini is not None and (gemini / 'config' / 'mcp_config.json').is_file():
            return gemini
        if agy is not None and (agy / 'config' / 'mcp_config.json').is_file():
            return agy
        if gemini is not None and gemini.is_dir():
            return gemini
        if agy is not None and agy.is_dir():
            return agy
        if gemini is not None:
            return gemini
    return Path.home() / '.gemini'


def serve(config, token, catalog, flags):
    options = SessionOptions(catalog)
    custom_root = config.profile_dir or _default_mcp_root()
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
    with suppress(AttributeError, OSError, ValueError):
        sys.stderr.reconfigure(encoding='utf-8', errors='backslashreplace')
    args = parse_args(argv)
    logging.basicConfig(level=logging.INFO, format='[agy-magpie] %(message)s', stream=sys.stderr, force=True)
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
