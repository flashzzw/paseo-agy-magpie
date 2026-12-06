import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

import launch
from agy_magpie.catalog import Catalog, Model
from agy_magpie.config import Config

LAUNCHER = Path(launch.__file__).resolve()


class AdapterConfigTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.file = self.root / 'adapter.json'
        self.options = {
            'gatewayUrl': 'https://magpie.example:8443/base///',
            'keyFile': 'magpie.key',
            'settingsFile': 'settings.json',
            'agyBinary': 'bin/agy',
        }

    def write_config(self, **fields):
        self.file.write_text(json.dumps(self.options | fields), encoding='utf-8-sig')
        return self.file

    def test_normalizes_gateway_and_resolves_paths(self):
        config = Config.load(self.write_config(settingsFile='~/magpie-settings.json',
                                               profileDir='profile', appDataDir='custom-app',
                                               upstreamTimeoutSeconds=42, heartbeatSeconds=0.5))
        self.assertIs(launch.Config, Config)
        self.assertEqual(config.gateway_url, 'https://magpie.example:8443/base')
        self.assertEqual(config.key_file, self.root / 'magpie.key')
        self.assertEqual(config.settings_file, Path.home() / 'magpie-settings.json')
        self.assertEqual(config.agy_binary, str(self.root / 'bin' / 'agy'))
        self.assertEqual(config.profile_dir, self.root / 'profile')
        self.assertEqual((config.app_data_dir, config.timeout, config.heartbeat), ('custom-app', 42, 0.5))

    def test_defaults_and_ipv6_gateway(self):
        config = Config.load(self.write_config(gatewayUrl=' HTTP://[::1]:8790/ ', profileDir=None))
        self.assertEqual(config.gateway_url, 'http://[::1]:8790')
        self.assertIsNone(config.profile_dir)
        self.assertEqual((config.app_data_dir, config.timeout, config.heartbeat), ('antigravity-acp', 300, 10))

    def test_rejects_invalid_gateway_urls(self):
        for url in (None, '', 'ftp://magpie.example', 'https:///base', 'https://magpie.example:0',
                    'https://magpie.example:65536', 'https://magpie.example:', 'https://[::1]suffix',
                    'https://magpie example', 'https://magpie.example\\other', 'https://u:p@magpie.example',
                    'https://@magpie.example', 'https://magpie.example?q=1', 'https://magpie.example#hash',
                    'https://magpie.example?', 'https://magpie.example#'):
            with self.subTest(url=url), self.assertRaisesRegex(ValueError, 'gatewayUrl'):
                Config.load(self.write_config(gatewayUrl=url))

    def test_gateway_requires_a_plain_ipv6_literal_in_brackets(self):
        for host in ('[::1]', '[2001:db8::1]', '[::ffff:127.0.0.1]'):
            with self.subTest(host=host):
                config = Config.load(self.write_config(gatewayUrl=f'https://{host}:8443/base///'))
                self.assertEqual(config.gateway_url, f'https://{host}:8443/base')
        for host in ('[[]]', '[foo]', '[::1::2]', '[v1.foo]', '[fe80::1%25eth0]'):
            with self.subTest(host=host), self.assertRaisesRegex(ValueError, 'invalid hostname or port'):
                Config.load(self.write_config(gatewayUrl=f'https://{host}'))

    def test_gateway_rejects_forbidden_hostname_characters_and_empty_labels(self):
        forbidden = r'''<>"{}|^`',;()\~!$&=*+%'''
        hosts = ['.', '.magpie.example', 'magpie..example']
        hosts.extend(f'magpie{char}example' for char in forbidden)
        for host in hosts:
            with self.subTest(host=host), self.assertRaisesRegex(ValueError, 'invalid hostname or port'):
                Config.load(self.write_config(gatewayUrl=f'https://{host}'))
        config = Config.load(self.write_config(gatewayUrl='https://magpie.example./base%20path/'))
        self.assertEqual(config.gateway_url, 'https://magpie.example./base%20path')

    def test_rejects_invalid_directory_and_duration_fields(self):
        cases = {
            'appDataDir': (None, '', '.', '..', 'parent/child', 'parent\\child'),
            'profileDir': ('', ' ', False),
            'upstreamTimeoutSeconds': (0, -1, True, '1', float('inf'), 10 ** 400),
            'heartbeatSeconds': (0, -1, None, float('nan')),
        }
        for field, values in cases.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaisesRegex(ValueError, field):
                    Config.load(self.write_config(**{field: value}))

    def test_rejects_missing_or_malformed_configuration(self):
        for text, error in ((None, 'cannot read'), ('{', 'cannot read'), ('[]', 'must be a JSON object')):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, error):
                if text is not None:
                    self.file.write_text(text, encoding='utf-8')
                Config.load(self.file)

    def test_reads_one_printable_token(self):
        config = Config.load(self.write_config())
        config.key_file.write_text('  gateway-key\n', encoding='utf-8-sig')
        self.assertEqual(config.read_token(), 'gateway-key')

    def test_rejects_missing_and_invalid_tokens(self):
        config = Config.load(self.write_config())
        with self.assertRaisesRegex(ValueError, 'cannot read the Magpie gateway key file'):
            config.read_token()
        for token in (' \n', 'two words', 'two\nlines', 'bad\x00token', 'bad\x7ftoken', '中文'):
            with self.subTest(token=token), self.assertRaisesRegex(ValueError, 'one printable token'):
                config.key_file.write_text(token, encoding='utf-8')
                config.read_token()

    def test_parse_args_requires_one_mode_and_preserves_acp_flags(self):
        args = ['--config', str(self.file)]
        for flags in ([], ['--version', '--catalog-json'], ['--version', 'acp'], ['--catalog-json', 'acp']):
            with self.subTest(flags=flags), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as error:
                launch.parse_args([*args, *flags])
            self.assertEqual(error.exception.code, 2)
        self.assertTrue(launch.parse_args([*args, '--version']).version)
        self.assertTrue(launch.parse_args([*args, '--catalog-json']).catalog_json)
        self.assertEqual(launch.parse_args([*args, 'acp', '--log-file', 'agy.log']).agy_args,
                         ['--log-file', 'agy.log'])

    def test_main_version_passes_through_exit_code_without_a_gateway_key(self):
        command = [sys.executable, '--version']
        with patch('launch.subprocess.call', return_value=7) as run:
            self.assertEqual(launch.main(['--config', str(self.write_config(agyBinary=sys.executable)), '--version']), 7)
        run.assert_called_once_with(command)

    def test_catalog_mode_writes_one_json_line(self):
        catalog = {'models': [{'id': 'sample/model', 'name': '模型', 'levels': []}],
                   'default_model': 'sample/model', 'default_level': 'auto'}
        self.write_config()
        (self.root / 'magpie.key').write_text('test-token', encoding='utf-8')
        (self.root / 'settings.json').write_text(json.dumps({'customModelsConfig': {'customModels': {
            'magpie/sample/model': {'modelName': 'sample/model'},
        }}}), encoding='utf-8')
        remote = io.BytesIO(json.dumps({'data': [{'id': 'sample/model', 'name': '模型'}]}).encode())
        stdout = io.StringIO()
        with patch('agy_magpie.catalog.urlopen', return_value=remote), patch('sys.stdout', stdout):
            self.assertEqual(launch.main(['--config', str(self.file), '--catalog-json']), 0)
        lines = stdout.getvalue().splitlines()
        self.assertEqual(len(lines), 1)
        self.assertEqual(json.loads(lines[0]), catalog)

    def test_catalog_error_exits_one_and_reports_only_to_stderr(self):
        result = subprocess.run([sys.executable, str(LAUNCHER), '--config', str(self.file), '--catalog-json'],
                                capture_output=True, text=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, '')
        self.assertIn('cannot read adapter configuration', result.stderr)

    def test_cli_reports_unicode_diagnostics_to_ascii_configured_stderr(self):
        self.write_config()
        (self.root / 'magpie.key').write_text('test-token', encoding='utf-8')
        (self.root / 'settings.json').write_text(json.dumps({'customModelsConfig': {'customModels': {
            'magpie/模型': False,
        }}}), encoding='utf-8')
        result = subprocess.run([sys.executable, str(LAUNCHER), '--config', str(self.file), '--catalog-json'],
                                env=dict(os.environ, PYTHONIOENCODING='ascii:strict'), capture_output=True, timeout=5)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b'')
        self.assertIn('settings_invalid_payload: field=customModelsConfig.customModels.magpie/模型',
                      result.stderr.decode('utf-8'))

    def test_serve_selects_existing_mcp_root_and_prefers_gemini_on_windows(self):
        config = Config.load(self.write_config())
        catalog = Catalog((Model('sample/model', 'Sample', ()),), 'sample/model', 'auto')
        local = self.root / 'AppData' / 'Local'
        agy = local / 'agy'
        agy.mkdir(parents=True)
        gemini = self.root / '.gemini'
        with patch.dict(os.environ, USERPROFILE=str(self.root), LOCALAPPDATA=str(local)):
            for platform, root in (('win32', agy), ('win32', gemini), ('linux', gemini)):
                with (
                    self.subTest(platform=platform, root=root),
                    patch('launch.sys.platform', platform),
                    patch.object(Path, 'home', return_value=self.root),
                    patch('launch.load_search_mcp', side_effect=ValueError('stop before child launch')) as load,
                ):
                    if platform == 'win32' and root == gemini:
                        gemini.mkdir()
                    with self.assertRaisesRegex(ValueError, 'stop before child launch'):
                        launch.serve(config, 'test-token', catalog, [])
                    load.assert_called_once_with(root / 'config' / 'mcp_config.json')

    def test_windows_mcp_root_prefers_config_files_over_directories(self):
        local = self.root / 'Local'
        gemini = self.root / '.gemini'
        agy = local / 'agy'
        gemini_config = gemini / 'config' / 'mcp_config.json'
        agy_config = agy / 'config' / 'mcp_config.json'
        gemini_config.mkdir(parents=True)
        agy_config.parent.mkdir(parents=True)
        agy_config.write_text('{}', encoding='utf-8')
        with (
            patch('launch.sys.platform', 'win32'),
            patch.dict(os.environ, USERPROFILE=str(self.root), LOCALAPPDATA=str(local)),
        ):
            self.assertEqual(launch._default_mcp_root(), agy)
            gemini_config.rmdir()
            gemini_config.write_text('{}', encoding='utf-8')
            self.assertEqual(launch._default_mcp_root(), gemini)

    def test_windows_mcp_root_falls_back_to_profile_then_home(self):
        profile = self.root / 'profile'
        local = self.root / 'Local'
        with patch('launch.sys.platform', 'win32'), patch.object(Path, 'home', return_value=self.root):
            with patch.dict(os.environ, USERPROFILE=str(profile), LOCALAPPDATA=str(local), clear=True):
                self.assertEqual(launch._default_mcp_root(), profile / '.gemini')
            with patch.dict(os.environ, LOCALAPPDATA=str(local), clear=True):
                self.assertEqual(launch._default_mcp_root(), self.root / '.gemini')
