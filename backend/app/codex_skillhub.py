"""Same-origin access to the configured SkillHub with a caller-owned key."""
from __future__ import annotations

import asyncio
import hashlib
import io
import json
import re
import stat
import zipfile
import zlib
from pathlib import PurePosixPath
from time import time
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from .codex_cas import explore_grant, settings


router = APIRouter(prefix='/api/v1/codex/skillhub')
ITEM = r'[A-Za-z0-9_-]{1,100}'
ROUTES = {
    'GET': re.compile(rf'meta|departments|skills(?:/{ITEM}(?:/(?:file|versions|package|download))?)?|agents(?:/{ITEM})?|messages'),
    'POST': re.compile(rf'skills|agents/{ITEM}/install|messages'),
    'PUT': re.compile(rf'skills/{ITEM}/favorite'),
    'DELETE': re.compile(rf'skills/{ITEM}/favorite'),
}
QUERY_KEYS = {'scope', 'department', 'q', 'category', 'favorites', 'offset', 'limit', 'sort', 'version'}
ZIP_LIMIT = 50 * 1024 * 1024
RUN_SKILL_LIMIT = 3
SKILL_EXPANDED_LIMIT = 96 * 1024 * 1024
SKILL_ENTRY_LIMIT = 60_000
SKILL_FILE_LIMIT = 20_000
SKILL_WORKSPACE = PurePosixPath('/workspace/.agents/skills')
JSON_LIMIT = 4 * 1024 * 1024
RESPONSE_HEADERS = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}


class SkillSelection(BaseModel):
    id: str = Field(pattern=rf'^{ITEM}$')
    version: str = Field(pattern=r'^[A-Za-z0-9][A-Za-z0-9.+-]{0,79}$')


async def catalog_session(request):
    config = settings(request)
    state = request.app.state
    token = request.cookies.get(config.session_cookie)
    session = await asyncio.to_thread(state.cas_accounts.find_session, token)
    if session is None:
        raise HTTPException(401, '请先通过公司 CAS 登录')
    key = state.cas_accounts.digest(token)
    now = int(time())
    cache = state.skillhub_sessions
    if (cached := cache.get(key)) and cached[0] > now:
        return cached[1:]
    origin, grant = explore_grant('skillhub', session)
    body = httpx.QueryParams({'grant': grant})
    try:
        response = await state.skillhub.send(httpx.Request('POST', origin + '/skillgx/embed/login',
            headers={'origin': config.origin, 'content-type': 'application/x-www-form-urlencoded'}, content=str(body)))
    except httpx.HTTPError:
        raise HTTPException(502, '暂时无法连接 SkillHub') from None
    cookie = next(((name, value) for name, value in response.cookies.items()
                   if name in {'skillhub_cas_session', '__Host-skillhub_session'}
                   and re.fullmatch(r'[a-f0-9]{64}', value)), None)
    if response.status_code != 303 or response.headers.get('location') != '/' or cookie is None:
        raise HTTPException(502, 'SkillHub 单点登录未完成，请稍后重试')
    for expired in [item for item, value in cache.items() if value[0] <= now]:
        cache.pop(expired)
    if len(cache) >= 512:
        cache.pop(next(iter(cache)))
    cache[key] = (min(session[2], now + 600), origin, '='.join(cookie))
    return cache[key][1:]


async def catalog_get(request, session, path, params, *, download=False):
    origin, cookie = session
    try:
        request_data = httpx.Request('GET', origin + '/api/v1/' + path, params=params,
                                     headers={'Cookie': cookie, 'Accept-Encoding': 'identity',
                                              'Accept': 'application/zip' if download else 'application/json'})
        response = await request.app.state.skillhub.send(request_data, stream=True)
        try:
            if not response.is_success:
                raise upstream_error(response.status_code)
            if download and response.headers.get('content-type', '').partition(';')[0] not in {
                    'application/zip', 'application/octet-stream'}:
                raise upstream_error(502)
            data = await bounded_response(response, ZIP_LIMIT if download else JSON_LIMIT)
            return data if download else json.loads(data)['data']
        finally:
            await response.aclose()
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        raise upstream_error(502) from None


async def skill_catalog(request, scope, query, offset):
    session = await catalog_session(request)
    page = await catalog_get(request, session, 'skills', {'scope': scope, 'q': query, 'offset': offset, 'limit': 20,
                                                        'sort': 'featured'})
    if not isinstance(page, dict) or not isinstance(page.get('items'), list):
        raise upstream_error(502)
    items = [{name: str(item.get(name) or '')[:limit] for name, limit in
              (('id', 100), ('version', 80), ('name', 120), ('description', 220), ('author', 120))}
             for item in page['items'] if isinstance(item, dict) and item.get('id') and item.get('version')]
    return JSONResponse({'items': items, 'nextOffset': page.get('nextOffset')}, headers=RESPONSE_HEADERS)


def unpack_run_skill(source, selection, metadata, limit):
    token = hashlib.sha256(f'{selection.id}/{selection.version}'.encode()).hexdigest()[:16]
    folder = SKILL_WORKSPACE / ('hub-' + token)
    try:
        with zipfile.ZipFile(io.BytesIO(source)) as package:
            entries = package.infolist()
            if len(entries) > SKILL_ENTRY_LIMIT or sum(not entry.is_dir() for entry in entries) > SKILL_FILE_LIMIT:
                raise HTTPException(413, '所选 Skill 的文件数量超过上限（每个包最多 20,000 个文件）')
            if sum(entry.file_size for entry in entries) > limit:
                raise HTTPException(413, '所选 Skill 的解压内容超过任务上限')
            files = {}
            for entry in entries:
                raw = entry.orig_filename.rstrip('/')
                path = PurePosixPath(raw)
                mode = entry.external_attr >> 16
                if (not raw or len(raw.encode()) > 768 or path.as_posix() != raw or path.is_absolute()
                        or re.search(r'[\\:\x00-\x1f\x7f]', raw) or '..' in path.parts
                        or stat.S_IFMT(mode) not in {0, stat.S_IFDIR if entry.is_dir() else stat.S_IFREG}):
                    raise ValueError('invalid archive path')
                if entry.is_dir() or any(part == '__MACOSX' or part.startswith('._') for part in path.parts) or path.name == '.DS_Store':
                    continue
                if path in files:
                    raise ValueError('duplicate archive path')
                files[path] = entry
            skill, = (path for path in files if path.name.lower() == 'skill.md')
            root = skill.parent if all(path.is_relative_to(skill.parent) for path in files) else PurePosixPath('.')
            directory = folder / skill.parent.relative_to(root)
            selected = directory / 'SKILL.md'
            staged = {}
            for path, entry in files.items():
                if any(parent in files for parent in path.parents):
                    raise ValueError('archive file and directory conflict')
                data = package.read(entry)
                destination = folder / path.relative_to(root)
                if path == skill:
                    text = data.decode('utf-8-sig')
                    if not text.strip() or len(data) > 1024 * 1024:
                        raise ValueError('invalid skill instructions')
                    if text.splitlines()[0].strip() != '---':
                        name = str(metadata.get('slug') or folder.name)[:120]
                        description = str(metadata.get('description') or metadata.get('name') or name)[:800]
                        text = f'---\nname: {json.dumps(name, ensure_ascii=False)}\ndescription: {json.dumps(description, ensure_ascii=False)}\n---\n\n{text}'
                    data, destination = text.encode(), selected
                staged[destination] = (data, bool((entry.external_attr >> 16) & 0o111))
            return staged, str(selected)
    except (ValueError, RuntimeError, OSError, zipfile.BadZipFile, zlib.error, NotImplementedError):
        raise HTTPException(422, 'Skill 包无法加载，请检查 SKILL.md 和包内文件') from None


async def prepare_skills(request, selections):
    if not selections:
        return {}, []
    session = await catalog_session(request)
    staged, paths, total = {}, [], 0
    if len({selection.id for selection in selections}) != len(selections):
        raise HTTPException(422, '同一个 Skill 每轮只能选择一个版本')
    for selection in selections:
        path = 'skills/' + selection.id
        params = {'version': selection.version}
        metadata = await catalog_get(request, session, path, params)
        if not isinstance(metadata, dict) or metadata.get('version') != selection.version:
            raise HTTPException(409, '所选 Skill 版本已变化，请重新选择')
        source = await catalog_get(request, session, path + '/download', params, download=True)
        files, entry = await asyncio.to_thread(unpack_run_skill, source, selection, metadata, SKILL_EXPANDED_LIMIT - total)
        total += sum(len(data) for data, _ in files.values())
        staged.update(files)
        paths.append(entry)
    return staged, paths


def skillhub_base(address):
    if not address:
        return ''
    url = urlsplit(address)
    if (url.scheme not in {'http', 'https'} or not url.hostname or url.username or url.password
            or url.query or url.fragment or url.path.rstrip('/') not in {'', '/api/v1'}):
        raise ValueError('Invalid CODEX_SKILLHUB_URL')
    return f'{url.scheme}://{url.netloc}/api/v1'


def upstream_error(status):
    messages = {
        400: 'SkillHub 无法处理此次请求，请检查填写内容',
        401: 'SkillHub 密钥无效或已撤销，请重新连接',
        403: '当前 SkillHub 密钥没有此操作的权限',
        404: '此内容不存在，或当前账号无法访问',
        409: '此操作与 SkillHub 当前记录冲突，请刷新后重试',
        413: 'SkillHub 文件超过大小限制',
        415: '请上传符合 SkillHub 格式要求的 ZIP 文件',
        429: 'SkillHub 请求太频繁，请稍后重试',
    }
    if status in messages:
        return HTTPException(status, messages[status])
    return HTTPException(502, 'SkillHub 暂时无法完成请求，请稍后重试')


async def bounded_request(request, maximum):
    length = request.headers.get('content-length', '')
    if length.isdecimal() and int(length) > maximum:
        raise upstream_error(413)
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        if size > maximum:
            raise upstream_error(413)
        yield chunk


async def bounded_response(response, maximum=JSON_LIMIT):
    data = bytearray()
    async for chunk in response.aiter_bytes():
        if len(data) + len(chunk) > maximum:
            raise HTTPException(502, 'SkillHub 返回内容超过大小限制')
        data.extend(chunk)
    return bytes(data)


@router.api_route('/{route:path}', methods=['GET', 'POST', 'PUT', 'DELETE'])
async def proxy_skillhub(route: str, request: Request):
    state = request.app.state
    if not ROUTES.get(request.method) or not ROUTES[request.method].fullmatch(route):
        raise HTTPException(404, '找不到该 SkillHub 功能')
    if not state.skillhub_base:
        raise HTTPException(503, 'SkillHub 暂未配置')
    key = request.headers.get('x-skillhub-key', '').strip()
    if not re.fullmatch(r'sg_[!-~]{12,224}', key):
        raise upstream_error(401)

    downloading = route.endswith('/download')
    reading_file = route.endswith('/file')
    headers = {
        'Authorization': 'Bearer ' + key,
        'Accept': 'application/zip' if downloading else 'text/markdown' if reading_file else 'application/json',
        'Accept-Encoding': 'identity',
    }
    body = None
    if request.method == 'POST' and route == 'skills':
        content_type = request.headers.get('content-type', '')
        if not content_type.lower().startswith('multipart/form-data;'):
            raise upstream_error(415)
        headers['Content-Type'] = content_type
        body = bounded_request(request, ZIP_LIMIT + 64 * 1024)
    elif request.method == 'POST' and route == 'messages':
        headers['Content-Type'] = 'application/json'
        body = bounded_request(request, 16 * 1024)

    params = {key: value for key, value in request.query_params.items() if key in QUERY_KEYS}
    try:
        upstream = state.skillhub.build_request(
            request.method, state.skillhub_base + '/' + route, params=params, headers=headers, content=body,
        )
        upstream.headers.pop('cookie', None)
        response = await state.skillhub.send(upstream, stream=True)
    except httpx.HTTPError:
        raise upstream_error(502) from None

    if not response.is_success:
        await response.aclose()
        raise upstream_error(response.status_code)
    if downloading:
        content_type = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
        length = response.headers.get('content-length', '')
        if content_type not in {'application/zip', 'application/octet-stream'} or (length.isdecimal() and int(length) > ZIP_LIMIT):
            await response.aclose()
            raise upstream_error(502)

        async def archive():
            transferred = 0
            try:
                async for chunk in response.aiter_bytes():
                    transferred += len(chunk)
                    if transferred > ZIP_LIMIT:
                        raise RuntimeError('SkillHub ZIP exceeded the configured download limit')
                    yield chunk
            finally:
                await response.aclose()

        return StreamingResponse(archive(), media_type='application/zip', headers={
            **RESPONSE_HEADERS, 'Content-Disposition': 'attachment; filename="skill.zip"',
        })

    try:
        if response.status_code == 204:
            return JSONResponse({'data': None}, headers=RESPONSE_HEADERS)
        content = await bounded_response(response)
        if reading_file and response.headers.get('content-type', '').startswith('text/'):
            return JSONResponse({'data': content.decode('utf-8')}, headers=RESPONSE_HEADERS)
        data = json.loads(content)
        if not isinstance(data, dict) or 'data' not in data:
            raise upstream_error(502)
        return JSONResponse({'data': data['data']}, status_code=response.status_code, headers=RESPONSE_HEADERS)
    except (ValueError, httpx.HTTPError):
        raise upstream_error(502) from None
    finally:
        await response.aclose()
