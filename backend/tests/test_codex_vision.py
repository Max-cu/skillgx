from collections import OrderedDict
import json
import unittest

import httpx

from app.codex_vision import adapt_images


URL = 'http://vision.test/v1/chat/completions'
IMAGE = 'data:image/png;base64,dGVzdA=='


class CodexVisionTest(unittest.IsolatedAsyncioTestCase):
    async def test_replaces_native_tool_image_and_reuses_observation(self):
        requests = []

        def respond(request):
            requests.append(json.loads(request.content))
            return httpx.Response(200, json={'choices': [{'message': {'content': '设备编号 P-207A'}}]})

        cache = OrderedDict()
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            for _ in range(2):
                output = [{'type': 'input_image', 'image_url': IMAGE, 'detail': 'high'},
                          {'type': 'input_text', 'text': 'Existing tool output'}]
                call = {'type': 'function_call_output', 'call_id': 'call_check', 'output': output}
                failure_count = await adapt_images({'input': [call]}, client, URL, 'qwen3.5', cache)
                self.assertEqual(failure_count, 0)
                self.assertEqual(call['call_id'], 'call_check')
                self.assertEqual(output[0]['type'], 'input_text')
                self.assertIn('P-207A', output[0]['text'])
                self.assertEqual(output[1]['text'], 'Existing tool output')
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]['messages'][1]['content'][1]['image_url']['url'], IMAGE)

    async def test_fails_softly_without_forwarding_remote_urls(self):
        requests = []

        def unavailable(request):
            requests.append(request)
            return httpx.Response(503)

        cache = OrderedDict()
        content = [{'type': 'input_image', 'image_url': 'http://example.invalid/private.png'},
                   {'type': 'input_image', 'image_url': IMAGE}]
        async with httpx.AsyncClient(transport=httpx.MockTransport(unavailable)) as client:
            failures = await adapt_images({'input': [{'type': 'message', 'content': content}]},
                                          client, URL, 'qwen3.5', cache)
        self.assertEqual(failures, 2)
        self.assertEqual(len(requests), 1)
        self.assertEqual(len(cache), 0)
        self.assertTrue(all(part['type'] == 'input_text' for part in content))
        self.assertTrue(all('未完成' in part['text'] for part in content))
