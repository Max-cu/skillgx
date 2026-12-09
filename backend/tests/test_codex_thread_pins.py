import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from app.codex_artifacts import ArtifactIndex
from app.codex_history import History
from app.codex_metadata import MetadataStore
from app.codex_web import app, current_user_id, WORKSPACE_PREFIX, workspace_suffix


class ThreadPinsTest(unittest.TestCase):
    def test_pin_an_older_thread_and_keep_pagination_and_ownership(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            index = ArtifactIndex(MetadataStore(root / 'portal.db'))
            index.initialize()
            volume = WORKSPACE_PREFIX + workspace_suffix('owner')
            day = root / volume / '_data/.codex-runtime/sessions/2026/12/07'
            day.mkdir(parents=True)
            older, recent = (str(uuid4()) for _ in range(2))
            for thread_id, stamp in [(older, 1_700_000_001), (recent, 1_700_000_002)]:
                rollout = day / f'rollout-2026-12-07T00-00-01-{thread_id}.jsonl'
                events = [{'type': 'session_meta', 'payload': {'id': thread_id}},
                          {'type': 'event_msg', 'payload': {'type': 'item_completed', 'turn_id': 'turn',
                            'item': {'type': 'UserMessage', 'id': 'user', 'content': [{'text': '报告'}]}}}]
                rollout.write_text('\n'.join(json.dumps(event) for event in events) + '\n', encoding='utf-8')
                os.utime(rollout, (stamp, stamp))
            index.save_title(volume, older, '旧对话')
            app.state.artifact_index = index
            app.state.history = History(root)
            app.state.archive_lock = asyncio.Lock()
            app.state.title_tasks = {}
            identity = 'owner'
            app.dependency_overrides[current_user_id] = lambda: identity
            try:
                client = TestClient(app)
                route = '/api/v1/codex/threads'
                pin = route + '/' + older + '/pin'
                self.assertEqual(client.patch(pin, json={'pinned': True}).json(), {'id': older, 'pinned': True})
                page = client.get(route, params={'limit': 1}).raise_for_status().json()
                self.assertEqual([entry['id'] for entry in page['threads']], [recent])
                self.assertEqual([(entry['id'], entry['name']) for entry in page['pinned']], [(older, '旧对话')])
                second = client.get(route, params={'limit': 1, 'before': page['olderBefore']}).raise_for_status().json()
                self.assertEqual([entry['id'] for entry in second['threads']], [older])
                identity = 'other-account'
                self.assertEqual(client.patch(pin, json={'pinned': False}).status_code, 404)
                self.assertEqual(client.get(route, params={'limit': 1}).json()['pinned'], [])
                identity = 'owner'
                self.assertEqual(client.patch(pin, json={'pinned': False}).json()['pinned'], False)
                self.assertEqual(client.get(route, params={'limit': 1}).json()['pinned'], [])
                index.set_pin(volume, older, True)
                index.delete_thread(volume, older)
                self.assertEqual(index.pins(volume), [])
            finally:
                app.dependency_overrides.pop(current_user_id)
                client.close()

