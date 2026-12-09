"""Project collaboration for the Codex workspace."""
from __future__ import annotations

import asyncio
import json
import os
from contextlib import closing
from time import time
from typing import Literal
from urllib.parse import quote
from uuid import UUID, uuid4

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from . import codex_project_directory as company_directory


Status = Literal['wait', 'doing', 'done', 'pause']
PhaseState = Literal['todo', 'current', 'done']
DEFAULT_PHASES = ('调研', '立项', '实施', '研讨', '反馈', '优化', '交付')
FILE_LIMIT = 20 * 1024 * 1024


class MemberInvite(BaseModel):
    username: str = Field(max_length=180)


class NewProject(BaseModel):
    name: str = Field(max_length=100)
    description: str = Field(default='', max_length=2000)
    members: list[MemberInvite] = Field(default_factory=list)


class ProjectEdit(BaseModel):
    name: str | None = Field(default=None, max_length=100)
    description: str | None = Field(default=None, max_length=2000)
    status: Status | None = None


class PhaseCreate(BaseModel):
    name: str = Field(max_length=80)
    parent: UUID | None = None


class PhaseEdit(BaseModel):
    name: str | None = Field(default=None, max_length=80)
    state: PhaseState | None = None


class Note(BaseModel):
    text: str = Field(max_length=4000)


class CommentsRead(BaseModel):
    through: int = Field(ge=0)


def timestamp():
    return int(time() * 1000)


def required(value, label):
    result = value.strip()
    if not result:
        raise HTTPException(422, f'请填写{label}')
    return result


def resolve_invites(request, invites):
    if not invites:
        return []
    if not request.app.state.cas:
        raise HTTPException(409, '添加成员需要启用公司账号登录')
    origin = company_directory.configured_origin()
    usernames = dict.fromkeys(required(invite.username, '公司账号').casefold() for invite in invites)
    members = []
    for username in usernames:
        person = company_directory.lookup(origin, username) if origin else None
        if origin and person is None:
            raise HTTPException(404, '公司通讯录中找不到账号 ' + username)
        members.append((username, person))
    return members


def add_project_member(db, project_id, username, person):
    if person:
        db.execute('INSERT INTO cas_accounts (subject,user_id) VALUES (?,?) ON CONFLICT (subject) DO NOTHING',
                   (username, str(uuid4())))
    row = db.execute('SELECT user_id FROM cas_accounts WHERE subject=?', (username,)).fetchone()
    if not row:
        raise HTTPException(404, '账号 ' + username + ' 需要先登录一次 SkillGX')
    db.execute('INSERT INTO project_members (project,member,name) VALUES (?,?,?) ON CONFLICT DO NOTHING',
               (project_id, row[0], person['name'] if person else username))


def find(items, item_id, label):
    item = next((entry for entry in items if entry['id'] == item_id), None)
    if item is None:
        raise HTTPException(404, f'找不到{label}')
    return item


def new_phase(name, parent=None):
    return {'id': str(uuid4()), 'name': name, 'parent': parent, 'state': 'todo'}


def fixed_phase_ids(phases):
    roots = [phase for phase in phases if phase['parent'] is None]
    marked = {phase['id'] for phase in roots if phase.get('fixed') is True}
    # Older projects stored their built-in roots first, before any custom roots.
    return marked or {phase['id'] for phase in roots[:len(DEFAULT_PHASES)]}


class Projects:
    tables = ('projects', 'project_members')
    schema = (
        '''CREATE TABLE IF NOT EXISTS codex.projects (
            id TEXT PRIMARY KEY, owner TEXT NOT NULL, updated BIGINT NOT NULL, data TEXT NOT NULL)''',
        '''CREATE TABLE IF NOT EXISTS codex.project_members (
            project TEXT NOT NULL REFERENCES codex.projects(id), member TEXT NOT NULL, name TEXT NOT NULL,
            seen_comments INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (project, member))''',
        'CREATE INDEX IF NOT EXISTS project_members_by_user ON codex.project_members(member, project)',
    )

    def __init__(self, store, root):
        self.store = store
        self.root = root
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)

    def initialize_local(self):
        self.store.initialize(statement.replace('codex.', '') for statement in self.schema)

    def actor_name(self, db, user, fallback='项目成员'):
        if self.store.postgres:
            row = db.execute('SELECT subject FROM cas_accounts WHERE user_id=?', (user,)).fetchone()
            if row:
                return row[0]
        return fallback

    @staticmethod
    def summary(project, project_id, owner, updated, count, user, seen, unread_chat, unread_mentions):
        phases = project['phases']
        progress = round(sum(phase['state'] == 'done' for phase in phases) * 100 / len(phases)) if phases else 0
        return {
            'id': project_id, 'owner': owner, 'updatedAt': updated, 'progress': progress,
            'name': project['name'], 'description': project['description'], 'status': project['status'],
            'memberCount': count, 'phaseCount': len(phases), 'commentCount': len(project['comments']),
            'unreadComments': sum(comment['user'] != user for comment in project['comments'][seen:]),
            'unreadChat': unread_chat,
            'unreadMentions': unread_mentions,
            'outputCount': sum(file['target'] == 'output' for file in project['files']),
        }

    def list(self, user):
        with closing(self.store.connect()) as db:
            rows = db.execute('''SELECT p.id,p.owner,p.updated,p.data,
                (SELECT count(*) FROM project_members WHERE project=p.id),m.seen_comments,
                (SELECT count(*) FROM project_chat_messages c WHERE c.project=p.id
                    AND c.notification>COALESCE(r.through,0) AND (c.kind='codex' OR c.actor<>m.member)),
                (SELECT count(*) FROM project_chat_mentions cm JOIN project_chat_messages c
                    ON c.project=cm.project AND c.id=cm.message WHERE cm.project=p.id AND cm.member=m.member
                    AND c.notification>COALESCE(r.through,0))
                FROM projects p JOIN project_members m ON m.project=p.id
                LEFT JOIN project_chat_reads r ON r.project=p.id AND r.member=m.member
                WHERE m.member=? ORDER BY p.updated DESC,p.id''', (user,)).fetchall()
        return [self.summary(json.loads(data), project_id, owner, updated, count, user, seen, unread_chat, unread_mentions)
                for project_id, owner, updated, data, count, seen, unread_chat, unread_mentions in rows]

    def get(self, db, project_id, user, *, lock=False, owner_only=False):
        query = '''SELECT p.owner,p.updated,p.data,m.name FROM projects p
            JOIN project_members m ON m.project=p.id WHERE p.id=? AND m.member=?'''
        if lock and self.store.postgres:
            db.execute('SELECT id FROM projects WHERE id=? FOR UPDATE', (project_id,))
        row = db.execute(query, (project_id, user)).fetchone()
        if not row:
            raise HTTPException(404, '找不到该项目')
        owner, updated, data, name = row
        if owner_only and owner != user:
            raise HTTPException(403, '仅项目负责人可以修改此项')
        return owner, updated, json.loads(data), name

    def detail(self, db, project_id, owner, updated, project, user):
        member_query = '''SELECT m.member,m.name,a.subject FROM project_members m
            LEFT JOIN cas_accounts a ON a.user_id=m.member WHERE m.project=? ORDER BY m.name,m.member'''
        if not self.store.postgres:
            member_query = 'SELECT member,name,NULL FROM project_members WHERE project=? ORDER BY name,member'
        members = [{'id': user_id, 'name': name, 'username': username,
                    'role': 'owner' if user_id == owner else 'member'}
                   for user_id, name, username in db.execute(member_query, (project_id,))]
        members.sort(key=lambda member: member['role'] != 'owner')
        current = db.execute('SELECT seen_comments FROM project_members WHERE project=? AND member=?',
                             (project_id, user)).fetchone()
        if current is None:
            raise HTTPException(404, '找不到该项目')
        (seen,) = current
        unread_chat, unread_mentions = db.execute('''SELECT count(*),count(cm.member)
            FROM project_chat_messages c LEFT JOIN project_chat_mentions cm
            ON cm.project=c.project AND cm.message=c.id AND cm.member=?
            WHERE c.project=? AND (c.kind='codex' OR c.actor<>?) AND c.notification>
            COALESCE((SELECT through FROM project_chat_reads WHERE project=? AND member=?),0)''',
                                                  (user, project_id, user, project_id, user)).fetchone()
        fixed_ids = fixed_phase_ids(project['phases'])
        phases = [{**phase, 'fixed': phase['id'] in fixed_ids} for phase in project['phases']]
        return {**project, **self.summary(project, project_id, owner, updated, len(members), user, seen,
                                         unread_chat, unread_mentions),
                'members': members, 'phases': phases}

    def read(self, project_id, user):
        with closing(self.store.connect()) as db:
            owner, updated, project, _ = self.get(db, project_id, user)
            return self.detail(db, project_id, owner, updated, project, user)

    def create(self, user, payload, members=()):
        project_id = str(uuid4())
        project = {'name': required(payload.name, '项目名称'), 'description': payload.description.strip(),
                   'status': 'wait', 'phases': [{**new_phase(name), 'fixed': True} for name in DEFAULT_PHASES],
                   'notes': [], 'comments': [], 'files': []}
        now = timestamp()
        with closing(self.store.connect()) as db, db:
            db.execute('INSERT INTO projects VALUES (?,?,?,?)', (project_id, user, now, json.dumps(project)))
            db.execute('INSERT INTO project_members (project,member,name) VALUES (?,?,?)',
                       (project_id, user, self.actor_name(db, user, '项目负责人')))
            for username, person in members:
                add_project_member(db, project_id, username, person)
            return self.detail(db, project_id, user, now, project, user)

    def change(self, project_id, user, change, *, owner_only=False):
        with closing(self.store.connect()) as db, db:
            if not self.store.postgres:
                db.execute('BEGIN IMMEDIATE')
            owner, _, project, name = self.get(db, project_id, user, lock=True, owner_only=owner_only)
            change(db, project, name)
            now = timestamp()
            db.execute('UPDATE projects SET updated=?,data=? WHERE id=?', (now, json.dumps(project), project_id))
            return self.detail(db, project_id, owner, now, project, user)

    def mark_comments_read(self, project_id, user, through):
        with closing(self.store.connect()) as db, db:
            _, _, project, _ = self.get(db, project_id, user)
            through = min(through, len(project['comments']))
            db.execute('UPDATE project_members SET seen_comments=? WHERE project=? AND member=? AND seen_comments<?',
                       (through, project_id, user, through))

    def file_path(self, project_id, file_id):
        return self.root / project_id / file_id

    def add_files(self, project, project_id, user, author, target, content, written):
        file_list = project['files']
        for name, data in content:
            file_id = str(uuid4())
            path = self.file_path(project_id, file_id)
            path.parent.mkdir(mode=0o700, exist_ok=True)
            with path.open('xb') as output:
                written.append(path)
                output.write(data)
            file_list.append({'id': file_id, 'name': name, 'size': len(data), 'author': author,
                              'uploader': user, 'target': target, 'createdAt': timestamp()})


async def upload_content(files):
    if len(files) > 6:
        raise HTTPException(422, '每次最多上传 6 个文件')
    result = []
    total = 0
    for file in files:
        name = (file.filename or '').replace('\\', '/').rsplit('/', 1)[-1].strip()
        if not name or name.startswith('.') or len(name.encode()) > 180 or any(ord(char) < 32 for char in name):
            raise HTTPException(422, '文件名无效')
        data = await file.read(FILE_LIMIT + 1)
        total += len(data)
        if total > FILE_LIMIT:
            raise HTTPException(413, '每次上传总大小不能超过 20 MiB')
        result.append((name, data))
    return result


def build_router(current_user):
    router = APIRouter(prefix='/api/v1/codex/projects')

    @router.get('')
    def list_projects(request: Request, user: str = Depends(current_user)):
        return request.app.state.projects.list(user)

    @router.post('', status_code=201)
    def create(request: Request, payload: NewProject, user: str = Depends(current_user)):
        return request.app.state.projects.create(user, payload, resolve_invites(request, payload.members))

    @router.get('/directory')
    def new_project_directory(request: Request, q: str = '',
                              offset: int | None = Query(None, ge=0), user: str = Depends(current_user)):
        return directory_page(request, user, q, offset)

    @router.get('/{project_id}')
    def detail(request: Request, project_id: UUID, user: str = Depends(current_user)):
        return request.app.state.projects.read(str(project_id), user)

    @router.patch('/{project_id}')
    def edit(request: Request, project_id: UUID, payload: ProjectEdit, user: str = Depends(current_user)):
        def change(db, project, name):
            fields = payload.model_dump(exclude_none=True)
            if 'name' in fields:
                fields['name'] = required(fields['name'], '项目名称')
            if 'description' in fields:
                fields['description'] = fields['description'].strip()
            project.update(fields)
        return request.app.state.projects.change(str(project_id), user, change, owner_only=True)

    @router.post('/{project_id}/members')
    def invite(request: Request, project_id: UUID, payload: MemberInvite, user: str = Depends(current_user)):
        store = request.app.state.projects
        project = str(project_id)
        with closing(store.store.connect()) as db:
            store.get(db, project, user, owner_only=True)
        [(username, person)] = resolve_invites(request, [payload])

        def change(db, data, name):
            add_project_member(db, project, username, person)
        return store.change(project, user, change, owner_only=True)

    @router.delete('/{project_id}/members/{member_id}')
    def remove_member(request: Request, project_id: UUID, member_id: UUID, user: str = Depends(current_user)):
        project = str(project_id)
        member = str(member_id)
        def change(db, data, name):
            if member == user:
                raise HTTPException(409, '项目负责人不能从项目中移除')
            db.execute('DELETE FROM project_members WHERE project=? AND member=?', (project, member))
            db.execute('DELETE FROM project_chat_reads WHERE project=? AND member=?', (project, member))
        return request.app.state.projects.change(project, user, change, owner_only=True)

    @router.get('/{project_id}/directory')
    def directory(request: Request, project_id: UUID, q: str = '',
                  offset: int | None = Query(None, ge=0), user: str = Depends(current_user)):
        return directory_page(request, user, q, offset, str(project_id))

    def directory_page(request, user, q, offset, project_id=None):
        store = request.app.state.projects
        if not request.app.state.cas:
            raise HTTPException(409, '添加成员需要启用公司账号登录')
        keyword = q.strip()
        if len(keyword) > 100:
            raise HTTPException(422, '查询关键词过长')
        with closing(store.store.connect()) as db:
            if project_id:
                store.get(db, project_id, user, owner_only=True)
                existing = dict(db.execute('''
                    SELECT a.subject, a.user_id FROM project_members m JOIN cas_accounts a ON a.user_id=m.member
                    WHERE m.project=?''', (project_id,)).fetchall())
            else:
                existing = dict(db.execute('SELECT subject,user_id FROM cas_accounts WHERE user_id=?', (user,)).fetchall())
        origin = company_directory.configured_origin()
        if origin:
            matches = company_directory.search(origin, keyword)
        elif keyword:
            escaped = keyword.casefold().replace('!', '!!').replace('%', '!%').replace('_', '!_')
            with closing(store.store.connect()) as db:
                rows = db.execute("SELECT subject FROM cas_accounts WHERE lower(subject) LIKE ? ESCAPE '!' ORDER BY subject",
                                  ('%' + escaped + '%',)).fetchall()
            matches = [{'username': subject, 'name': subject, 'department': ''} for (subject,) in rows]
        else:
            matches = []
        start = offset or 0
        limit = company_directory.PAGE_SIZE
        items = [{**person, 'id': existing.get(person['username']), 'inProject': person['username'] in existing}
                 for person in matches[start:start + limit]]
        if offset is None:
            return items
        return {'items': items, 'offset': start, 'limit': limit, 'total': len(matches)}

    @router.post('/{project_id}/phases')
    def create_phase(request: Request, project_id: UUID, payload: PhaseCreate, user: str = Depends(current_user)):
        parent = str(payload.parent) if payload.parent else None
        phase = new_phase(required(payload.name, '阶段名称'), parent)
        def change(db, project, name):
            if parent is None:
                raise HTTPException(422, '只能在已有阶段下添加子阶段')
            phases = project['phases']
            if len(phases) >= 200:
                raise HTTPException(422, '项目最多包含 200 个阶段')
            current = parent
            for _ in range(6):
                if current is None:
                    phases.append(phase)
                    return
                current = find(phases, current, '上级阶段')['parent']
            raise HTTPException(422, '阶段最多支持 6 层')
        return request.app.state.projects.change(str(project_id), user, change, owner_only=True)

    @router.patch('/{project_id}/phases/{phase_id}')
    def edit_phase(request: Request, project_id: UUID, phase_id: UUID, payload: PhaseEdit,
                   user: str = Depends(current_user)):
        def change(db, project, name):
            phase = find(project['phases'], str(phase_id), '阶段')
            if payload.name is not None:
                phase['name'] = required(payload.name, '阶段名称')
            if payload.state is not None:
                phase['state'] = payload.state
        return request.app.state.projects.change(str(project_id), user, change, owner_only=payload.name is not None)

    @router.delete('/{project_id}/phases/{phase_id}')
    def remove_phase(request: Request, project_id: UUID, phase_id: UUID, user: str = Depends(current_user)):
        target = 'phase:' + str(phase_id)
        def change(db, project, name):
            phases = project['phases']
            phase = find(phases, str(phase_id), '阶段')
            if phase['id'] in fixed_phase_ids(phases):
                raise HTTPException(409, '系统预置阶段不能删除')
            if any(child['parent'] == phase['id'] for child in phases) or any(
                    row['target'] == target for row in project['notes'] + project['files']):
                raise HTTPException(409, '该阶段仍有子阶段、记录或文件')
            phases.remove(phase)
        return request.app.state.projects.change(str(project_id), user, change, owner_only=True)

    def check_target(project, target):
        if target != 'output':
            kind, _, item_id = target.partition(':')
            if kind != 'phase':
                raise HTTPException(422, '无效的文件或记录归属')
            find(project['phases'], item_id, '阶段')

    @router.put('/{project_id}/note/{target}')
    def save_note(request: Request, project_id: UUID, target: str, payload: Note, user: str = Depends(current_user)):
        def change(db, project, name):
            check_target(project, target)
            project['notes'] = [note for note in project['notes'] if not (note['target'] == target and note['user'] == user)]
            if payload.text.strip():
                project['notes'].append({'target': target, 'user': user, 'author': name,
                                         'text': payload.text.strip(), 'updatedAt': timestamp()})
        return request.app.state.projects.change(str(project_id), user, change)

    @router.post('/{project_id}/comments')
    async def comment(request: Request, project_id: UUID, text: str = Form('', max_length=4000),
                      parent: UUID | None = Form(None), files: list[UploadFile] = File(default_factory=list),
                      user: str = Depends(current_user)):
        project_id = str(project_id)
        store = request.app.state.projects
        content = await upload_content(files)
        text = text.strip()
        if not text and not content:
            raise HTTPException(422, '请填写意见或上传附件')
        comment_id = str(uuid4())
        parent_id = str(parent) if parent else None
        written = []
        def change(db, project, name):
            comments = project['comments']
            if parent_id:
                reply_to = find(comments, parent_id, '意见')
                parent_of = reply_to['id']
            else:
                parent_of = None
            comments.append({'id': comment_id, 'parent': parent_of, 'author': name, 'user': user,
                             'text': text, 'createdAt': timestamp(), 'likes': []})
            store.add_files(project, project_id, user, name, 'comment:' + comment_id, content, written)
        try:
            return await asyncio.to_thread(store.change, project_id, user, change)
        except Exception:
            for path in written:
                path.unlink(missing_ok=True)
            raise

    @router.put('/{project_id}/comments/{comment_id}/like')
    def vote(request: Request, project_id: UUID, comment_id: UUID, liked: bool, user: str = Depends(current_user)):
        def change(db, project, name):
            comment = find(project['comments'], str(comment_id), '意见')
            likes = set(comment['likes'])
            if liked:
                likes.add(user)
            else:
                likes.discard(user)
            comment['likes'] = sorted(likes)
        return request.app.state.projects.change(str(project_id), user, change)

    @router.put('/{project_id}/comments/read', status_code=204)
    def comments_read(request: Request, project_id: UUID, payload: CommentsRead, user: str = Depends(current_user)):
        request.app.state.projects.mark_comments_read(str(project_id), user, payload.through)

    @router.delete('/{project_id}/comments/{comment_id}')
    def remove_comment(request: Request, project_id: UUID, comment_id: UUID, user: str = Depends(current_user)):
        store = request.app.state.projects
        project_id, comment_id = str(project_id), str(comment_id)
        removed_files = []
        def change(db, project, name):
            comments = project['comments']
            comment = find(comments, comment_id, '意见')
            if comment['user'] != user:
                raise HTTPException(403, '只能删除自己的意见')
            drop = {comment_id}
            changed = True
            while changed:
                changed = False
                for row in comments:
                    if row['parent'] in drop and row['id'] not in drop:
                        drop.add(row['id'])
                        changed = True
            project['comments'] = [row for row in comments if row['id'] not in drop]
            prefixes = {'comment:' + item_id for item_id in drop}
            keep, gone = [], []
            for file in project['files']:
                (gone if file['target'] in prefixes else keep).append(file)
            project['files'] = keep
            removed_files.extend(gone)
        detail = store.change(project_id, user, change)
        for file in removed_files:
            store.file_path(project_id, file['id']).unlink(missing_ok=True)
        return detail

    @router.post('/{project_id}/files')
    async def upload(request: Request, project_id: UUID, target: str, files: list[UploadFile] = File(...),
                     user: str = Depends(current_user)):
        store = request.app.state.projects
        project_id = str(project_id)
        content = await upload_content(files)
        written = []
        def change(db, project, name):
            check_target(project, target)
            store.add_files(project, project_id, user, name, target, content, written)
        try:
            return await asyncio.to_thread(store.change, project_id, user, change)
        except Exception:
            for path in written:
                path.unlink(missing_ok=True)
            raise

    @router.get('/{project_id}/files/{file_id}')
    def download(request: Request, project_id: UUID, file_id: UUID, user: str = Depends(current_user)):
        store = request.app.state.projects
        project_id, file_id = str(project_id), str(file_id)
        project = store.read(project_id, user)
        file = find(project['files'], file_id, '文件')
        path = store.file_path(project_id, file_id)
        if not path.is_file():
            raise HTTPException(404, '文件不可用')
        return FileResponse(path, media_type='application/octet-stream', headers={
            'Content-Disposition': "attachment; filename*=UTF-8''" + quote(file['name']),
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        })

    @router.delete('/{project_id}/files/{file_id}')
    def remove_file(request: Request, project_id: UUID, file_id: UUID, user: str = Depends(current_user)):
        store = request.app.state.projects
        project_id, file_id = str(project_id), str(file_id)
        def change(db, project, name):
            file = find(project['files'], file_id, '文件')
            owner, _, _, _ = store.get(db, project_id, user)
            if file['uploader'] != user and owner != user:
                raise HTTPException(403, '仅上传者或项目负责人可以删除该文件')
            project['files'].remove(file)
        detail = store.change(project_id, user, change)
        store.file_path(project_id, file_id).unlink(missing_ok=True)
        return detail

    return router


if __name__ == '__main__':
    from .codex_metadata import MetadataStore
    from .codex_project_chat import ProjectChat
    from .codex_project_plan import ProjectPlan

    dsn = os.environ.get('CODEX_METADATA_DSN')
    if not dsn:
        raise SystemExit('Set CODEX_METADATA_DSN for the migration role.')
    MetadataStore(None, dsn).initialize(Projects.schema + ProjectChat.schema + ProjectPlan.schema + ProjectChat.postgres_upgrades)
