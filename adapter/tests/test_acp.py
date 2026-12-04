import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from agy_magpie.acp import MAGPIE_SEARCH, SESSION_OPEN_METHODS, THINKING_ID, Relay, SessionOptions, load_search_mcp

NEON = 'anygemini/gemini-4-neon'
CARBON = 'anygemini/gemini-4-carbon'


def session_options():
    return SessionOptions(SimpleNamespace(default_model=NEON, default_level='high', models=[
        SimpleNamespace(id=NEON, name='Gemini 4 Neon', levels=('low', 'high', 'xhigh')),
        SimpleNamespace(id=CARBON, name='Gemini 4 Carbon', levels=('low', 'high')),
    ]))


def agent_options(model):
    return [{'category': 'model', 'type': 'select', 'id': 'model', 'currentValue': model, 'options': [
        {'value': NEON, 'name': NEON}, {'value': CARBON, 'name': CARBON},
    ]}]


class AcpTests(unittest.TestCase):
    def test_merges_magpie_mcp_for_new_and_restored_sessions(self):
        class Sink(io.StringIO):
            def close(self):
                pass

        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'mcp_config.json'
            file.write_text(json.dumps({'mcpServers': {MAGPIE_SEARCH: {
                'command': 'magpie', 'args': ['mcp', 'search'], 'env': {'EXAMPLE': 'fixture'},
            }}}), encoding='utf-8')
            magpie = load_search_mcp(file)
        self.assertEqual(magpie['env'], [{'name': 'EXAMPLE', 'value': 'fixture'}])
        sink = Sink()
        paseo = {'name': 'paseo', 'command': 'paseo', 'args': []}
        requests = [{'method': method, 'params': {'mcpServers': servers}}
                    for method in SESSION_OPEN_METHODS for servers in ([paseo], [paseo, magpie])]
        Relay(SimpleNamespace(stdin=sink), session_options(), source=[json.dumps(r) + '\n' for r in requests],
              search_mcp=magpie).forward_input()
        actual = [json.loads(line)['params']['mcpServers'] for line in sink.getvalue().splitlines()]
        self.assertEqual(actual, [[paseo, magpie]] * len(requests))

    def test_distinguishes_models_with_the_same_display_name(self):
        alternative = f'stranger/{NEON}'
        options = SessionOptions(SimpleNamespace(default_model=NEON, default_level='auto', models=[
            SimpleNamespace(id=NEON, name='Neon', levels=('high',)),
            SimpleNamespace(id=alternative, name='Neon', levels=('high',)),
        ]))
        entries = options.label_models([{'value': NEON}, {'value': alternative}])
        self.assertEqual([row['name'] for row in entries], ['Neon (anygemini)', 'Neon (stranger/anygemini)'])

    def test_model_switch_updates_effort_and_retains_in_flight_choice(self):
        options = session_options()
        replies = io.StringIO()
        relay = Relay(None, options, source=[], target=replies)
        start = {'result': {'configOptions': agent_options(NEON)}}
        relay.decorate(start)
        expected = start['result']['configOptions']
        self.assertEqual(expected[0]['options'][0]['name'], 'Gemini 4 Neon')
        self.assertEqual(expected[1]['id'], THINKING_ID)
        self.assertEqual(expected[1]['currentValue'], 'high')
        relay.set_thinking({'id': 1}, 'xhigh')
        options.begin_turn()
        switch = {'params': {'update': {'configOptions': agent_options(CARBON)}}}
        relay.decorate(switch)
        thinking = switch['params']['update']['configOptions'][-1]
        self.assertEqual(thinking['currentValue'], 'default')
        self.assertEqual([choice['value'] for choice in thinking['options']], ['default', 'low', 'high'])
        self.assertEqual(options.level_for(NEON), 'xhigh')
        self.assertEqual(options.level_for(CARBON), 'default')
        relay.set_thinking({'id': 2}, 'xhigh')
        self.assertEqual(json.loads(replies.getvalue().splitlines()[-1])['error']['code'], -32602)

    def test_cancel_goes_to_native_agent(self):
        class Sink(io.StringIO):
            def close(self):
                self.was_closed = True

        sink = Sink()
        message = '{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"example"}}\n'
        relay = Relay(SimpleNamespace(stdin=sink), session_options(), source=[message], target=io.StringIO())
        relay.forward_input()
        self.assertEqual(sink.getvalue(), message)
        self.assertTrue(sink.was_closed)
