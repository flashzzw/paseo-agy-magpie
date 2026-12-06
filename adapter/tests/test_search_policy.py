import io
import json
import shlex
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from search_policy import HOOK_NAME, REASON, hook_command, install_hook, run_hook


class SearchPolicyTests(unittest.TestCase):
    def test_hook_denies_builtin_search(self):
        output = io.StringIO()
        run_hook(io.StringIO('{"toolCall":{"name":"search_web"}}'), output)
        self.assertEqual(output.getvalue().splitlines(), [json.dumps({'decision': 'deny', 'reason': REASON})])

    def test_hook_allows_unrelated_tools_and_ignores_malformed_payloads(self):
        for payload in ('{"toolCall":{"name":"web_search"}}', '{', 'null', '[]', '"search_web"',
                        '{}', '{"toolCall":null}', '{"toolCall":[]}'):
            with self.subTest(payload=payload):
                output = io.StringIO()
                run_hook(io.StringIO(payload), output)
                self.assertEqual(output.getvalue(), '')

    def test_first_install_and_repeated_install(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config' / 'hooks.json'
            self.assertTrue(install_hook(path, 'run-search-hook'))
            expected = {'PreToolUse': [{'matcher': '^search_web$', 'hooks': [
                {'type': 'command', 'command': 'run-search-hook', 'timeout': 5},
            ]}]}
            self.assertEqual(json.loads(path.read_text(encoding='utf-8')), {HOOK_NAME: expected})
            existing = path.read_bytes()
            self.assertFalse(install_hook(path, 'run-search-hook'))
            self.assertEqual(path.read_bytes(), existing)

    def test_install_preserves_other_hooks(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'hooks.json'
            existing = {'user-hook': {'PostToolUse': [{'matcher': '.*', 'hooks': []}]}}
            path.write_text(json.dumps(existing), encoding='utf-8-sig')
            self.assertTrue(install_hook(path, 'run-search-hook'))
            installed = json.loads(path.read_text(encoding='utf-8'))
            self.assertIn(HOOK_NAME, installed)
            self.assertEqual(installed['user-hook'], existing['user-hook'])

    def test_failed_install_leaves_original_and_removes_temporary_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'hooks.json'
            path.write_text('{}', encoding='utf-8')
            with self.assertRaises(TypeError):
                install_hook(path, object())
            self.assertEqual(list(path.parent.iterdir()), [path])
            self.assertEqual(path.read_text(encoding='utf-8'), '{}')
            with patch.object(Path, 'replace', side_effect=PermissionError):
                with self.assertRaises(PermissionError):
                    install_hook(path, 'run-search-hook')
            self.assertEqual(list(path.parent.iterdir()), [path])
            self.assertEqual(path.read_text(encoding='utf-8'), '{}')

    def test_hook_command_quotes_paths_for_each_platform(self):
        python = Path('runtime dir') / 'python'
        script = Path('script dir') / 'search_policy.py'
        expected = [str(python.resolve()), str(script.resolve())]
        with patch('search_policy.os', SimpleNamespace(name='posix')):
            command = hook_command(python, script)
        self.assertEqual(shlex.split(command), expected)
        with patch('search_policy.os', SimpleNamespace(name='nt')):
            command = hook_command(python, script)
        self.assertEqual(command, f'""{expected[0]}" "{expected[1]}""')
