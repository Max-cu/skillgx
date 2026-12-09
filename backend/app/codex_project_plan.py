"""Shared project work items and Codex tools for the project that invoked them."""
from __future__ import annotations

import json
import logging
import re
from asyncio import to_thread
from contextlib import closing
from datetime import date
from hashlib import sha256
from typing import Annotated, Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, field_validator

from .codex_projects import required, timestamp, upload_content


Status = Literal['wait', 'doing', 'pause', 'done']
Priority = Literal['urgent', 'high', 'medium', 'low']
Tags = Annotated[list[Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=30)]], Field(max_length=8)]
FileIds = Annotated[list[UUID], Field(max_length=8)]
OptionalColumn = Literal['status', 'assignee', 'priority', 'tags', 'files', 'start', 'due']
DEFAULT_COLUMNS = ('status', 'assignee', 'priority', 'tags')
logger = logging.getLogger('uvicorn.error')
ASSIGNMENT_QUESTIONS = tuple(map(re.compile, (
    r'(?:请问[，, ]*)?(?:现在|目前)?(?:是)?谁(?:在)?负责\s*(?P<title>.+)',
    r'(?P<title>.+?)(?:的处理人是谁|(?:现在|目前)?(?:是|由)?谁(?:在)?负责|(?:分给|分派给)谁(?:了)?)',
)))


class Input(BaseModel):
    model_config = ConfigDict(extra='forbid')


class PlanFields(Input):
    assignee: UUID | None = Field(default=None, description='Legacy single project member ID. Prefer assignees.')
    assignees: Annotated[list[UUID], Field(max_length=100)] = Field(default_factory=list, description='Project member IDs from lookup. Use [] to clear the assignment. In Chinese, this role is 处理人.')
    due: date | None = Field(default=None, description='Deadline as YYYY-MM-DD.')
    start: date | None = Field(default=None, description='Start date as YYYY-MM-DD.')
    status: Status = 'wait'
    priority: Priority | None = Field(default=None, description='Leave unset unless the requester specifies a priority.')
    tags: Tags = Field(default_factory=list)
    files: FileIds = Field(default_factory=list)
    description: str = Field(default='', max_length=6000)

    @field_validator('priority', mode='before')
    @classmethod
    def legacy_empty_priority(cls, value):
        return None if value == 'none' else value


class NewItem(PlanFields):
    title: str = Field(min_length=1, max_length=160)
    parentId: UUID | None = Field(default=None, description='Existing item ID when creating a subtask.')


class PlanComment(Input):
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class ItemEdit(PlanFields):
    title: str = Field(default='', max_length=160)
    revision: int = Field(ge=1)


class PlanLookup(Input):
    query: str = Field(default='', max_length=160)


class PlanCreate(Input):
    items: list[NewItem] = Field(min_length=1, max_length=15)


class PlanUpdate(ItemEdit):
    item_id: UUID


class PlanView(Input):
    columns: list[OptionalColumn] = Field(default_factory=list, max_length=7)


TOOLS = {
    'project_plan_lookup': (PlanLookup, 'Read current project members, files and work items. Always call this before answering questions about the current plan. Each item’s assigneeNames lists all active assignees. Query narrows work items by title or tag.'),
    'project_plan_create': (NewItem, 'Create one shared project work item. Call once per requested item with fields like title, assignees and due at the top level. Resolve people by lookup, and clarify ambiguous or missing members before assigning.'),
    'project_plan_update': (PlanUpdate, 'Update an existing shared project work item. Use its ID and current revision from lookup. Send only the fields the requester asked to change.'),
}


def tool_specs():
    return [{'name': name, 'description': description, 'inputSchema': model.model_json_schema()}
            for name, (model, description) in TOOLS.items()]


def tool_arguments(arguments):
    if isinstance(arguments, str):
        arguments = json.loads(arguments)
    if not isinstance(arguments, dict):
        return arguments
    result = dict(arguments)
    for field in ('tags', 'files', 'assignees'):
        value = result.get(field)
        if isinstance(value, str):
            # Some model gateways serialize array-valued tool fields as text.
            value = value.strip()
            if value.startswith('['):
                result[field] = json.loads(value)
            else:
                result[field] = [part.strip() for part in re.split('[,，]', value) if part.strip()]
    return result


def plan_item_link(key, title):
    escaped = re.sub(r'[\\\[\]<>`*_]', lambda match: '\\' + match[0], ' '.join(title.split()))
    return f'[{escaped}](skillgx-plan:{key})'


class ProjectPlan:
    tables = ('project_plan_items', 'project_plan_comments', 'project_plan_calls', 'project_plan_views', 'project_plan_activity')
    schema = (
        '''CREATE TABLE IF NOT EXISTS codex.project_plan_items (
            project TEXT NOT NULL REFERENCES codex.projects(id) ON DELETE CASCADE, id TEXT NOT NULL,
            creator TEXT NOT NULL, assignee TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
            data TEXT NOT NULL, created BIGINT NOT NULL, updated BIGINT NOT NULL, revision INTEGER NOT NULL,
            archived INTEGER NOT NULL DEFAULT 0, created_by_bot INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (project,id))''',
        '''CREATE INDEX IF NOT EXISTS project_plan_visible
            ON codex.project_plan_items(project,archived,updated)''',
        '''CREATE TABLE IF NOT EXISTS codex.project_plan_comments (
            project TEXT NOT NULL, item TEXT NOT NULL, id TEXT NOT NULL, actor TEXT NOT NULL,
            author TEXT NOT NULL, text TEXT NOT NULL, mentions TEXT NOT NULL, created BIGINT NOT NULL, bot INTEGER NOT NULL,
            PRIMARY KEY (project,item,id),
            FOREIGN KEY (project,item) REFERENCES codex.project_plan_items(project,id) ON DELETE CASCADE)''',
        '''CREATE TABLE IF NOT EXISTS codex.project_plan_activity (
            project TEXT NOT NULL, item TEXT NOT NULL, revision INTEGER NOT NULL,
            author TEXT NOT NULL, data TEXT NOT NULL, created BIGINT NOT NULL, bot INTEGER NOT NULL,
            PRIMARY KEY (project,item,revision),
            FOREIGN KEY (project,item) REFERENCES codex.project_plan_items(project,id) ON DELETE CASCADE)''',
        '''CREATE TABLE IF NOT EXISTS codex.project_plan_calls (
            project TEXT NOT NULL, job TEXT NOT NULL, operation TEXT NOT NULL, result TEXT NOT NULL,
            PRIMARY KEY (project,job,operation),
            FOREIGN KEY (project,job) REFERENCES codex.project_chat_messages(project,id) ON DELETE CASCADE)''',
        '''CREATE TABLE IF NOT EXISTS codex.project_plan_views (
            project TEXT NOT NULL, member TEXT NOT NULL, visible_columns TEXT NOT NULL,
            PRIMARY KEY (project,member),
            FOREIGN KEY (project,member) REFERENCES codex.project_members(project,member) ON DELETE CASCADE)''',
    )
    item_columns = 'id,creator,assignee,title,status,data,created,updated,revision,created_by_bot'

    def __init__(self, projects, chat):
        self.projects = projects
        self.chat = chat
        self.store = projects.store

    def initialize_local(self):
        self.store.initialize(sql.replace('codex.', '') for sql in self.schema)

    def members(self, db, project):
        sql = '''SELECT m.member,m.name,a.subject FROM project_members m LEFT JOIN cas_accounts a
            ON a.user_id=m.member WHERE m.project=? ORDER BY m.name,m.member'''
        if not self.store.postgres:
            sql = 'SELECT member,name,NULL FROM project_members WHERE project=? ORDER BY name,member'
        return {key: {'id': key, 'name': name, 'username': username}
                for key, name, username in db.execute(sql, (project,))}

    @staticmethod
    def public_item(row, owner, actor, members):
        key, creator, assignee, title, status, data, created, updated, revision, bot = row
        fields = json.loads(data)
        fields.setdefault('start', None)
        fields.setdefault('parentId', None)
        assignees = fields.setdefault('assignees', [assignee] if assignee else [])
        former = [member for member in assignees if member not in members]
        if fields.get('priority') == 'none':
            fields['priority'] = None
        return {**fields, 'id': key, 'creator': creator, 'assignee': assignee, 'title': title,
                'status': status, 'createdAt': created, 'updatedAt': updated, 'revision': revision,
                'createdByBot': bool(bot), 'formerAssignee': bool(assignee and assignee in former), 'formerAssignees': former,
                'canEdit': actor in (owner, creator), 'canMove': actor in (owner, creator) or actor in assignees}

    def list_rows(self, db, project, owner, actor, members):
        rows = db.execute(f'''SELECT {self.item_columns} FROM project_plan_items
            WHERE project=? AND archived=0 ORDER BY updated DESC,id''', (project,))
        return [self.public_item(row, owner, actor, members) for row in rows]

    def find_item(self, db, project, key, owner, actor, members):
        row = db.execute(f'''SELECT {self.item_columns} FROM project_plan_items
            WHERE project=? AND id=? AND archived=0''', (project, key)).fetchone()
        if row is None:
            raise HTTPException(404, '找不到这条待办')
        return self.public_item(row, owner, actor, members)

    def list(self, project, actor):
        with closing(self.store.connect()) as db:
            owner, _, _, _ = self.projects.get(db, project, actor)
            return self.list_rows(db, project, owner, actor, self.members(db, project))

    def assignment_reply(self, project, actor, request):
        request = request.strip().rstrip('？?。！!').rstrip()
        match = next((found for pattern in ASSIGNMENT_QUESTIONS if (found := pattern.fullmatch(request))), None)
        if not match:
            return None
        title = match['title'].strip(' \t「」《》“”\"')
        if not title or len(title) > 160 or any(mark in title for mark in '，,？?。；;\n'):
            return None
        with closing(self.store.connect()) as db:
            owner, _, _, _ = self.projects.get(db, project, actor)
            members = self.members(db, project)
            items = self.list_rows(db, project, owner, actor, members)
        title = title.casefold()
        matches = [item for item in items if item['title'].casefold() == title]
        if not matches:
            matches = [item for item in items if item['title'].casefold().startswith(title)]
        if not matches:
            return None
        if len(matches) > 1:
            links = '、'.join(plan_item_link(item['id'], item['title']) for item in matches[:5])
            return f'匹配到 {len(matches)} 条待办。你问的是哪一条？\n\n{links}'
        item = matches[0]
        names = [members[key]['name'] for key in item['assignees'] if key in members]
        link = plan_item_link(item['id'], item['title'])
        assigned = '、'.join(names)
        answer = f'{link} 当前的处理人是 {assigned}（共 {len(names)} 人）。' if names else f'{link} 当前没有分派给在项目中的成员。'
        if item['due']:
            answer += f'截止日期为 {item["due"]}。'
        return answer

    def view(self, project, actor):
        with closing(self.store.connect()) as db:
            self.projects.get(db, project, actor)
            row = db.execute('SELECT visible_columns FROM project_plan_views WHERE project=? AND member=?', (project, actor)).fetchone()
            if not row:
                return {'columns': list(DEFAULT_COLUMNS)}
            layout = json.loads(row[0])
            return {'columns': [*DEFAULT_COLUMNS, *layout]} if isinstance(layout, list) else layout

    def set_view(self, project, actor, payload):
        columns = list(dict.fromkeys(payload.columns))
        layout = {'columns': columns}
        with self.chat.write() as db:
            self.projects.get(db, project, actor, lock=True)
            db.execute('''INSERT INTO project_plan_views(project,member,visible_columns) VALUES(?,?,?)
                ON CONFLICT(project,member) DO UPDATE SET visible_columns=excluded.visible_columns''', (project, actor, json.dumps(layout)))
        return layout

    def detail(self, project, actor, key):
        with closing(self.store.connect()) as db:
            owner, _, _, _ = self.projects.get(db, project, actor)
            members = self.members(db, project)
            result = self.find_item(db, project, key, owner, actor, members)
            creator = result['creator']
            result['creatorName'] = members[creator]['name'] if creator in members else self.projects.actor_name(db, creator)
            result['children'] = [{'id': item['id'], 'title': item['title'], 'status': item['status']}
                                  for item in self.list_rows(db, project, owner, actor, members) if item['parentId'] == key]
            result['activity'] = [
                {'revision': rev, 'author': author, 'byBot': bool(bot), 'changes': json.loads(data), 'createdAt': created}
                for rev, author, data, created, bot in db.execute('''SELECT revision,author,data,created,bot
                    FROM project_plan_activity WHERE project=? AND item=? ORDER BY revision''', (project, key))]
            result['comments'] = [
                {'id': cid, 'author': author, 'byBot': bool(bot), 'text': text, 'mentions': json.loads(mentions), 'createdAt': created}
                for cid, author, bot, text, mentions, created in db.execute('''SELECT id,author,bot,text,mentions,created
                    FROM project_plan_comments WHERE project=? AND item=? ORDER BY created,id''', (project, key))]
            return result

    def comment(self, project, actor, key, payload):
        with self.chat.write() as db:
            owner, _, _, author = self.projects.get(db, project, actor, lock=True)
            self.find_item(db, project, key, owner, actor, self.members(db, project))
            cid, created = str(uuid4()), timestamp()
            db.execute('''INSERT INTO project_plan_comments(project,item,id,actor,author,text,mentions,created,bot)
                VALUES(?,?,?,?,?,?,?,?,0)''', (project, key, cid, actor, author, payload.text, '[]', created))
            return {'id': cid, 'author': author, 'byBot': False, 'text': payload.text, 'createdAt': created}

    @staticmethod
    def fields(values, members, files, former=()):
        if 'title' in values:
            values['title'] = required(values['title'], '待办标题')
        if 'assignees' in values or 'assignee' in values:
            primary = values.pop('assignee', None)
            ids = list(dict.fromkeys(values.get('assignees', [primary] if primary else [])))
            if any(member not in members and member not in former for member in ids):
                raise HTTPException(422, '处理人必须是当前项目成员')
            values['assignees'] = ids
        if 'files' in values:
            values['files'] = list(dict.fromkeys(values['files']))
            if any(key not in files for key in values['files']):
                raise HTTPException(422, '只能关联当前项目的产物')
        if 'tags' in values:
            values['tags'] = list(dict.fromkeys(values['tags']))
        return values

    @staticmethod
    def check_dates(fields):
        if fields['start'] and fields['due'] and fields['start'] > fields['due']:
            raise HTTPException(422, '开始日期不能晚于截止日期')

    def create_with_uploads(self, project, actor, payload, content):
        written = []
        try:
            with self.chat.write() as db:
                owner, _, data, author = self.projects.get(db, project, actor, lock=True)
                if len(payload.files) + len(content) > 8:
                    raise HTTPException(422, '每条待办最多关联 8 个附件')
                offset = len(data['files'])
                self.projects.add_files(data, project, actor, author, 'output', content, written)
                added = data['files'][offset:]
                payload = NewItem.model_validate({**payload.model_dump(exclude_unset=True),
                                                  'files': [*payload.files, *(file['id'] for file in added)]})
                result = self.apply(db, project, actor, owner, author, data, 'create', PlanCreate(items=[payload]))
                db.execute('UPDATE projects SET updated=?,data=? WHERE id=?', (timestamp(), json.dumps(data), project))
                return {'item': result['items'][0], 'files': added}
        except Exception:
            for path in written:
                path.unlink(missing_ok=True)
            raise

    def attach_uploads(self, project, actor, key, revision, existing, content):
        written = []
        try:
            with self.chat.write() as db:
                owner, _, data, author = self.projects.get(db, project, actor, lock=True)
                members = self.members(db, project)
                item = self.find_item(db, project, key, owner, actor, members)
                if not item['canEdit']:
                    raise HTTPException(403, '你没有修改待办附件的权限')
                if item['revision'] != revision:
                    raise HTTPException(409, '待办已被更新，请重新打开后再修改')
                outputs = {file['id'] for file in data['files'] if file['target'] == 'output'}
                ids = self.fields({'files': list(map(str, existing))}, members, outputs)['files']
                if not content or len(ids) + len(content) > 8:
                    raise HTTPException(422, '每条待办最多关联 8 个附件')
                offset = len(data['files'])
                self.projects.add_files(data, project, actor, author, 'output', content, written)
                added = data['files'][offset:]
                db.execute('UPDATE projects SET updated=?,data=? WHERE id=?', (timestamp(), json.dumps(data), project))
                payload = ItemEdit(revision=revision, files=[*ids, *(file['id'] for file in added)])
                updated = self.apply(db, project, actor, owner, author, data, 'update', (key, payload))
                return {'item': updated['items'][0], 'files': added}
        except Exception:
            for path in written:
                path.unlink(missing_ok=True)
            raise

    def apply(self, db, project, actor, owner, author, data, action, payload, bot=False):
        members = self.members(db, project)
        files = {file['id']: file['name'] for file in data['files'] if file['target'] == 'output'}
        now = timestamp()
        if action == 'lookup':
            items = self.list_rows(db, project, owner, actor, members)
            query = payload.query.casefold().strip()
            matching = [item for item in items if query in ' '.join([item['title'], *item['tags']]).casefold()]
            entries = []
            for item in matching[:60]:
                entry = {field: item[field] for field in ('id', 'title', 'status', 'assignees', 'parentId', 'start', 'due', 'revision', 'priority', 'canEdit', 'canMove')}
                entry['assigneeNames'] = [members[key]['name'] for key in item['assignees'] if key in members]
                entries.append(entry)
            return {'members': list(members.values()), 'items': entries, 'total': len(matching),
                    'files': [{'id': key, 'name': name} for key, name in files.items()]}
        if action == 'create':
            result = []
            for item in payload.items:
                values = item.model_dump(mode='json')
                if 'assignees' not in item.model_fields_set and item.assignee:
                    values['assignees'] = [str(item.assignee)]
                self.fields(values, members, files)
                self.check_dates(values)
                if values['parentId']:
                    self.find_item(db, project, values['parentId'], owner, actor, members)
                key = str(uuid4())
                assignees = values['assignees']
                title, status = (values.pop(field) for field in ('title', 'status'))
                db.execute('''INSERT INTO project_plan_items(project,id,creator,assignee,title,status,data,created,updated,revision,created_by_bot)
                    VALUES(?,?,?,?,?,?,?,?,?,1,?)''', (project, key, actor, next(iter(assignees), None), title, status, json.dumps(values), now, now, int(bot)))
                recipients = [members[member] for member in assignees if member != actor]
                if recipients:
                    self.chat.plan_notice(db, project, actor, author, key, title, recipients, now, bot, 'assigned')
                result.append(self.find_item(db, project, key, owner, actor, members))
            return {'items': result}

        key, fields = payload
        item = self.find_item(db, project, key, owner, actor, members)
        if item['revision'] != fields.revision:
            raise HTTPException(409, '待办已被更新，请重新打开后再修改')
        if action == 'archive':
            if not item['canEdit']:
                raise HTTPException(403, '仅项目负责人或待办创建人可以移除待办')
            db.execute('UPDATE project_plan_items SET archived=1,updated=?,revision=revision+1 WHERE project=? AND id=?',
                       (now, project, key))
            return {}
        values = fields.model_dump(mode='json', exclude_unset=True, exclude={'revision'})
        if not item['canEdit'] and not (item['canMove'] and values.keys() <= {'status'}):
            raise HTTPException(403, '你没有修改这些待办字段的权限')
        self.fields(values, members, files, item['formerAssignees'])
        changes = {field: [item[field], value] for field, value in values.items() if item[field] != value}
        if not changes:
            return {'items': [item]}
        previous_assignees = set(item['assignees'])
        item.update(values)
        if 'start' in values or 'due' in values:
            self.check_dates(item)
        stored = {field: item[field] for field in ('description', 'priority', 'start', 'due', 'tags', 'files', 'assignees', 'parentId')}
        assignees = item['assignees']
        db.execute('''UPDATE project_plan_items SET assignee=?,title=?,status=?,data=?,updated=?,revision=revision+1
            WHERE project=? AND id=?''', (next(iter(assignees), None), item['title'], item['status'], json.dumps(stored), now, project, key))
        db.execute('''INSERT INTO project_plan_activity(project,item,revision,author,data,created,bot)
            VALUES(?,?,?,?,?,?,?)''', (project, key, item['revision'] + 1, author, json.dumps(changes), now, int(bot)))
        recipients = [members[member] for member in assignees if member != actor and member not in previous_assignees]
        if recipients:
            self.chat.plan_notice(db, project, actor, author, key, item['title'], recipients, now, bot, 'assigned')
        return {'items': [self.find_item(db, project, key, owner, actor, members)]}

    def change(self, project, actor, action, payload, *, job=None, lease=None):
        with self.chat.write() as db:
            owner, _, data, author = self.projects.get(db, project, actor, lock=True)
            if job is not None:
                active = db.execute('''SELECT 1 FROM project_chat_messages WHERE project=? AND id=? AND actor=?
                    AND kind='codex' AND status='running' AND lease=? AND lease_until>?''',
                                    (project, job, actor, lease, timestamp())).fetchone()
                if not active:
                    raise HTTPException(409, '这次项目对话任务已结束')
            if job is None or action == 'lookup':
                return self.apply(db, project, actor, owner, author, data, action, payload)
            target, fields = payload if isinstance(payload, tuple) else (None, payload)
            new_defaults = {'assignees', 'parentId'} - fields.model_fields_set if action == 'create' else set()
            values = fields.model_dump(mode='json', exclude_unset=action == 'update', exclude=new_defaults)
            canonical = json.dumps([action, target, values],
                                   ensure_ascii=False, sort_keys=True)
            operation = sha256(canonical.encode()).hexdigest()
            stored = db.execute('SELECT result FROM project_plan_calls WHERE project=? AND job=? AND operation=?',
                                (project, job, operation)).fetchone()
            if stored:
                return json.loads(stored[0])
            result = self.apply(db, project, actor, owner, author, data, action, payload, bot=True)
            db.execute('INSERT INTO project_plan_calls(project,job,operation,result) VALUES(?,?,?,?)',
                       (project, job, operation, json.dumps(result)))
            return result

    def tools(self, project, actor, job, lease, name, arguments):
        if name not in TOOLS:
            raise HTTPException(422, '未知项目工具')
        model, _ = TOOLS[name]
        try:
            data = model.model_validate(tool_arguments(arguments))
        except json.JSONDecodeError:
            raise HTTPException(422, '请输入有效的工具参数，列表请用 JSON 数组格式') from None
        except ValidationError as error:
            issues = [f"{'.'.join(map(str, item['loc'])) or 'arguments'} ({item['type']})"
                      for item in error.errors(include_input=False)]
            logger.info('Project plan tool %s rejected arguments: %s', name, ', '.join(issues))
            raise HTTPException(422, '请检查工具参数：' + '、'.join(issues)) from None
        action = name.removeprefix('project_plan_')
        if action == 'create':
            data = PlanCreate(items=[data])
        if action == 'update':
            options = data.model_dump(exclude_unset=True, exclude={'item_id'})
            data = str(data.item_id), ItemEdit(**options)
        return self.change(project, actor, action, data, job=job, lease=lease)

    def receipt(self, project, actor, job):
        with closing(self.store.connect()) as db:
            self.projects.get(db, project, actor)
            items = {item['id']: item['title'] for (result,) in db.execute('''SELECT result FROM project_plan_calls
                WHERE project=? AND job=?''', (project, job)) for item in json.loads(result)['items']}
        links = [plan_item_link(key, title) for key, title in items.items()]
        return '\n\n' + ' · '.join(links) if links else ''


def build_router(current_user):
    router = APIRouter(prefix='/api/v1/codex/projects/{project_id}/plan')

    @router.get('')
    def items(request: Request, project_id: UUID, user: str = Depends(current_user)):
        return request.app.state.project_plan.list(str(project_id), user)

    @router.get('/view')
    def view(request: Request, project_id: UUID, user: str = Depends(current_user)):
        return request.app.state.project_plan.view(str(project_id), user)

    @router.put('/view')
    def set_view(request: Request, project_id: UUID, payload: PlanView, user: str = Depends(current_user)):
        return request.app.state.project_plan.set_view(str(project_id), user, payload)

    @router.get('/{item_id}')
    def detail(request: Request, project_id: UUID, item_id: UUID, user: str = Depends(current_user)):
        return request.app.state.project_plan.detail(str(project_id), user, str(item_id))

    @router.post('', status_code=201)
    async def create(request: Request, project_id: UUID, payload: NewItem, user: str = Depends(current_user)):
        project = str(project_id)
        result = await to_thread(request.app.state.project_plan.change, project, user, 'create', PlanCreate(items=[payload]))
        if payload.assignee or payload.assignees:
            request.app.state.project_chat.changed(project)
        return result['items'][0]

    @router.post('/with-uploads', status_code=201)
    async def create_with_uploads(request: Request, project_id: UUID, item: str = Form(..., max_length=24000),
                                  files: list[UploadFile] = File(...), user: str = Depends(current_user)):
        try:
            payload = NewItem.model_validate_json(item)
        except ValidationError as error:
            raise HTTPException(422, '请检查待办标题和字段') from error
        content = await upload_content(files)
        project = str(project_id)
        result = await to_thread(request.app.state.project_plan.create_with_uploads, project, user, payload, content)
        if payload.assignee or payload.assignees:
            request.app.state.project_chat.changed(project)
        return result

    @router.patch('/{item_id}')
    async def edit(request: Request, project_id: UUID, item_id: UUID, payload: ItemEdit, user: str = Depends(current_user)):
        project = str(project_id)
        result = await to_thread(request.app.state.project_plan.change, project, user, 'update', (str(item_id), payload))
        if payload.assignee or payload.assignees:
            request.app.state.project_chat.changed(project)
        return result['items'][0]

    @router.post('/{item_id}/comments', status_code=201)
    def comment(request: Request, project_id: UUID, item_id: UUID, payload: PlanComment, user: str = Depends(current_user)):
        return request.app.state.project_plan.comment(str(project_id), user, str(item_id), payload)

    @router.delete('/{item_id}', status_code=204)
    def archive(request: Request, project_id: UUID, item_id: UUID, revision: int, user: str = Depends(current_user)):
        request.app.state.project_plan.change(str(project_id), user, 'archive', (str(item_id), ItemEdit(revision=revision)))

    @router.post('/{item_id}/attachments', status_code=201)
    async def upload(request: Request, project_id: UUID, item_id: UUID, revision: int = Form(..., ge=1),
                     existing: list[UUID] = Form(default_factory=list), files: list[UploadFile] = File(...),
                     user: str = Depends(current_user)):
        content = await upload_content(files)
        return await to_thread(request.app.state.project_plan.attach_uploads, str(project_id), user, str(item_id),
                               revision, existing, content)

    return router
