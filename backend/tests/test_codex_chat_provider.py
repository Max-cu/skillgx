import json
import unittest

from app.codex_chat_provider import ChatReasoning, ChatResponse, chat_request


class Upstream:
    headers = {'content-type': 'text/event-stream'}
    status_code = 200

    def __init__(self, chunks):
        self.chunks = chunks

    async def aiter_lines(self):
        for value in self.chunks:
            yield 'data: ' + json.dumps(value)
        yield 'data: [DONE]'


class ChatProviderTest(unittest.IsolatedAsyncioTestCase):
    def test_local_images_survive_chat_conversion_without_breaking_parallel_tool_results(self):
        image = {'type': 'input_image', 'image_url': 'data:image/png;base64,iVBORw0KGgo='}
        text = {'type': 'input_text', 'text': 'Read the image'}
        calls = [
            {'type': 'function_call', 'call_id': key, 'name': 'view_image', 'arguments': '{}'}
            for key in ('first', 'second')
        ]
        request, _ = chat_request({'model': 'flash', 'input': [
            {'type': 'message', 'role': 'user', 'content': [text, image]},
            *calls,
            {'type': 'function_call_output', 'call_id': 'first', 'output': [image]},
            {'type': 'function_call_output', 'call_id': 'second', 'output': 'metadata'},
        ]}, {'thinking': True}, ChatReasoning())
        messages = request['messages']
        self.assertEqual([message['role'] for message in messages], ['user', 'assistant', 'tool', 'tool', 'user'])
        expected_image = {'type': 'image_url', 'image_url': {'url': image['image_url']}}
        self.assertEqual(messages[0]['content'], [{'type': 'text', 'text': text['text']}, expected_image])
        self.assertEqual([message['tool_call_id'] for message in messages[2:4]], ['first', 'second'])
        self.assertEqual(messages[4]['content'][1], expected_image)
        self.assertIn('first', messages[4]['content'][0]['text'])

    def test_remote_image_urls_are_replaced_with_an_unavailable_notice(self):
        request, _ = chat_request({'model': 'flash', 'input': [
            {'role': 'user', 'content': [{'type': 'input_image', 'image_url': 'http://example.invalid/image.png'}]},
        ]}, {}, ChatReasoning())
        self.assertEqual(request['messages'][0]['content'][0]['type'], 'text')
        self.assertIn('图片无法读取', request['messages'][0]['content'][0]['text'])

    async def test_tool_call_and_thinking_round_trip_without_exposing_thoughts(self):
        upstream = Upstream([
            {'choices': [{'delta': {'reasoning': 'private tokens'}}]},
            {'choices': [{'delta': {'tool_calls': [{'index': 0, 'id': 'call_1',
                                                    'function': {'name': 'test_tool', 'arguments': '{"a"'}}]}}]},
            {'choices': [{'delta': {'tool_calls': [{'index': 0, 'function': {'arguments': ':1}'}}]},
                          'finish_reason': 'tool_calls'}]},
            {'choices': [], 'usage': {'prompt_tokens': 15, 'completion_tokens': 10,
                                      'completion_tokens_details': {'reasoning_tokens': 3}}},
        ])
        reasoning = ChatReasoning()
        lines = [line async for line in ChatResponse(upstream, 'flash', set(), reasoning).aiter_lines()]
        self.assertTrue(all(line == '' for line in lines[2::3]))
        self.assertNotIn('private tokens', '\n'.join(lines))
        terminal = json.loads(lines[-2][6:])['response']
        self.assertEqual(terminal['usage']['output_tokens_details']['reasoning_tokens'], 3)
        items = terminal['output']
        self.assertEqual(items[1]['arguments'], '{"a":1}')
        request, _ = chat_request({'model': 'flash', 'input': [
            {'role': 'user', 'content': 'test'}, *items,
            {'type': 'function_call_output', 'call_id': 'call_1', 'output': 'tool response'},
        ]}, {'thinking': True}, reasoning)
        self.assertEqual(request['messages'][1]['reasoning'], 'private tokens')
        self.assertEqual(request['messages'][2], {'role': 'tool', 'tool_call_id': 'call_1', 'content': 'tool response'})
        self.assertEqual(request['chat_template_kwargs'], {'thinking': True})

    async def test_text_arrives_as_deltas_and_truncation_is_not_success(self):
        upstream = Upstream([
            {'choices': [{'delta': {'content': '模型回复'}}]},
            {'choices': [{'delta': {'content': '正文'}, 'finish_reason': 'length'}]},
        ])
        adapter = ChatResponse(upstream, 'flash', set(), ChatReasoning())
        events = [json.loads(line[6:]) async for line in adapter.aiter_lines() if line.startswith('data: ')]
        self.assertEqual([event['delta'] for event in events if event['type'] == 'response.output_text.delta'],
                         ['模型回复', '正文'])
        self.assertEqual(events[-1]['type'], 'response.incomplete')

