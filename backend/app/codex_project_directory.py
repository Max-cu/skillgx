"""Read the company OA directory for project membership lookups."""

import json
import os
import re
from threading import Lock
from time import monotonic
from unicodedata import normalize
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException
from pypinyin import lazy_pinyin


ACCOUNT = re.compile(r'[a-zA-Z0-9_.@-]{1,180}')
ROOT = '/api/sys-org/webservice/'
MAX_RESPONSE = 4 * 1024 * 1024
PAGE_SIZE = 40
_refresh_lock = Lock()
_snapshots = {}


def configured_origin():
    origin = os.environ.get('CODEX_PROJECT_DIRECTORY_ORIGIN', '').strip().rstrip('/')
    if not origin:
        return None
    url = urlsplit(origin)
    if (url.scheme != 'https' or not url.hostname or url.username or url.password
            or url.query or url.fragment or url.path):
        raise HTTPException(503, '公司通讯录配置无效')
    return origin


def unavailable():
    return HTTPException(503, '公司通讯录暂不可用，请稍后重试')


def call(origin, endpoint, payload):
    try:
        with httpx.stream('POST', origin + ROOT + endpoint, json=payload,
                          headers={'Accept': 'application/json'}, timeout=8, follow_redirects=False) as response:
            response.raise_for_status()
            body = bytearray()
            for part in response.iter_bytes():
                body.extend(part)
                if len(body) > MAX_RESPONSE:
                    raise unavailable()
        result = json.loads(body)
    except (httpx.HTTPError, ValueError):
        raise unavailable() from None
    if not isinstance(result, dict):
        raise unavailable()
    code = str(result.get('code'))
    if endpoint == 'getPersonInfoByLoginName' and code == '400002':
        return None
    if code != '200' or result.get('result') is not True:
        raise unavailable()
    return result.get('data')


def field(entry, *keys, limit):
    for key in keys:
        value = entry.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()[:limit]
    return ''


def person(entry):
    if not isinstance(entry, dict):
        return None
    login = entry.get('fdLoginName')
    if not isinstance(login, str) or not ACCOUNT.fullmatch(login.strip()):
        return None
    login = login.strip().casefold()
    return {
        'username': login,
        'name': field(entry, 'fdRealName', 'fdName', limit=100) or login,
        'department': (field(entry, 'fdDeptName', 'fdPersonSecondLevelDeptName', 'fdParentName',
                             'fdDepartmentName', 'deptName', 'parentName', limit=160)),
    }


def lookup(origin, username):
    if not ACCOUNT.fullmatch(username):
        return None
    match = person(call(origin, 'getPersonInfoByLoginName', {'fdLoginName': username}))
    return match if match and match['username'] == username else None


def search_key(value):
    return normalize('NFKC', value).casefold().strip()


def index_people(rows):
    people = {}
    for row in rows:
        entry = person(row)
        if not entry:
            continue
        previous = people.get(entry['username'])
        if previous is None or (not previous['department'] and entry['department']):
            people[entry['username']] = entry
    index = []
    for entry in people.values():
        name = search_key(entry['name'])
        syllables = lazy_pinyin(name, errors='ignore')
        first = syllables[0] if syllables else ''
        index.append((entry, name, first, ''.join(syllables), ''.join(syllable[0] for syllable in syllables)))
    return index


def directory_index(origin):
    # Refresh once per process. Retain only names, company accounts, and departments.
    with _refresh_lock:
        now = monotonic()
        refresh_at, fetched_at, index = _snapshots.get(origin, (0, 0, []))
        if now < refresh_at:
            return index
        try:
            rows = call(origin, 'getOrgInfoByType', {'type': 'person'})
            if not isinstance(rows, list) or not (updated := index_people(rows)):
                raise unavailable()
        except HTTPException:
            if not index or now - fetched_at >= 3600:
                raise
            _snapshots[origin] = (now + 30, fetched_at, index)
            return index
        _snapshots[origin] = (now + 600, now, updated)
        return updated


def search(origin, keyword):
    query = search_key(keyword)
    if not query:
        return []
    letters = re.sub(r"[\s.'’_-]+", '', query)
    phonetic = letters.isascii() and letters.isalpha()
    matches = []
    for entry, name, first, roman, initials in directory_index(origin):
        account = entry['username']
        if query in (name, account) or (phonetic and roman == letters):
            rank = 0
        elif name.startswith(query) or (phonetic and first == letters):
            rank = 1
        elif phonetic and roman.startswith(letters):
            rank = 2
        elif query in name or account.startswith(query) or (phonetic and initials.startswith(letters)):
            rank = 3
        else:
            continue
        matches.append((rank, roman or name, account, entry))
    matches.sort()
    return [entry for _, _, _, entry in matches]
