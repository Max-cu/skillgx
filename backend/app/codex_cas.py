"""Company CAS sessions and roles for the Codex portal."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import os
import re
import secrets
import xml.etree.ElementTree as ET
from contextlib import closing
from dataclasses import dataclass
from time import time
from urllib.parse import urlencode, urlsplit
from uuid import UUID, uuid4

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse


AUTH_PATH = '/api/v1/codex/auth'
CALLBACK_PATH = AUTH_PATH + '/callback'
COOKIE_PATH = '/api/v1/codex'
SESSION_AGE = 8 * 60 * 60
CAS_NS = '{http://www.yale.edu/tp/cas}'
TOKEN = re.compile(r'[A-Za-z0-9_-]{43}')
router = APIRouter(prefix=AUTH_PATH)


class HideCallbackQuery(logging.Filter):
    def filter(self, record):
        return not (isinstance(record.args, tuple) and len(record.args) == 5
                    and str(record.args[2]).partition('?')[0] == CALLBACK_PATH)


def authority(value):
    url = urlsplit(value)
    if (url.scheme not in {'http', 'https'} or not url.hostname or url.username or url.password
            or url.path not in {'', '/'} or url.query or url.fragment):
        raise ValueError('Invalid CODEX_CAS_PUBLIC_ORIGIN')
    return f'{url.scheme}://{url.netloc}'


@dataclass(frozen=True)
class CasSettings:
    origin: str
    base: str
    creator: str
    account_links: dict[str, str]

    @classmethod
    def read(cls, env):
        if not (origin := env.get('CODEX_CAS_PUBLIC_ORIGIN')):
            return None
        base = env.get('CODEX_CAS_BASE_URL', 'https://cas.china-tcc.com/cas').rstrip('/')
        cas = urlsplit(base)
        if cas.scheme != 'https' or not cas.hostname or cas.username or cas.password or cas.query or cas.fragment:
            raise ValueError('Invalid CODEX_CAS_BASE_URL')
        links = {user.casefold(): str(UUID(user_id))
                 for user, user_id in json.loads(env.get('CODEX_CAS_ACCOUNT_LINKS') or '{}').items()}
        if len(set(links.values())) != len(links):
            raise ValueError('A SkillGo account may have only one CAS identity')
        creator = env.get('CODEX_CAS_CREATOR', 'yuanjiaju').strip().casefold()
        return cls(authority(origin), base, creator, links)

    @property
    def service(self):
        return self.origin + CALLBACK_PATH

    @property
    def secure(self):
        return self.origin.startswith('https:')

    @property
    def session_cookie(self):
        return '__Secure-codex_session' if self.secure else 'codex_session'

    @property
    def flow_cookie(self):
        return '__Secure-codex_login' if self.secure else 'codex_login'

    def role(self, subject):
        return 'creator' if subject == self.creator else 'user'


class CasAccounts:
    tables = ('cas_accounts', 'cas_sessions')

    def __init__(self, store):
        self.store = store

    def initialize(self):
        self.store.initialize([
            '''CREATE TABLE IF NOT EXISTS cas_accounts (
                subject TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE)''',
            '''CREATE TABLE IF NOT EXISTS cas_sessions (
                digest TEXT PRIMARY KEY, subject TEXT NOT NULL REFERENCES cas_accounts(subject) ON DELETE CASCADE,
                expires BIGINT NOT NULL)''',
            'CREATE INDEX IF NOT EXISTS cas_sessions_expiry ON cas_sessions(expires)',
        ])

    def bind(self, links):
        with closing(self.store.connect()) as db, db:
            for subject, user_id in links.items():
                db.execute('INSERT INTO cas_accounts (subject,user_id) VALUES (?,?) ON CONFLICT (subject) DO NOTHING',
                           (subject, user_id))
                row = db.execute('SELECT user_id FROM cas_accounts WHERE subject=?', (subject,)).fetchone()
                if row != (user_id,):
                    raise ValueError('CAS links cannot replace an existing account ID')

    def issue(self, subject):
        token = secrets.token_urlsafe(32)
        now = int(time())
        with closing(self.store.connect()) as db, db:
            db.execute('INSERT INTO cas_accounts VALUES (?,?) ON CONFLICT (subject) DO NOTHING',
                       (subject, str(uuid4())))
            db.execute('DELETE FROM cas_sessions WHERE expires<=?', (now,))
            db.execute('INSERT INTO cas_sessions VALUES (?,?,?)', (self.digest(token), subject, now + SESSION_AGE))
        return token

    @staticmethod
    def digest(token):
        return hashlib.sha256(token.encode('ascii')).hexdigest()

    def find(self, token):
        row = self.find_session(token)
        return row[:2] if row else None

    def find_session(self, token):
        if not token or not TOKEN.fullmatch(token):
            return None
        with closing(self.store.connect()) as db:
            return db.execute('''SELECT a.subject,a.user_id,s.expires FROM cas_sessions AS s JOIN cas_accounts AS a
                ON s.subject=a.subject WHERE s.digest=? AND s.expires>?''', (self.digest(token), int(time()))).fetchone()

    def revoke(self, token):
        if token and TOKEN.fullmatch(token):
            with closing(self.store.connect()) as db, db:
                db.execute('DELETE FROM cas_sessions WHERE digest=?', (self.digest(token),))

    def members(self):
        with closing(self.store.connect()) as db:
            return [row[0] for row in db.execute('SELECT subject FROM cas_accounts ORDER BY subject')]


def private(response):
    response.headers['Cache-Control'] = 'no-store'
    response.headers['Referrer-Policy'] = 'no-referrer'
    return response


def settings(request):
    if not (config := request.app.state.cas):
        raise HTTPException(404, '当前环境使用 SkillGo 登录')
    return config


def require_origin(request, config):
    if request.headers.get('origin') != config.origin:
        raise HTTPException(403, '请求来源无效')


async def cas_user(request, config):
    if request.method not in {'GET', 'HEAD', 'OPTIONS'}:
        require_origin(request, config)
    accounts = request.app.state.cas_accounts
    return await asyncio.to_thread(accounts.find, request.cookies.get(config.session_cookie))


async def creator_user(request: Request):
    config = settings(request)
    user = await cas_user(request, config)
    if user is None:
        raise HTTPException(401, '请先登录')
    if config.role(user[0]) != 'creator':
        raise HTTPException(403, '仅 creator 可以查看成员权限')
    return config


@router.get('/me')
async def me(request: Request):
    config = request.app.state.cas
    if not config:
        return private(JSONResponse({'mode': 'legacy', 'user': None}))
    row = await cas_user(request, config)
    user = {'id': row[1], 'name': row[0], 'role': config.role(row[0])} if row else None
    return private(JSONResponse({'mode': 'cas', 'user': user}))


@router.get('/login')
async def login(request: Request):
    config = settings(request)
    response = RedirectResponse(config.base + '/login?' + urlencode({'service': config.service}), 303)
    response.set_cookie(config.flow_cookie, secrets.token_urlsafe(32), max_age=600, path=CALLBACK_PATH,
                        secure=config.secure, httponly=True, samesite='lax')
    return private(response)


async def validate_ticket(client, config, ticket):
    if not re.fullmatch(r'ST-[\w.-]{1,1021}', ticket, flags=re.ASCII):
        return None
    async with client.stream('GET', config.base + '/serviceValidate',
                             params={'service': config.service, 'ticket': ticket}) as response:
        response.raise_for_status()
        document = bytearray()
        async for chunk in response.aiter_bytes():
            document.extend(chunk)
            if len(document) > 64 * 1024:
                return None
    if b'\x00' in document or b'<!DOCTYPE' in document.upper() or b'<!ENTITY' in document.upper():
        return None
    root = ET.fromstring(document)
    if root.tag != CAS_NS + 'serviceResponse' or root.find(CAS_NS + 'authenticationFailure') is not None:
        return None
    subject = root.findtext(f'{CAS_NS}authenticationSuccess/{CAS_NS}user', '').strip().casefold()
    return subject if subject and len(subject) <= 180 and all(char.isprintable() for char in subject) else None


@router.get('/callback')
async def callback(request: Request):
    config = settings(request)
    flow = request.cookies.get(config.flow_cookie, '')
    tickets = request.query_params.getlist('ticket')
    subject = None
    if TOKEN.fullmatch(flow) and len(tickets) == 1:
        try:
            subject = await validate_ticket(request.app.state.identity, config, tickets[0])
        except (httpx.HTTPError, ET.ParseError):
            pass
    response = RedirectResponse('/codex' if subject else '/codex?cas=failed', 303)
    response.delete_cookie(config.flow_cookie, path=CALLBACK_PATH, secure=config.secure, httponly=True, samesite='lax')
    if subject:
        accounts = request.app.state.cas_accounts
        token = await asyncio.to_thread(accounts.issue, subject)
        await asyncio.to_thread(accounts.revoke, request.cookies.get(config.session_cookie))
        response.set_cookie(config.session_cookie, token, max_age=SESSION_AGE, path=COOKIE_PATH,
                            secure=config.secure, httponly=True, samesite='lax')
    return private(response)


@router.post('/logout')
async def logout(request: Request):
    config = settings(request)
    require_origin(request, config)
    await asyncio.to_thread(request.app.state.cas_accounts.revoke, request.cookies.get(config.session_cookie))
    response = JSONResponse({'redirect': config.base + '/logout'})
    response.delete_cookie(config.session_cookie, path=COOKIE_PATH, secure=config.secure, httponly=True, samesite='lax')
    return private(response)


@router.get('/members')
async def members(request: Request, config: CasSettings = Depends(creator_user)):
    usernames = await asyncio.to_thread(request.app.state.cas_accounts.members)
    return private(JSONResponse([{'name': name, 'role': config.role(name)} for name in usernames]))


@router.post('/explore/{tool}')
async def explore_login(tool: str, request: Request):
    config = settings(request)
    require_origin(request, config)
    accounts = request.app.state.cas_accounts
    session = await asyncio.to_thread(accounts.find_session, request.cookies.get(config.session_cookie))
    if not session:
        raise HTTPException(401, '请先通过公司 CAS 登录')

    origin, grant = explore_grant(tool, session)
    return private(JSONResponse({'action': origin + '/skillgx/embed/login', 'grant': grant}))


def explore_grant(tool, session):
    if tool not in {'aippt', 'drawing', 'procurement', 'skillhub'}:
        raise HTTPException(404, '应用不存在')
    target = json.loads(os.environ.get('CODEX_EXPLORE_APPS') or '{}').get(tool)
    if not target:
        raise HTTPException(503, '应用暂未接入，请稍后重试')
    origin = authority(target['origin'])
    secret = bytes.fromhex(target['secret'])
    if len(secret) < 32:
        raise HTTPException(503, '应用登录配置未就绪')

    subject, _, expires = session
    payload = {'aud': tool, 'sub': subject, 'exp': min(int(time()) + 45, expires),
               'session_exp': expires, 'nonce': secrets.token_urlsafe(24)}
    encoded = base64.urlsafe_b64encode(json.dumps(payload, separators=(',', ':')).encode()).decode()
    proof = hmac.digest(secret, encoded.encode('ascii'), 'sha256').hex()
    return origin, encoded + '.' + proof
