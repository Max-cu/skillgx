import asyncio
import tarfile
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from app.codex_app_server import TurnActivity
from app.codex_artifacts import ArtifactIndex, select_deliveries, delivery_policy
from app.codex_deliveries import Deliveries
from app.codex_history import message
from app.codex_metadata import MetadataStore
from app.codex_web import Prompt, SteerPrompt, prepare_inputs, prepare_steer


def turn(number):
    return f'01935700-{number:04x}-7000-8000-000000000001'


@pytest.fixture
def state(tmp_path):
    store = MetadataStore(tmp_path / 'codex.db')
    deliveries = Deliveries(store, tmp_path / 'deliveries')
    deliveries.initialize()
    index = ArtifactIndex(store)
    index.initialize()
    history = SimpleNamespace(read=lambda *args: None, file_bytes=lambda *args: None)
    return SimpleNamespace(deliveries=deliveries, artifact_index=index, history=history)


def seed_analysis(state, account, thread):
    original = state.deliveries.upload(account, '岗位计划表.xlsx', b'original workbook')
    state.deliveries.attach(account, thread, turn(1), [original['path']])
    report, = state.deliveries.publish(account, thread, turn(1), [('/workspace/岗位分析.md', b'previous report')])
    return original, report


def test_short_excel_follow_up_reopens_source_and_previous_report(state):
    thread = str(uuid4())
    original, report = seed_analysis(state, 'account-a', thread)
    state.artifact_index.save_attachments('account-a', thread, turn(2), [], '谢谢')
    inputs, context, added, references = prepare_inputs(state, 'account-a', Prompt(text='给我 Excel', thread_id=thread))
    assert inputs == {original['path']: b'original workbook', '/workspace/inputs/2/岗位分析.md': b'previous report'}
    assert original['path'] in context and '/workspace/inputs/2/岗位分析.md' in context
    assert not added and references == [original['path'], report['path']]
    baseline = {path: (len(data), 1) for path, data in inputs.items()}
    outputs = select_deliveries(baseline, {**baseline, '/workspace/岗位筛选.xlsx': (180, 2)}, delivery_policy('生成 Excel 文件'))
    assert [item['name'] for item in outputs] == ['岗位筛选.xlsx']


def test_new_upload_replaces_file_context_and_other_threads_stay_isolated(state):
    thread, other_thread = str(uuid4()), str(uuid4())
    original, report = seed_analysis(state, 'account-a', thread)
    newest = state.deliveries.upload('account-a', '新版名单.xlsx', b'new list')
    request = Prompt(text='看看这份', thread_id=thread, attachments=[newest['path']])
    assert prepare_inputs(state, 'account-a', request)[0] == {newest['path']: b'new list'}
    state.deliveries.attach('account-a', thread, turn(2), [newest['path']])
    assert prepare_inputs(state, 'account-a', Prompt(text='给我 Excel', thread_id=thread))[0] == {newest['path']: b'new list'}
    assert not prepare_inputs(state, 'account-a', Prompt(text='给我 Excel', thread_id=other_thread))[0]
    assert not prepare_inputs(state, 'account-b', Prompt(text='给我 Excel', thread_id=thread))[0]
    with pytest.raises(HTTPException) as forbidden:
        prepare_inputs(state, 'account-a', Prompt(text='给我 Excel', thread_id=other_thread, file_references=[report['path']]))
    assert forbidden.value.status_code == 409


def test_explicit_reference_is_the_new_source_and_reuses_only_active_files(state):
    thread = str(uuid4())
    original, report = seed_analysis(state, 'account-a', thread)
    selected = Prompt(text='继续这份', thread_id=thread, file_references=[report['path']])
    assert prepare_inputs(state, 'account-a', selected)[0] == {'/workspace/inputs/1/岗位分析.md': b'previous report'}
    state.deliveries.attach('account-a', thread, turn(2), [report['path']], role='selected')
    follow_up = Prompt(text='整理成表', thread_id=thread)
    assert prepare_inputs(state, 'account-a', follow_up)[0] == {'/workspace/inputs/1/岗位分析.md': b'previous report'}
    with closing(state.deliveries.connect()) as db, db:
        db.execute("UPDATE delivery_files SET expires=0 WHERE kind='output'")
    inputs, context, _, _ = prepare_inputs(state, 'account-a', follow_up)
    assert not inputs and '岗位分析.md（已过期）' in context


def test_steer_stages_a_new_upload_and_an_explicit_reference(state):
    thread = str(uuid4())
    source, report = seed_analysis(state, 'account-a', thread)
    supplement = state.deliveries.upload('account-a', '补充.xlsx', b'supplement')
    runtime = SimpleNamespace(stage_live=AsyncMock())
    session = SimpleNamespace(runtime=runtime, sandbox=SimpleNamespace(volume='account-a'))
    prompt = SteerPrompt(job_id=uuid4(), text='基于这两份继续',
                         attachments=[supplement['path']], file_references=[report['path']])
    native, display, attachments = asyncio.run(prepare_steer(state, session, thread, prompt))
    folder, data = runtime.stage_live.await_args.args
    with tarfile.open(fileobj=data) as archive:
        assert {entry.name: archive.extractfile(entry).read() for entry in archive} == {
            '1-补充.xlsx': b'supplement', '2-岗位分析.md': b'previous report',
        }
    assert display == '基于这两份继续' and attachments == [supplement]
    assert f'/workspace/inputs/{folder}/1-补充.xlsx' in native
    assert f'/workspace/inputs/{folder}/2-岗位分析.md' in native
    assert source['path'] not in native
    assert select_deliveries({}, {f'/workspace/inputs/{folder}/1-补充.xlsx': (20, 1)}, None) == []


def test_steer_history_hides_native_attachment_instructions(state):
    thread = str(uuid4())
    steer_id = uuid4().hex
    state.artifact_index.save_attachments('account-a', thread, turn(1), [], '原请求')
    attachment = state.deliveries.upload('account-a', '补充.txt', b'content')
    update = {'itemId': steer_id, 'text': '补充文字', 'attachments': [attachment]}
    state.artifact_index.save_steer('account-a', thread, turn(1), update)
    assert state.artifact_index.attachments('account-a', thread)[turn(1)]['steers'][steer_id] == update
    parsed = message({'item': {'id': 'user', 'type': 'UserMessage', 'content': [
        {'text': f'[SkillGX 补充指令 {steer_id}]\n补充文字\n\n以下为本轮补充资料。\n/workspace/inputs/steer-path'},
    ]}, 'turn_id': turn(1)})
    assert parsed[1]['steerId'] == steer_id
    assert parsed[1]['content'] == [{'type': 'text', 'text': '补充文字'}]


def test_activity_stays_on_running_tool_when_an_answer_ends():
    state = TurnActivity()
    assert state.update('item/started', {'item': {'id': 'command', 'type': 'commandExecution'}}) == 'running_command'
    assert state.update('item/agentMessage/delta', {'itemId': 'answer', 'delta': '正在验证'}) == 'answering'
    assert state.update('item/completed', {'item': {'id': 'answer', 'type': 'agentMessage'}}) == 'running_command'
    assert state.update('item/started', {'item': {'id': 'fetch', 'type': 'webFetch'}}) == 'reading_web'
    assert state.update('item/completed', {'item': {'id': 'fetch', 'type': 'webFetch'}}) == 'running_command'
    assert state.update('turn/completed', {}) == 'thinking'
