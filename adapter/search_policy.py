"""Install or run the AGY hook that routes web searches to Magpie MCP."""

import argparse
import json
import os
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

HOOK_NAME = 'paseo-agy-magpie-search'
BUILTIN_SEARCH = 'search_web'
REASON = 'Use web_search from the magpie-web-search MCP server for web search.'


def run_hook(source, target):
    try:
        request = json.load(source)
    except (ValueError, RecursionError):
        return
    tool_call = request.get('toolCall') if isinstance(request, dict) else None
    if isinstance(tool_call, dict) and tool_call.get('name') == BUILTIN_SEARCH:
        target.write(json.dumps({'decision': 'deny', 'reason': REASON}) + '\n')


def install_hook(path, command):
    """Merge just this hook into the host AGY's customization file."""
    path = Path(path)
    try:
        hooks = json.loads(path.read_text(encoding='utf-8-sig'))
    except FileNotFoundError:
        hooks = {}
    if not isinstance(hooks, dict):
        raise ValueError('hooks.json must contain an object')

    spec = {
        'PreToolUse': [{'matcher': f'^{BUILTIN_SEARCH}$', 'hooks': [
            {'type': 'command', 'command': command, 'timeout': 5},
        ]}],
    }
    if hooks.get(HOOK_NAME) == spec:
        return False
    hooks[HOOK_NAME] = spec
    path.parent.mkdir(parents=True, exist_ok=True)
    staged = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as file:
            staged = Path(file.name)
            json.dump(hooks, file, indent=2, ensure_ascii=False)
            file.write('\n')
        staged.replace(path)
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)
    return True


def hook_command(python=sys.executable, script=__file__):
    args = [str(Path(python).resolve()), str(Path(script).resolve())]
    if os.name == 'nt':
        command = subprocess.list2cmdline(args)
        return f'"{command}"' if command.startswith('"') else command
    return shlex.join(args)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--install', type=Path, metavar='HOOKS_JSON')
    args = parser.parse_args()
    if args.install is not None:
        changed = install_hook(args.install, hook_command())
        print('Installed Magpie search hook' if changed else 'Magpie search hook already installed')
    else:
        run_hook(sys.stdin, sys.stdout)


if __name__ == '__main__':
    main()
