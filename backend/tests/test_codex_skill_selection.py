import asyncio
import base64
import hashlib
import io
import json
import stat
import time
import zipfile
from types import SimpleNamespace
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi import HTTPException

from app.codex_cas import CasSettings
from app.codex_skillhub import SkillSelection, prepare_skills, skill_catalog, unpack_run_skill


def archive(files):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as package:
        for name, contents in files:
            package.writestr(name, contents)
    return buffer.getvalue()


def test_unpack_supports_wrapper_folders_and_synthesizes_missing_frontmatter():
    source = archive([('wrapper/skill.md', '# Report helper'), ('wrapper/examples/input.txt', 'example')])
    files, entry = unpack_run_skill(source, SkillSelection(id='report', version='1.1.0'),
                                   {'slug': 'report', 'description': 'Test helper'}, 4096)
    assert str(entry).endswith('/SKILL.md') and '/wrapper/' not in entry
    assert {path.name for path in files} == {'SKILL.md', 'input.txt'}
    assert next(data for path, (data, _) in files.items() if str(path) == entry).startswith(b'---\nname: "report"')


def test_ppt_skill_can_include_thousands_of_small_assets():
    files = [('deck/SKILL.md', '---\nname: deck\ndescription: Build a deck.\n---\n')]
    files.extend((f'deck/assets/icon-{index}.svg', '<svg/>') for index in range(8400))
    staged, entry = unpack_run_skill(archive(files), SkillSelection(id='report', version='1.1.0'), {}, 100 * 1024)
    assert len(staged) == len(files)
    assert entry.endswith('/SKILL.md')


def test_file_count_limit_is_reported_separately_from_expanded_size(monkeypatch):
    monkeypatch.setattr('app.codex_skillhub.SKILL_FILE_LIMIT', 2)
    source = archive([('SKILL.md', '# Skill'), ('icon-a.svg', 'a'), ('icon-b.svg', 'b')])
    with pytest.raises(HTTPException, match='文件数量') as error:
        unpack_run_skill(source, SkillSelection(id='report', version='1.1.0'), {}, 4096)
    assert error.value.status_code == 413


@pytest.mark.parametrize('path', ['../evil.txt', '/root/evil.txt', 'C:/evil.txt', 'package/../evil.txt', 'a\\b'])
def test_unsafe_archive_paths_are_rejected(path):
    source = archive([('SKILL.md', '# A skill'), (path, 'file')])
    with pytest.raises(HTTPException) as error:
        unpack_run_skill(source, SkillSelection(id='report', version='1.1.0'), {}, 4096)
    assert error.value.status_code == 422


def test_symlink_and_oversized_packages_are_rejected():
    link = zipfile.ZipInfo('link')
    link.create_system = 3
    link.external_attr = (stat.S_IFLNK | 0o777) << 16
    selection = SkillSelection(id='report', version='1.1.0')
    with pytest.raises(HTTPException) as symlink:
        unpack_run_skill(archive([('SKILL.md', '# Skill'), (link, 'target')]), selection, {}, 4096)
    assert symlink.value.status_code == 422
    with pytest.raises(HTTPException) as too_large:
        unpack_run_skill(archive([('SKILL.md', 'x' * 5000)]), selection, {}, 4096)
    assert too_large.value.status_code == 413


def test_catalog_and_run_use_the_current_users_skillhub_identity(monkeypatch):
    parent, hub = 'https://portal.example', 'https://hub.example'
    monkeypatch.setenv('CODEX_EXPLORE_APPS', json.dumps({'skillhub': {'origin': hub, 'secret': '40' * 32}}))
    config = CasSettings(parent, 'https://cas.example', 'owner', {})
    identities = {'portal-a': ('alice', 'a-id', int(time.time()) + 600),
                  'portal-b': ('bob', 'b-id', int(time.time()) + 600)}
    upstream = {'alice': 'a' * 64, 'bob': 'b' * 64}
    exchanged = []
    source = archive([('SKILL.md', '---\nname: report\ndescription: A report skill\n---\nWrite the report.')])

    def handle(request):
        assert str(request.url).startswith(hub + '/')
        if request.url.path == '/skillgx/embed/login':
            assert request.headers.get('origin') == parent and 'cookie' not in request.headers
            encoded = parse_qs(request.content.decode())['grant'][0].split('.')[0]
            subject = json.loads(base64.urlsafe_b64decode(encoded))['sub']
            exchanged.append(subject)
            return httpx.Response(303, headers={'Location': '/',
                                               'Set-Cookie': f'skillhub_cas_session={upstream[subject]}; Path=/'})
        cookie = request.headers['cookie'].split('=', 1)[1]
        owner = next(name for name, credentials in upstream.items() if credentials == cookie)
        private = {'id': 'private-' + owner, 'name': owner, 'version': '1.1.0', 'slug': 'report'}
        if request.url.path == '/api/v1/skills':
            assert request.url.params['scope'] == 'mine'
            return httpx.Response(200, json={'data': {'items': [private], 'nextOffset': None}})
        if not request.url.path.startswith('/api/v1/skills/' + private['id']):
            return httpx.Response(404)
        assert request.url.params['version'] == '1.1.0'
        if request.url.path.endswith('/download'):
            return httpx.Response(200, content=source, headers={'Content-Type': 'application/zip'})
        return httpx.Response(200, json={'data': private})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
            accounts = SimpleNamespace(find_session=identities.get, digest=lambda token: hashlib.sha256(token.encode()).hexdigest())
            state = SimpleNamespace(cas=config, cas_accounts=accounts, skillhub=client, skillhub_sessions={})

            def request(token):
                return SimpleNamespace(app=SimpleNamespace(state=state), cookies={config.session_cookie: token})

            alice = await skill_catalog(request('portal-a'), 'mine', '', 0)
            bob = await skill_catalog(request('portal-b'), 'mine', '', 0)
            assert json.loads(alice.body)['items'][0]['id'] == 'private-alice'
            assert json.loads(bob.body)['items'][0]['id'] == 'private-bob'
            selected = [SkillSelection(id='private-alice', version='1.1.0')]
            with pytest.raises(HTTPException) as denied:
                await prepare_skills(request('portal-b'), selected)
            assert denied.value.status_code == 404
            files, paths = await prepare_skills(request('portal-a'), selected)
            assert len(paths) == len(files) == 1
            assert exchanged == ['alice', 'bob']
            del identities['portal-a']
            with pytest.raises(HTTPException) as revoked:
                await prepare_skills(request('portal-a'), selected)
            assert revoked.value.status_code == 401

    asyncio.run(run())
