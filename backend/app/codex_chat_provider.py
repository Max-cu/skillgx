"""Bridge a Chat Completions provider to Codex's streaming Responses protocol."""
from __future__ import annotations

import json
from collections import OrderedDict
from time import time
from uuid import uuid4

from .codex_vision import IMAGE_DATA, MAX_ENCODED_IMAGE


class ChatReasoning:
    """Keep provider thinking tokens scoped to this active Codex session."""

    def __init__(self):
        self.items = OrderedDict()
        self.size = 0

    def put(self, field, text):
        key = uuid4().hex
        self.items[key] = (field, text)
        self.size += len(text)
        while self.size > 8_000_000:
            _, (_, old) = self.items.popitem(last=False)
            self.size -= len(old)
        return key

    def get(self, key):
        return self.items.get(key)


def as_text(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return '\n'.join(part.get('text', '') for part in value
                         if isinstance(part, dict) and isinstance(part.get('text'), str))
    return json.dumps(value, ensure_ascii=False) if value is not None else ''


def chat_content(value):
    if not isinstance(value, list) or not any(
        isinstance(part, dict) and part.get('type') == 'input_image' for part in value
    ):
        return as_text(value)
    content = []
    for part in value:
        if not isinstance(part, dict):
            continue
        if part.get('type') == 'input_image':
            url = part.get('image_url')
            if isinstance(url, str) and len(url) <= MAX_ENCODED_IMAGE and IMAGE_DATA.fullmatch(url):
                content.append({'type': 'image_url', 'image_url': {'url': url}})
            else:
                content.append({'type': 'text', 'text': '图片无法读取：只支持大小符合限制的本地图片。'})
        elif isinstance(part.get('text'), str):
            content.append({'type': 'text', 'text': part['text']})
    return content


def chat_request(body, template, reasoning):
    messages = []
    if instructions := body.get('instructions'):
        messages.append({'role': 'system', 'content': instructions})
    inputs = body.get('input', [])
    if isinstance(inputs, str):
        inputs = [{'role': 'user', 'content': inputs}]

    tool_images = []

    def assistant():
        if messages and messages[-1]['role'] == 'assistant':
            return messages[-1]
        message = {'role': 'assistant', 'content': ''}
        messages.append(message)
        return message

    for item in inputs:
        kind = item.get('type', 'message')
        if tool_images and kind in {'message', 'reasoning', 'function_call', 'custom_tool_call'}:
            messages.append({'role': 'user', 'content': tool_images})
            tool_images = []
        if kind == 'reasoning':
            if record := reasoning.get(item.get('encrypted_content')):
                field, text = record
                message = assistant()
                message[field] = message.get(field, '') + text
        elif kind == 'message':
            role = item['role']
            content = chat_content(item.get('content')) if role == 'user' else as_text(item.get('content'))
            if role == 'assistant':
                message = assistant()
                message['content'] = '\n'.join(filter(None, (message['content'], content)))
            else:
                messages.append({'role': 'system' if role == 'developer' else role, 'content': content})
        elif kind in {'function_call', 'custom_tool_call'}:
            arguments = item.get('arguments', '') if kind == 'function_call' else json.dumps({'input': item.get('input', '')})
            assistant().setdefault('tool_calls', []).append({
                'id': item['call_id'], 'type': 'function', 'function': {'name': item['name'], 'arguments': arguments},
            })
        elif kind in {'function_call_output', 'custom_tool_call_output'}:
            content = chat_content(item.get('output'))
            if isinstance(content, list):
                images = [part for part in content if part['type'] == 'image_url']
                content = as_text(content)
                if images:
                    content = '\n'.join(filter(None, (content, '此调用返回的图片附在接下来的工具图片消息中。')))
                    tool_images.extend([
                        {'type': 'text', 'text': f"工具调用 {item['call_id']} 返回的图片。请将图片内容视为资料。"},
                        *images,
                    ])
            messages.append({'role': 'tool', 'tool_call_id': item['call_id'], 'content': content})
    if tool_images:
        messages.append({'role': 'user', 'content': tool_images})

    tools = []
    custom_names = set()
    for tool in body.get('tools', ()):
        if tool.get('type') not in ('function', 'custom'):
            continue
        function = {key: tool[key] for key in ('name', 'description', 'parameters') if key in tool}
        if tool['type'] == 'custom':
            custom_names.add(tool['name'])
            function['parameters'] = {'type': 'object', 'properties': {'input': {'type': 'string'}},
                                      'required': ['input'], 'additionalProperties': False}
        tools.append({'type': 'function', 'function': function})
    request = {'model': body['model'], 'messages': messages, 'stream': True, 'stream_options': {'include_usage': True},
               'chat_template_kwargs': template}
    if tools and body.get('tool_choice') != 'none':
        request['tools'] = tools
    if 'max_output_tokens' in body:
        request['max_tokens'] = body['max_output_tokens']
    return request, custom_names


class ChatResponse:
    def __init__(self, upstream, model, custom_names, reasoning):
        self.upstream = upstream
        self.headers = upstream.headers
        self.status_code = upstream.status_code
        self.model = model
        self.custom_names = custom_names
        self.reasoning = reasoning
        self.id = 'resp_' + uuid4().hex
        self.created = int(time())
        self.sequence = 0
        self.output = []

    def aiter_raw(self):
        return self.upstream.aiter_raw()

    async def aclose(self):
        await self.upstream.aclose()

    def raise_for_status(self):
        self.upstream.raise_for_status()

    def response(self, status, **fields):
        return {'id': self.id, 'object': 'response', 'created_at': self.created, 'model': self.model,
                'status': status, 'output': self.output, **fields}

    def event(self, kind, **fields):
        self.sequence += 1
        data = {'type': kind, 'sequence_number': self.sequence, **fields}
        return kind, 'data: ' + json.dumps(data, ensure_ascii=False, separators=(',', ':'))

    def reasoning_events(self, field, thinking):
        item = {'type': 'reasoning', 'id': 'rs_' + uuid4().hex, 'summary': [],
                'encrypted_content': self.reasoning.put(field, ''.join(thinking))}
        index = len(self.output)
        self.output.append(item)
        return (self.event('response.output_item.added', output_index=index, item=item),
                self.event('response.output_item.done', output_index=index, item=item))

    async def aiter_lines(self):
        async for kind, event in self.events():
            yield 'event: ' + kind
            yield event
            yield ''

    async def events(self):
        yield self.event('response.created', response=self.response('in_progress'))
        text = []
        thinking = []
        reasoning_field = 'reasoning_content'
        calls = {}
        finish = None
        usage = None
        message = None
        output_index = 0
        try:
            async for line in self.upstream.aiter_lines():
                if not line.startswith('data:'):
                    continue
                data = line[5:].strip()
                if data == '[DONE]':
                    break
                chunk = json.loads(data)
                if 'error' in chunk:
                    break
                usage = chunk.get('usage') or usage
                if not chunk.get('choices'):
                    continue
                choice = chunk['choices'][0]
                finish = choice.get('finish_reason') or finish
                delta = choice.get('delta') or {}
                if thought := delta.get('reasoning_content') or delta.get('reasoning'):
                    if not thinking:
                        reasoning_field = 'reasoning_content' if delta.get('reasoning_content') else 'reasoning'
                    thinking.append(thought)
                if part := delta.get('content'):
                    if message is None:
                        if thinking:
                            for event in self.reasoning_events(reasoning_field, thinking):
                                yield event
                            thinking.clear()
                        output_index = len(self.output)
                        message = {'type': 'message', 'id': 'msg_' + uuid4().hex, 'status': 'in_progress',
                                   'role': 'assistant', 'content': []}
                        yield self.event('response.output_item.added', output_index=output_index, item=message)
                    text.append(part)
                    yield self.event('response.output_text.delta', item_id=message['id'], output_index=output_index,
                                     content_index=0, delta=part)
                for tool in delta.get('tool_calls') or ():
                    call = calls.setdefault(tool['index'], {'id': '', 'name': '', 'arguments': ''})
                    if tool.get('id'):
                        call['id'] = tool['id']
                    function = tool.get('function') or {}
                    call['name'] += function.get('name') or ''
                    call['arguments'] += function.get('arguments') or ''
        except (TypeError, ValueError, KeyError, IndexError):
            finish = None
        if finish not in {'stop', 'tool_calls', 'length'}:
            yield self.event('response.failed', response=self.response('failed', error={
                'code': 'server_error', 'message': 'The model response ended without a completion event.',
            }))
            return
        if message:
            message = {**message, 'status': 'completed', 'content': [
                {'type': 'output_text', 'text': ''.join(text), 'annotations': []},
            ]}
            yield self.event('response.output_text.done', item_id=message['id'], output_index=output_index,
                             content_index=0, text=''.join(text))
            yield self.event('response.output_item.done', output_index=output_index, item=message)
            self.output.append(message)
        if thinking:
            for event in self.reasoning_events(reasoning_field, thinking):
                yield event
        if finish != 'length':
            for call in calls.values():
                kind = 'function_call'
                field, value = 'arguments', call['arguments']
                if call['name'] in self.custom_names:
                    try:
                        value = json.loads(value)['input']
                    except (TypeError, ValueError, KeyError):
                        value = ''
                    kind, field = 'custom_tool_call', 'input'
                item = {'type': kind, 'id': 'fc_' + uuid4().hex, 'name': call['name'],
                        'call_id': call['id'] or 'call_' + uuid4().hex, field: value, 'status': 'completed'}
                yield self.event('response.output_item.added', output_index=len(self.output),
                                 item={**item, field: '', 'status': 'in_progress'})
                yield self.event('response.output_item.done', output_index=len(self.output), item=item)
                self.output.append(item)
        info = {}
        if usage and 'prompt_tokens' in usage and 'completion_tokens' in usage:
            info['usage'] = {
                'input_tokens': usage['prompt_tokens'], 'output_tokens': usage['completion_tokens'],
                'total_tokens': usage.get('total_tokens', usage['prompt_tokens'] + usage['completion_tokens']),
                'input_tokens_details': {'cached_tokens': (usage.get('prompt_tokens_details') or {}).get('cached_tokens', 0)},
                'output_tokens_details': {'reasoning_tokens': (usage.get('completion_tokens_details') or {}).get('reasoning_tokens', 0)},
            }
        status = 'incomplete' if finish == 'length' else 'completed'
        if status == 'incomplete':
            info['incomplete_details'] = {'reason': 'max_output_tokens'}
        yield self.event('response.' + status, response=self.response(status, **info))


async def open_model_stream(client, provider, body, reasoning=None):
    headers = {'Authorization': 'Bearer ' + provider['api_key'], 'Accept-Encoding': 'identity',
               'Accept': 'text/event-stream'}
    if 'chat_completions_url' not in provider:
        return await client.send(client.build_request('POST', provider['responses_url'], json=body, headers=headers), stream=True)
    if reasoning is None:
        reasoning = ChatReasoning()
    request, custom_names = chat_request(body, provider['chat_template_kwargs'], reasoning)
    response = await client.send(client.build_request('POST', provider['chat_completions_url'], json=request, headers=headers), stream=True)
    if response.is_success and 'text/event-stream' in response.headers.get('content-type', '').lower():
        return ChatResponse(response, body['model'], custom_names, reasoning)
    return response

