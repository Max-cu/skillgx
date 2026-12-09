import asyncio
import json
from contextlib import closing
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from app.codex_metadata import MetadataStore
from app.codex_project_chat import ProjectChat, build_router
from app.codex_project_plan import ProjectPlan
from app.codex_projects import NewProject, Projects


def setup_chat(tmp_path):
    store = MetadataStore(tmp_path / 'portal.db')
    projects = Projects(store, tmp_path / 'projects')
    projects.initialize_local()
    chat = ProjectChat(projects, tmp_path / 'chat')
    chat.initialize_local()
    owner, member, outsider = (str(uuid4()) for _ in range(3))
    project = projects.create(owner, NewProject(name='设备选型'))['id']
    with closing(store.connect()) as db, db:
        db.execute('UPDATE project_members SET name=? WHERE project=? AND member=?', ('小袁', project, owner))
        db.execute('INSERT INTO project_members(project,member,name) VALUES (?,?,?)', (project, member, '小李'))
    return projects, chat, project, owner, member, outsider


def test_parallel_mentions_keep_requester_quote_and_files_in_project(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    other_project = projects.create(outsider, NewProject(name='另一个项目'))['id']
    app = FastAPI()
    app.state.project_chat = chat

    def authenticated(request: Request):
        return request.headers['x-test-user']

    app.include_router(build_router(authenticated))
    route = f'/api/v1/codex/projects/{project}/chat'
    entries = [str(uuid4()) for _ in range(4)]
    access = {'x-test-user': owner}
    colleague = {'x-test-user': member}
    with TestClient(app) as client:
        assert client.post(route, data={'message_id': entries[0], 'text': '先确认方案A'}, headers=access).status_code == 201
        assert chat.pending() == []
        assert client.post(route, data={'message_id': entries[1], 'text': '写报告', 'mention_codex': 'true',
                                       'reply_to': entries[0], 'author': '另一个人'},
                           files={'files': ('report.txt', b'attachment')}, headers=access).status_code == 201
        assert client.post(route, data={'message_id': entries[1], 'text': '写报告', 'mention_codex': 'true'},
                           headers=access).status_code == 201
        assert client.post(route, data={'message_id': entries[2], 'text': '总结方案', 'mention_codex': 'true'},
                           headers=colleague).status_code == 201
        assert len(chat.pending()) == 2
        assert client.get(route, headers={'x-test-user': outsider}).status_code == 404
        assert client.get(route + '/events', headers={'x-test-user': outsider}).status_code == 404
        assert client.post(f'/api/v1/codex/projects/{other_project}/chat', data={'message_id': entries[3],
                           'text': '引用别人项目的消息', 'reply_to': entries[0]},
                           headers={'x-test-user': outsider}).status_code == 404

        async def run_both():
            both_active = asyncio.Event()
            observed = {}

            async def engine(actor, prompt, files):
                context = json.loads(prompt.split('\n', 1)[1])
                observed[actor] = (context, files)
                if len(observed) == 2:
                    both_active.set()
                await asyncio.wait_for(both_active.wait(), 3)
                return '回答 ' + context['requestedBy'], [('输出.txt', b'project result')] if actor == owner else []

            await asyncio.gather(*(chat.execute(engine, key, job) for key, job, _ in chat.pending()))
            return observed

        observed = asyncio.run(run_both())
        assert observed[owner][0]['requestedBy'] == '小袁'
        assert observed[owner][0]['quoted'] == [{'author': '小袁', 'text': '先确认方案A'}]
        assert observed[owner][1] == {'/workspace/inputs/1/report.txt': b'attachment'}
        assert observed[member][0]['requestedBy'] == '小李'
        assert observed[member][1] == {}
        snapshot = client.get(route, headers=colleague).json()
        replies = {entry['replyTo']: entry for entry in snapshot['messages'] if entry['kind'] == 'codex'}
        assert replies[entries[1]]['text'] == '回答 小袁'
        assert replies[entries[2]]['text'] == '回答 小李'
        file = replies[entries[1]]['files'][0]
        file_route = f"{route}/files/{file['id']}"
        assert client.get(file_route, headers=colleague).content == b'project result'
        assert projects.read(project, member)['unreadChat'] == 4
        assert client.put(route + '/read', json={'through': snapshot['cursor']}, headers=colleague).status_code == 204
        assert projects.read(project, member)['unreadChat'] == 0
        assert projects.read(project, owner)['unreadChat'] == 3

        with closing(chat.store.connect()) as db, db:
            db.execute('DELETE FROM project_members WHERE project=? AND member=?', (project, member))
        assert client.get(route, headers=colleague).status_code == 404
        assert client.get(file_route, headers=colleague).status_code == 404
        assert client.put(route + '/read', json={'through': snapshot['cursor']}, headers=colleague).status_code == 404
        assert client.get(file_route, headers=access).content == b'project result'


def test_codex_activity_replays_before_completion_without_extra_unread(tmp_path):
    projects, chat, project, owner, member, _ = setup_chat(tmp_path)
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    job = chat.post(project, owner, str(uuid4()), '请整理一下本周材料', None, True, [], [])

    async def engine(actor, prompt, files, tool, report):
        page = chat.list_messages(project, member)
        assert page['messages'][-1]['activity'] == 'starting'
        unread = projects.read(project, member)['unreadChat']
        for activity in ('thinking', 'reading_plan', 'answering'):
            await report(activity)
            stream = chat.stream(project, member, page['cursor'])
            try:
                page = json.loads(await asyncio.wait_for(anext(stream), 2))
            finally:
                await stream.aclose()
            entry, = page['messages']
            assert entry['id'] == job and entry['activity'] == activity
            assert projects.read(project, member)['unreadChat'] == unread
            await report(activity)
            assert chat.list_messages(project, member, after=page['cursor'])['messages'] == []
        for draft in ('已整', '已整理'):
            await report('answering', draft)
            page = chat.list_messages(project, member, after=page['cursor'])
            entry, = page['messages']
            assert entry['text'] == draft and entry['status'] == 'running' and entry['activity'] == 'answering'
            assert projects.read(project, member)['unreadChat'] == unread
        await report('finishing')
        assert chat.list_messages(project, member)['messages'][-1]['text'] == '已整理'
        return '已整理', []

    asyncio.run(chat.execute(engine, project, job, plan))
    answer = chat.list_messages(project, member)['messages'][-1]
    assert answer['status'] == 'completed' and answer['text'] == '已整理' and 'activity' not in answer


def test_codex_posts_a_real_project_mention_and_retries_do_not_duplicate_it(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    job = chat.post(project, owner, str(uuid4()), '帮我提醒小李推进项目汇报', None, True, [], [])
    payload = {'member_ids': [member], 'text': '请推进项目汇报。'}

    async def engine(actor, prompt, files, tool, report):
        assert 'project_chat_mention' in prompt
        result = await tool('project_plan_lookup', {})
        assert any(person['id'] == member for person in result['members'])
        with pytest.raises(HTTPException) as wrong_project:
            await tool('project_chat_mention', {**payload, 'member_ids': [outsider]})
        assert wrong_project.value.status_code == 422
        delivery = await tool('project_chat_mention', payload)
        retried = await tool('project_chat_mention', json.dumps(payload))
        assert retried['alreadySent'] and retried['messageId'] == delivery['messageId']
        return '已在项目里提醒小李。', []

    asyncio.run(chat.execute(engine, project, job, plan))
    page = chat.list_messages(project, member)
    reminder, = [entry for entry in page['messages'] if entry['mentions']]
    assert reminder['author'] == 'Codex' and reminder['replyTo'] is None
    assert reminder['text'] == '**@小李**\n\n请推进项目汇报。'
    assert reminder['mentions'] == [{'id': member, 'name': '小李'}]
    assert projects.read(project, member)['unreadMentions'] == 1
    assert projects.read(project, owner)['unreadMentions'] == 0
    chat.mark_read(project, member, page['cursor'])
    assert projects.read(project, member)['unreadMentions'] == 0
    with pytest.raises(HTTPException) as stale:
        chat.mention(project, owner, job, str(uuid4()), payload)
    assert stale.value.status_code == 409


def test_chat_pagination_and_replay_include_updates_to_old_messages(tmp_path):
    _, chat, project, owner, member, _ = setup_chat(tmp_path)
    first = str(uuid4())
    job = chat.post(project, owner, first, '处理文件', None, True, [], [])
    for index in range(45):
        chat.post(project, member, str(uuid4()), f'消息 {index}', None, False, [], [])
    latest = chat.list_messages(project, owner)
    assert len(latest['messages']) == 40
    assert latest['olderBefore'] == latest['messages'][0]['seq']
    older = chat.list_messages(project, owner, before=latest['olderBefore'])
    assert older['messages'][0]['id'] == first
    lease = chat.claim(project, job)
    chat.finish(project, job, lease, 'completed', '已处理')
    changes = chat.list_messages(project, owner, after=latest['cursor'])
    assert [entry['id'] for entry in changes['messages']] == [job]
    assert changes['messages'][0]['replyTo'] == first
    assert changes['messages'][0]['status'] == 'completed'


def test_member_mentions_are_validated_and_counted_for_the_recipient(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    app = FastAPI()
    app.state.project_chat = chat

    def authenticated() -> str:
        return owner

    app.include_router(build_router(authenticated))
    url = f'/api/v1/codex/projects/{project}/chat'
    key = str(uuid4())
    with TestClient(app) as client:
        assert client.post(url, data={'message_id': key, 'text': '跨项目提及',
                                     'member_mentions': outsider}).status_code == 422
        assert client.get(url).json()['messages'] == []
        response = client.post(url, data={'message_id': key, 'text': '请确认',
                                          'member_mentions': [member, member]})
        assert response.status_code == 201
        snapshot = client.get(url).json()
        assert snapshot['messages'][0]['mentions'] == [{'id': member, 'name': '小李'}]
    assert projects.list(member)[0]['unreadMentions'] == 1
    assert projects.read(project, owner)['unreadMentions'] == 0
    chat.mark_read(project, member, snapshot['cursor'])
    assert projects.read(project, member)['unreadMentions'] == 0


def test_reactions_and_deletion_preserve_other_members_replies(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    app = FastAPI()
    app.state.project_chat = chat

    def authenticated(request: Request):
        return request.headers['x-test-user']

    app.include_router(build_router(authenticated))
    route = f'/api/v1/codex/projects/{project}/chat'
    owner_headers, member_headers, outsider_headers = ({'x-test-user': user} for user in (owner, member, outsider))
    message, reply = str(uuid4()), str(uuid4())
    with TestClient(app) as client:
        assert client.post(route, data={'message_id': message, 'text': '旧消息', 'mention_codex': 'true'},
                           files={'files': ('photo.png', b'example')}, headers=owner_headers).status_code == 201
        assert client.post(route, data={'message_id': reply, 'text': '同事的回复', 'reply_to': message},
                           headers=member_headers).status_code == 201
        _, job, _ = chat.pending()[0]
        lease = chat.claim(project, job)
        entry = f'{route}/messages/{message}'
        like = entry + '/like?liked=true'
        assert client.put(like, headers=outsider_headers).status_code == 404
        assert client.put(like, headers=member_headers).json()['likeCount'] == 1
        assert client.put(like, headers=member_headers).json()['likeCount'] == 1
        owner_message = client.get(route, headers=owner_headers).json()['messages'][0]
        assert owner_message['likeCount'] == 1 and not owner_message['liked']
        assert client.put(entry + '/like?liked=false', headers=member_headers).json()['likeCount'] == 0
        assert client.delete(entry, headers=member_headers).status_code == 403
        file_url = f"{route}/files/{owner_message['files'][0]['id']}"
        assert client.get(file_url, headers=member_headers).status_code == 200
        assert client.delete(entry, headers=owner_headers).status_code == 204
        assert client.delete(entry, headers=owner_headers).status_code == 204
        assert not chat.renew(project, job, lease)
        assert client.get(file_url, headers=member_headers).status_code == 404
        assert client.put(like, headers=member_headers).status_code == 404
        entries = {row['id']:row for row in client.get(route, headers=member_headers).json()['messages']}
        assert entries[message]['status'] == entries[job]['status'] == 'deleted'
        assert entries[message]['text'] == '' and not entries[message]['files']
        assert entries[reply]['quote']['deleted'] and entries[reply]['text'] == '同事的回复'
