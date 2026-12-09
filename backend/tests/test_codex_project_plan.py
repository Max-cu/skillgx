import asyncio
import json
from contextlib import closing
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from app.codex_project_plan import ItemEdit, NewItem, PlanCreate, ProjectPlan, build_router
from app.codex_projects import NewProject
from test_codex_project_chat import setup_chat


def test_optional_columns_are_personal_and_attachments_save_with_item(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    app = FastAPI()
    app.state.project_plan = plan
    app.state.project_chat = chat

    def user(request: Request):
        return request.headers['x-test-user']

    app.include_router(build_router(user))
    url = f'/api/v1/codex/projects/{project}/plan'
    owner_headers = {'x-test-user': owner}
    member_headers = {'x-test-user': member}
    with TestClient(app) as client:
        default_columns = {'columns': ['status', 'assignee', 'priority', 'tags']}
        assert client.get(f'{url}/view', headers=owner_headers).json() == default_columns
        assert client.put(f'{url}/view', headers={'x-test-user': outsider}, json={'columns': ['due']}).status_code == 404
        assert client.put(f'{url}/view', headers=owner_headers, json={'columns': ['title']}).status_code == 422
        with closing(plan.store.connect()) as db, db:
            db.execute('INSERT INTO project_plan_views VALUES (?,?,?)', (project, owner, '["due"]'))
        assert client.get(f'{url}/view', headers=owner_headers).json() == {'columns': [*default_columns['columns'], 'due']}
        visible = {'columns': ['status', 'files', 'start', 'due']}
        assert client.put(f'{url}/view', headers=owner_headers, json=visible).json() == visible
        assert client.get(f'{url}/view', headers=member_headers).json() == default_columns
        assert client.get(f'{url}/view', headers=owner_headers).json() == visible
        item = client.post(url, headers=owner_headers, json={'title': '图纸初审', 'start': '2026-12-02',
                                                           'due': '2026-12-05'}).raise_for_status().json()
        route = f"{url}/{item['id']}"
        assert client.patch(route, headers=owner_headers, json={'start': '2026-12-06', 'revision': 1}).status_code == 422
        assert client.put(f'{url}/view', headers=owner_headers, json={'columns': []}).json() == {'columns': []}
        assert client.get(f'{url}/view', headers=owner_headers).json() == {'columns': []}
        assert client.get(route, headers=member_headers).json()['start'] == '2026-12-02'
        upload = {'files': ('design.txt', b'actual attachment')}
        assert client.post(f'{route}/attachments', headers=member_headers, data={'revision': '1'}, files=upload).status_code == 403
        assert client.post(f'{route}/attachments', headers=owner_headers, data={'revision': '2'}, files=upload).status_code == 409
        assert projects.read(project, owner)['files'] == []
        saved = client.post(f'{route}/attachments', headers=owner_headers, data={'revision': '1'}, files=upload).raise_for_status().json()
        file = saved['files'][0]
        assert saved['item']['files'] == [file['id']]
        assert projects.file_path(project, file['id']).read_bytes() == b'actual attachment'
        assert projects.read(project, member)['files'][0]['id'] == file['id']


def test_shared_plan_api_access_conflicts_and_assignment_notifications(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    app = FastAPI()
    app.state.project_plan = plan
    app.state.project_chat = chat

    def user(request: Request):
        return request.headers['x-test-user']

    app.include_router(build_router(user))
    url = f'/api/v1/codex/projects/{project}/plan'
    with TestClient(app) as client:
        creator = {'x-test-user': owner}
        assignee = {'x-test-user': member}
        stranger = {'x-test-user': outsider}
        assert client.get(url, headers=stranger).status_code == 404
        assert client.post(url, json={'title': '跨项目', 'assignee': outsider}, headers=creator).status_code == 422
        assert client.post(url, json={'title': '无权关联', 'files': [str(uuid4())]}, headers=creator).status_code == 422
        default = client.post(url, json={'title': '默认优先级'}, headers=creator).raise_for_status().json()
        assert default['priority'] is None
        default_route = f"{url}/{default['id']}"
        urgent = client.patch(default_route, json={'priority': 'urgent', 'revision': 1}, headers=creator).raise_for_status().json()
        assert urgent['priority'] == 'urgent'
        cleared = client.patch(default_route, json={'priority': None, 'revision': 2}, headers=creator).raise_for_status().json()
        assert cleared['priority'] is None
        assert client.delete(default_route + '?revision=3', headers=creator).status_code == 204
        item = client.post(url, json={'title': '图纸初审', 'assignee': member, 'priority': 'high',
                                     'due': '2026-12-04', 'tags': ['校验']}, headers=creator).raise_for_status().json()
        route = f"{url}/{item['id']}"
        assert client.get(route, headers=assignee).json()['canMove'] is True
        assert client.patch(route, json={'title': '覆盖标题', 'revision': 1}, headers=assignee).status_code == 403
        assert client.patch(route, json={'status': 'doing', 'revision': 1}, headers=assignee).json()['status'] == 'doing'
        assert client.patch(route, json={'priority': 'low', 'revision': 1}, headers=creator).status_code == 409
        assert client.post(route + '/comments', json={'text': '初审完成'}, headers=assignee).status_code == 201
        assert client.post(route + '/comments', json={'text': '无权评论'}, headers=stranger).status_code == 404
        detail = client.get(route, headers=creator).raise_for_status().json()
        assert detail['comments'][0]['text'] == '初审完成'
        assert detail['activity'][0]['changes'] == {'status': ['wait', 'doing']}
        notices = chat.list_messages(project, owner)['messages']
        assert [entry['planItem'] for entry in notices] == [item['id']]
        assert [entry['mentions'][0]['id'] for entry in notices] == [member]
        assert projects.read(project, member)['unreadMentions'] == 1
        assert client.delete(route + '?revision=2', headers=assignee).status_code == 403
        assert client.delete(route + '?revision=2', headers=creator).status_code == 204
        assert client.get(route, headers=creator).status_code == 404


def test_multiple_assignees_and_atomic_new_item_upload(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    second = str(uuid4())
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    with closing(plan.store.connect()) as db, db:
        db.execute('INSERT INTO project_members(project,member,name) VALUES (?,?,?)', (project, second, '王工'))
    app = FastAPI()
    app.state.project_plan = plan
    app.state.project_chat = chat

    def user(request: Request):
        return request.headers['x-test-user']

    app.include_router(build_router(user))
    url = f'/api/v1/codex/projects/{project}/plan'
    creator = {'x-test-user': owner}
    with TestClient(app) as client:
        legacy = client.post(url, headers=creator, json={'title': '原有待办', 'assignee': member}).raise_for_status().json()
        route = f"{url}/{legacy['id']}"
        assert legacy['assignees'] == [member]
        updated = client.patch(route, headers=creator, json={'revision': 1, 'assignees': [member, second, second]}).raise_for_status().json()
        assert updated['assignees'] == [member, second]
        assert updated['assignee'] == member
        second_headers = {'x-test-user': second}
        assert client.patch(route, headers=second_headers, json={'revision': 2, 'title': '无权编辑'}).status_code == 403
        assert client.patch(route, headers=second_headers, json={'revision': 2, 'status': 'doing'}).status_code == 200
        assert client.patch(route, headers=creator, json={'revision': 3, 'assignees': [outsider]}).status_code == 422
        assert client.patch(route, headers=creator, json={'revision': 3, 'assignees': []}).json()['assignees'] == []
        assert not client.get(route, headers=second_headers).json()['canMove']
        assert [entry['mentions'][0]['id'] for entry in chat.list_messages(project, owner)['messages']] == [member, second]

        upload = {'files': ('sample.txt', b'plan payload')}
        payload = {'title': '新子待办', 'parentId': str(uuid4()), 'assignees': [member, second]}
        assert client.post(url + '/with-uploads', headers=creator, data={'item': json.dumps(payload)}, files=upload).status_code == 404
        assert projects.read(project, owner)['files'] == []
        payload['parentId'] = legacy['id']
        result = client.post(url + '/with-uploads', headers=creator, data={'item': json.dumps(payload)}, files=upload).raise_for_status().json()
        assert result['item']['assignees'] == [member, second]
        assert result['item']['files'] == [result['files'][0]['id']]
        assert client.get(route, headers=creator).json()['children'][0]['id'] == result['item']['id']


def test_codex_plan_tool_atomic_batch_retries_and_job_scope(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    other = projects.create(outsider, NewProject(name='另一个项目'))['id']
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    job = chat.post(project, owner, str(uuid4()), '把图纸初审和数据校验分给小李', None, True, [], [])

    async def engine(actor, prompt, files, tool, progress):
        assert actor == owner
        keys = await tool('project_plan_lookup', {})
        assert {entry['id'] for entry in keys['members']} == {owner, member}
        with pytest.raises(HTTPException) as error:
            plan.change(project, owner, 'create', PlanCreate(items=[NewItem(title='合法'), NewItem(title='无权分派', assignee=outsider)]))
        assert error.value.status_code == 422 and plan.list(project, owner) == []
        args = {'title': '图纸初审', 'assignee': member, 'tags': '["审查"]'}
        result = await tool('project_plan_create', args)
        retry = await tool('project_plan_create', args)
        assert result == retry and len(result['items']) == 1
        await tool('project_plan_create', {'title': '数据校验', 'assignee': member})
        item = result['items'][0]
        assert item['createdByBot']
        await tool('project_plan_update', {'item_id': item['id'], 'revision': 1, 'status': 'doing'})
        with pytest.raises(HTTPException) as error:
            await tool('project_plan_lookup', {'project': other})
        assert error.value.status_code == 422
        return '已分派', []

    asyncio.run(chat.execute(engine, project, job, plan))
    assert len(plan.list(project, member)) == 2 and plan.list(other, outsider) == []
    messages = chat.list_messages(project, member)['messages']
    response = next(entry for entry in messages if entry['id'] == job)
    assert response['status'] == 'completed' and response['text'].count('skillgx-plan:') == 2
    assert len([entry for entry in messages if entry['kind'] == 'plan']) == 2
    with pytest.raises(HTTPException) as error:
        plan.tools(project, owner, job, 'expired', 'project_plan_create', {'title': '外部写入'})
    assert error.value.status_code == 409


def test_quoted_assignment_question_reads_current_names_without_starting_codex(tmp_path):
    projects, chat, project, owner, member, outsider = setup_chat(tmp_path)
    second, third = str(uuid4()), str(uuid4())
    plan = ProjectPlan(projects, chat)
    plan.initialize_local()
    with closing(plan.store.connect()) as db, db:
        db.executemany('INSERT INTO project_members(project,member,name) VALUES (?,?,?)',
                       [(project, second, '小张'), (project, third, '小王')])
    item = plan.change(project, owner, 'create', PlanCreate(items=[NewItem(title='结果汇总', assignee=member)]))['items'][0]
    question = str(uuid4())
    chat.post(project, owner, question, '现在是谁在负责结果汇总', None, False, [], [])
    job = chat.post(project, owner, str(uuid4()), '1', question, True, [], [])
    plan.change(project, owner, 'update', (item['id'], ItemEdit(revision=1, title='结果汇总的', assignees=[member, second, third])))

    async def engine(*args):
        pytest.fail('A matching assignment question should read the plan directly')

    asyncio.run(chat.execute(engine, project, job, plan))
    reply = next(entry for entry in chat.list_messages(project, owner)['messages'] if entry['id'] == job)
    assert reply['status'] == 'completed'
    assert '小李、小张、小王（共 3 人）' in reply['text']
    assert f'[结果汇总的](skillgx-plan:{item["id"]})' in reply['text']
    with pytest.raises(HTTPException) as error:
        plan.assignment_reply(project, outsider, '现在是谁在负责结果汇总')
    assert error.value.status_code == 404
    plan.change(project, owner, 'create', PlanCreate(items=[NewItem(title='结果汇总复核')]))
    assert '匹配到 2 条待办' in plan.assignment_reply(project, owner, '结果汇总的处理人是谁？')
    assert plan.assignment_reply(project, owner, '谁负责结果汇总？帮我再加一个人') is None
