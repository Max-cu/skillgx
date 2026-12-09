import json
import tempfile
import unittest
from unittest.mock import patch

from app.codex_app_server import make_model_catalog
from app.codex_artifacts import present_paths, select_deliveries
from app.codex_history import inspect_rollout
from app.codex_web import BrowserTurn, compact_history_command


class DeliveryReplayTest(unittest.IsolatedAsyncioTestCase):
    def test_explicit_paths_win_and_keep_delegated_outputs(self):
        files = {'/workspace/甲.docx': (42, 1), '/workspace/乙.docx': (43, 2),
                 '/workspace/skill/exports/draft.docx': (64, 3)}
        submitted = present_paths({'paths': ['甲.docx', '/workspace/乙.docx', '甲.docx']})
        result = select_deliveries({}, files, {'presented': submitted, 'formats': ['.docx'],
                                               'references': ['/workspace/skill/exports/draft.docx']})
        self.assertEqual([file['name'] for file in result], ['甲.docx', '乙.docx'])
        for path in ('/workspace/inputs/upload.docx', '/workspace/../etc/passwd', '/tmp/source', 'hello\nworld'):
            with self.assertRaises(ValueError):
                present_paths({'paths': [path]})

    def test_model_catalog_records_raw_limit_and_modalities(self):
        [entry] = make_model_catalog({'model': 'deepseek-v4.1-flash-1017', 'context_tokens': 1048576,
                                      'native_image_input': True})['models']
        self.assertEqual(entry['max_context_window'], 1048576)
        self.assertEqual(entry['effective_context_window_percent'], 95)
        self.assertEqual(entry['input_modalities'], ['text', 'image'])

    async def test_reconnect_after_raw_events_expire_includes_early_reply_and_delivery(self):
        with patch('app.codex_web.REPLAY_BYTES', 300):
            job = BrowserTurn('job', '生成报告', 'thread')
            job.turn_id = 'native-turn'
            job.publish('web/started', {'threadId': 'thread', 'turnId': 'native-turn'})
            job.publish('item/started', {'item': {'id': 'reply', 'type': 'agentMessage', 'phase': 'finalAnswer'}})
            job.publish('item/agentMessage/delta', {'itemId': 'reply', 'delta': '早期'})
            job.publish('item/agentMessage/delta', {'itemId': 'reply', 'delta': '回复'})
            job.publish('web/artifacts', {'files': [{'name': 'report.docx'}]})
            job.publish('web/turnSummary', {'summary': {'status': 'completed'}})
            job.publish('turn/completed', {'turn': {'status': 'completed'}})
            job.done = True
            events = [json.loads(line) async for line in job.stream(0)]
        [snapshot] = events
        self.assertEqual(snapshot['method'], 'web/replaySnapshot')
        self.assertEqual(snapshot['cursor'], job.cursor)
        replay = snapshot['params']['events']
        self.assertEqual(replay[1]['params']['item']['text'], '早期回复')
        self.assertTrue(any(event['method'] == 'web/artifacts' for event in replay))
        self.assertEqual(replay[-1]['method'], 'turn/completed')

    def test_history_pages_retains_latest_usage_and_hydrates_full_command(self):
        with tempfile.TemporaryFile() as stream:
            def write(kind, payload):
                stream.write((json.dumps({'type': kind, 'payload': payload}) + '\n').encode())
            write('session_meta', {'id': 'thread'})
            for turn_id in ('old', 'middle', 'latest'):
                write('event_msg', {'type': 'item_completed', 'turn_id': turn_id, 'item': {
                    'id': turn_id, 'type': 'UserMessage', 'content': [{'text': turn_id}]}})
                write('event_msg', {'type': 'item_completed', 'turn_id': turn_id, 'item': {
                    'id': 'command', 'type': 'CommandExecution', 'command': ['first line\nsecond line'], 'exit_code': 1,
                    'aggregated_output': '失败详情'}})
                write('event_msg', {'type': 'item_completed', 'turn_id': turn_id, 'item': {
                    'id': 'success', 'type': 'CommandExecution', 'command': ['ls'], 'exit_code': 0,
                    'aggregated_output': '成功详情'}})
            write('event_msg', {'type': 'token_count',
                                'info': {'model_context_window': 996147, 'last_token_usage': {'total_tokens': 130}}})
            stream.seek(0)
            page = inspect_rollout(stream, 'thread', limit=1, before='latest')
            self.assertEqual([turn['id'] for turn in page['turns']], ['middle'])
            self.assertEqual(page['olderBefore'], 'middle')
            self.assertEqual(page['contextUsage']['modelContextWindow'], 996147)
            stream.seek(0)
            command = inspect_rollout(stream, 'thread', only_turn='middle')['turns'][0]['items'][1]
            self.assertEqual(command['output'], '失败详情')
            self.assertTrue(compact_history_command(command)['detailsDeferred'])
            self.assertEqual(compact_history_command(command)['command'], 'first line…')
            self.assertNotIn('output', page['turns'][0]['items'][2])
            self.assertTrue(compact_history_command(page['turns'][0]['items'][2])['detailsDeferred'])
            stream.seek(0)
            detail = inspect_rollout(stream, 'thread', only_turn='middle', command_detail_id='success')
            self.assertEqual(detail['turns'][0]['items'][2]['output'], '成功详情')
