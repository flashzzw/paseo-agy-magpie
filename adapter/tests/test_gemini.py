import json
import unittest
from unittest.mock import Mock

from agy_magpie.gemini import generation_model, rewrite_gemini_request, sanitize_gemini_contents

MODEL = 'provider/gemini-pro'
STREAM = '/v1beta/models/provider%2Fgemini-pro:streamGenerateContent?alt=sse'
GENERATE = f'/v1beta/models/{MODEL}:generateContent'


class GeminiTests(unittest.TestCase):
    def test_sanitize_merges_adjacent_plain_turns_and_preserves_tool_boundaries(self):
        tool = {'functionResponse': {'name': 'lookup', 'response': {'status': 'ok'}}}
        snake_tool = {'function_response': {'name': 'lookup', 'response': {'status': 'done'}}}
        request = {'contents': [
            {'role': 'user', 'parts': [{'text': 'one'}]},
            {'role': 'user', 'parts': [{'text': 'two'}]},
            {'role': 'model', 'parts': [{'text': 'three'}]},
            {'role': 'model', 'parts': [{'text': 'four'}, tool]},
            {'role': 'user', 'parts': [snake_tool, {'text': 'five'}]},
            {'role': 'user', 'parts': [{'text': 'six'}]},
        ]}
        self.assertTrue(sanitize_gemini_contents(request))
        self.assertEqual(request['contents'], [
            {'role': 'user', 'parts': [{'text': 'one'}, {'text': 'two'}]},
            {'role': 'model', 'parts': [{'text': 'three'}, {'text': 'four'}]},
            {'role': 'user', 'parts': [tool]},
            {'role': 'user', 'parts': [snake_tool]},
            {'role': 'user', 'parts': [{'text': 'five'}, {'text': 'six'}]},
        ])
        self.assertFalse(sanitize_gemini_contents(request))

    def test_sanitize_preserves_empty_and_unknown_contents(self):
        with_metadata = {'role': 'user', 'parts': [{'text': 'hello'}], 'extension': True}
        plain = {'role': 'user', 'parts': [{'text': 'world'}]}
        for request in ({}, {'contents': None}, {'contents': []}, {'contents': [None]},
                        {'contents': [with_metadata, plain]}):
            with self.subTest(request=request):
                original = json.dumps(request)
                self.assertFalse(sanitize_gemini_contents(request))
                self.assertEqual(json.dumps(request), original)

    def test_sanitize_recognizes_compaction_in_either_system_instruction_style(self):
        marker = 'You are a context summarization agent.'
        summary = 'Write the summary of the conversation above that the system prompt asks for.'
        for instruction, expected in (
            ({'systemInstruction': {'parts': [None, {'text': marker}]}}, summary),
            ({'system_instruction': marker}, summary),
            ({'system_instruction': 'x' * 2048 + marker}, 'Continue.'),
            ({'systemInstruction': {'parts': 'invalid'}}, 'Continue.'),
        ):
            with self.subTest(expected=expected):
                request = {**instruction, 'contents': [{'role': 'model', 'parts': [{'text': 'previous'}]}]}
                self.assertTrue(sanitize_gemini_contents(request))
                self.assertEqual(request['contents'][-1], {'role': 'user', 'parts': [{'text': expected}]})

    def test_rewrite_injects_streaming_thinking_config(self):
        select_level = Mock(return_value='xhigh')
        rewritten = rewrite_gemini_request(STREAM, b'{}', select_level)
        self.assertEqual(json.loads(rewritten), {'generationConfig': {'thinkingConfig': {'thinkingLevel': 'XHIGH'}}})
        select_level.assert_called_once_with(MODEL)

    def test_rewrite_updates_both_thinking_config_styles(self):
        for generation, thinking, budget in (('generationConfig', 'thinkingConfig', 'thinkingBudget'),
                                              ('generation_config', 'thinking_config', 'thinking_budget')):
            with self.subTest(generation=generation):
                body = json.dumps({generation: {thinking: {budget: 1024, 'thinking_level': 'low',
                                                           'includeThoughts': True}}}).encode()
                result = rewrite_gemini_request(STREAM, body, lambda _: 'high')
                self.assertEqual(json.loads(result), {generation: {thinking: {
                    'thinkingLevel': 'HIGH', 'includeThoughts': True,
                }}})
                result = rewrite_gemini_request(STREAM, body, lambda _: 'default')
                self.assertEqual(json.loads(result), {generation: {thinking: {
                    'thinking_level': 'low', 'includeThoughts': True,
                }}})

    def test_rewrite_replaces_null_and_non_object_generation_config(self):
        for generation in ('generationConfig', 'generation_config'):
            for value in (None, [], 'invalid', 1, False):
                with self.subTest(generation=generation, value=value):
                    body = json.dumps({generation: value}).encode()
                    result = rewrite_gemini_request(STREAM, body, lambda _: 'high')
                    self.assertEqual(json.loads(result), {generation: {'thinkingConfig': {'thinkingLevel': 'HIGH'}}})

    def test_rewrite_replaces_null_and_non_object_thinking_config(self):
        for generation, thinking in (('generationConfig', 'thinkingConfig'), ('generation_config', 'thinking_config')):
            for value in (None, [], 'invalid', 1, False):
                with self.subTest(thinking=thinking, value=value):
                    body = json.dumps({generation: {thinking: value, 'temperature': 0.5}}).encode()
                    result = rewrite_gemini_request(STREAM, body, lambda _: 'high')
                    self.assertEqual(json.loads(result), {generation: {
                        thinking: {'thinkingLevel': 'HIGH'}, 'temperature': 0.5,
                    }})

    def test_rewrite_preserves_body_when_no_changes_are_needed(self):
        select_level = Mock(return_value='high')
        body = b'{ "generationConfig": { "thinkingConfig": { "thinkingBudget": 100 } } }'
        self.assertEqual(rewrite_gemini_request(GENERATE, body, select_level), body)
        self.assertEqual(rewrite_gemini_request('/v1beta/models', b'not JSON', select_level), b'not JSON')
        self.assertEqual(rewrite_gemini_request(STREAM, b'[ ]', select_level), b'[ ]')
        select_level.assert_not_called()
        self.assertEqual(rewrite_gemini_request(STREAM, body, lambda _: None), body)

    def test_generation_model_decodes_model_id_and_ignores_query_and_non_generation_methods(self):
        for path in (GENERATE, STREAM, f'https://gateway.example/base{STREAM}#hash'):
            with self.subTest(path=path):
                self.assertEqual(generation_model(path), MODEL)
        for path in ('/v1beta/models', '/v1beta/models/:generateContent', '/v1beta/models/model:countTokens',
                     '/other/model:generateContent', '/v1beta/models/model?method=:generateContent'):
            with self.subTest(path=path):
                self.assertEqual(generation_model(path), '')
