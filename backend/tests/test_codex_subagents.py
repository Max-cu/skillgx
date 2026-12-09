import asyncio
import json
import unittest
from types import SimpleNamespace

import httpx

from app.codex_app_server import AssistantTextStream, Subagents, TurnActivity, visible_assistant_text
from app.codex_web import BrowserTurn, wait_for_subagents
from app.codex_web_fetch import AGENT_NAMESPACE, flatten_namespace_inputs, restore_namespace_events


class SubagentGatewayTest(unittest.IsolatedAsyncioTestCase):
    async def test_deepseek_stringified_tool_arguments_are_normalized_in_sse(self):
        spawn = {'type': 'function_call', 'name': 'multi_agent_v1__spawn_agent',
                 'arguments': json.dumps({'message': 'false', 'fork_context': 'false',
                                          'model': 'unconfigured-model', 'agent_type': 'explorer'})}
        wait = {'type': 'function_call', 'name': 'multi_agent_v1__wait_agent',
                'arguments': json.dumps({'targets': '["child-a", "child-b"]', 'timeout_ms': '360000'})}
        native = {'type': 'function_call', 'name': 'wait_agent', 'namespace': AGENT_NAMESPACE,
                  'arguments': json.dumps({'targets': ['child-a'], 'timeout_ms': 1000})}
        exec_call = {'type': 'function_call', 'name': 'exec_command', 'arguments': '{"command":"false"}'}
        frames = [{'type': 'response.output_item.done', 'item': spawn},
                  {'type': 'response.output_item.done', 'item': wait},
                  {'type': 'response.completed', 'response': {'output': [spawn, wait, native, exec_call]}}]
        raw = ''.join('data: ' + json.dumps(event) + '\n\n' for event in frames)
        stream = [json.loads(line.decode()[6:]) async for line in restore_namespace_events(httpx.Response(200, text=raw))
                  if line.startswith(b'data: ')]
        spawn_item, wait_item = [event['item'] for event in stream[:2]]
        self.assertEqual((spawn_item['namespace'], spawn_item['name']), (AGENT_NAMESPACE, 'spawn_agent'))
        self.assertEqual(json.loads(spawn_item['arguments']), {'message': 'false', 'fork_context': False})
        self.assertEqual((wait_item['namespace'], wait_item['name']), (AGENT_NAMESPACE, 'wait_agent'))
        self.assertEqual(json.loads(wait_item['arguments']), {'targets': ['child-a', 'child-b'], 'timeout_ms': 360000})
        self.assertEqual(stream[2]['response']['output'], [spawn_item, wait_item, native, exec_call])

    def test_tool_catalog_offers_only_inherited_model_for_children(self):
        params = {'type': 'object', 'properties': {key: {'type': 'string'}
                  for key in ('message', 'model', 'reasoning_effort', 'agent_type')}}
        body = {'tools': [{'type': 'namespace', 'name': AGENT_NAMESPACE,
                           'tools': [{'name': 'spawn_agent', 'parameters': params}]}]}
        flatten_namespace_inputs(body)
        properties = body['tools'][0]['parameters']['properties']
        self.assertEqual(set(properties), {'message'})
        self.assertEqual(properties['message']['type'], 'string')
        self.assertIn('short task brief', properties['message']['description'])


class SubagentActivityTest(unittest.TestCase):
    def test_child_commentary_is_only_exposed_when_the_child_finishes(self):
        agents = Subagents()
        agents.collaboration('root', {'tool': 'spawnAgent', 'senderThreadId': 'root', 'status': 'completed',
                                      'receiverThreadIds': ['child']})
        agents.child_event('child', 'turn/started', {'turn': {'id': 'turn'}})
        agents.child_event('child', 'item/completed', {'item': {'type': 'agentMessage', 'text': 'Working…'}})
        self.assertNotIn('result', agents.snapshot()[0])

        agents.child_event('child', 'item/completed', {'item': {'type': 'agentMessage', 'phase': 'final_answer',
                                                              'text': 'Done.'}})
        agents.child_event('child', 'turn/completed', {'turn': {'id': 'turn', 'status': 'completed'}})
        self.assertEqual(agents.snapshot()[0]['result'], 'Done.')
        self.assertEqual(agents.snapshot()[0]['status'], 'completed')

    def test_commands_and_reasoning_use_native_events_even_if_child_starts_early(self):
        agents = Subagents()
        agents.child_event('child', 'turn/started', {'turn': {'id': 'turn'}})
        agents.child_event('child', 'item/started', {'item': {'id': 'c', 'type': 'commandExecution',
                                                            'command': 'cat <<EOF\nreport body\nEOF'}})
        agents.collaboration('root', {'tool': 'spawnAgent', 'senderThreadId': 'root', 'status': 'completed',
                                      'receiverThreadIds': ['child'], 'prompt': 'a' * 2600})
        self.assertEqual(agents.snapshot()[0]['activity'], 'running_command')
        self.assertTrue(agents.snapshot()[0]['task'].endswith('…'))
        agents.child_event('child', 'item/completed', {'item': {'id': 'c', 'type': 'commandExecution',
                                                              'command': 'cat <<EOF\nreport body\nEOF', 'exitCode': 0}})
        agents.child_event('child', 'item/completed', {'item': {'id': 'r', 'type': 'reasoning',
                                                              'summary': ['Visible summary'], 'content': ['Private']}})
        agents.child_event('child', 'turn/completed', {'turn': {'id': 'turn', 'status': 'failed'},
                                                       'message': 'Request rejected'})
        recorded = agents.snapshot()[0]
        self.assertEqual([step['type'] for step in recorded['steps']], ['commandExecution', 'reasoning'])
        self.assertEqual(recorded['steps'][0]['command'], 'cat <<EOF…')
        self.assertNotIn('Private', repr(recorded))
        self.assertEqual(recorded['error'], 'Request rejected')
        self.assertNotIn('activity', recorded)

    def test_root_waiting_label_uses_native_wait_lifecycle(self):
        activity = TurnActivity()
        wait = {'item': {'id': 'wait', 'type': 'collabAgentToolCall', 'tool': 'wait'}}
        self.assertEqual(activity.update('item/started', wait), 'waiting_subagents')
        self.assertEqual(activity.update('item/completed', wait), 'thinking')


class SubagentFinishTest(unittest.IsolatedAsyncioTestCase):
    async def test_root_completion_waits_until_a_child_actually_finishes(self):
        native_done = {'method': 'turn/completed', 'params': {'turn': {'status': 'completed'}}}
        job = BrowserTurn('job', 'generate two reports', 'thread')
        job.subagents.collaboration('thread', {'tool': 'spawnAgent', 'status': 'completed', 'senderThreadId': 'thread',
                                               'receiverThreadIds': ['child']})
        driver = asyncio.get_running_loop().create_future()
        session = SimpleNamespace(driver=driver)
        pending = asyncio.create_task(wait_for_subagents(job, session, native_done))
        await asyncio.sleep(0)
        self.assertFalse(pending.done())
        self.assertEqual(job.activity, 'waiting_subagents')
        self.assertFalse(job.accepting_steer)
        job.subagents.child_event('child', 'turn/completed', {'turn': {'id': 'child-turn', 'status': 'completed'}})
        self.assertEqual(await asyncio.wait_for(pending, 1), native_done)
        self.assertEqual(job.subagents.agents['child']['status'], 'completed')

    async def test_stopping_the_job_also_ends_the_wait_for_children(self):
        native_done = {'method': 'turn/completed', 'params': {'turn': {'status': 'completed'}}}
        job = BrowserTurn('job', 'generate two reports', 'thread')
        job.subagents.collaboration('thread', {'tool': 'spawnAgent', 'status': 'completed', 'senderThreadId': 'thread',
                                               'receiverThreadIds': ['child']})
        session = SimpleNamespace(driver=asyncio.get_running_loop().create_future())
        pending = asyncio.create_task(wait_for_subagents(job, session, native_done))
        await asyncio.sleep(0)
        job.stop_requested = True
        job.subagents.changed.set()
        result = await asyncio.wait_for(pending, 1)
        self.assertEqual(result['params']['turn']['status'], 'interrupted')


class AssistantTextTest(unittest.TestCase):
    def test_control_blocks_are_hidden_even_when_the_tag_splits_across_deltas(self):
        stream = AssistantTextStream()
        parts = ['目前仍在等待。\n', chr(92), '<sub', 'agent_notification> {"fake":true}', '</｜DSML｜invoke>']
        self.assertEqual(''.join(stream.delta('reply', part) for part in parts).strip(), '目前仍在等待。')
        self.assertEqual(stream.complete('reply', ''.join(parts)), '目前仍在等待。')
        self.assertEqual(visible_assistant_text('<｜DSML｜invoke>secret'), '')
        self.assertEqual(visible_assistant_text('a < b'), 'a < b')
