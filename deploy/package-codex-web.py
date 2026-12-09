"""Package a VITE_CODEX_HOME=1 frontend and the native Codex web overlay."""
import argparse
import io
import tarfile
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('output', type=Path)
args = parser.parse_args()
root = Path(__file__).resolve().parents[1]
dist = root / 'frontend' / 'dist'
if not (dist / 'index.html').is_file() or not list((dist / 'assets').glob('CodexPage-*.js')):
    parser.error('Build frontend with VITE_CODEX_HOME=1 before packaging.')

nginx = (root / 'frontend' / 'nginx.conf').read_text(encoding='utf-8')
start = nginx.index('    location /api/')
end = nginx.index('    location /health')
codex = nginx[start:end].replace('location /api/', 'location ^~ /api/v1/codex/').replace(
    'proxy_pass http://skillgo_api;', 'set $codex_origin http://codex-independent:8000;\n      proxy_pass $codex_origin;'
)
cas_callback = codex.replace('location ^~ /api/v1/codex/ {',
                             'location = /api/v1/codex/auth/callback {\n      access_log off;')
config = (nginx[:start] + cas_callback + codex + nginx[start:]).encode()

with tarfile.open(args.output, 'w:gz') as archive:
    preloaded = tarfile.TarInfo('office-packages')
    preloaded.type = tarfile.DIRTYPE
    preloaded.mode = 0o755
    archive.addfile(preloaded)
    for name in ('codex_web.py', 'codex_app_server.py', 'codex_history.py', 'codex_artifacts.py',
                 'codex_deliveries.py', 'codex_dashboard.py', 'codex_vision.py', 'codex_skillhub.py', 'codex_metadata.py',
                 'codex_metadata_migrate.py', 'codex_cas.py', 'codex_projects.py', 'codex_project_directory.py',
                 'codex_project_chat.py', 'codex_project_plan.py', 'codex_web_fetch.py', 'codex_chat_provider.py'):
        archive.add(root / 'backend' / 'app' / name, arcname=name)
    for name in ('compose.codex-standalone.yaml', 'compose.codex-home.yaml'):
        archive.add(root / 'deploy' / name, arcname=name)
    for name in ('Portal.Dockerfile', 'Workspace.Dockerfile', 'WorkspaceUpgrade.Dockerfile',
                 'CommandCapacity.Dockerfile', 'bwrap-capacity.py',
                 'workspace-office.lock', 'Preview.Dockerfile', 'PreviewDependencies.Dockerfile',
                 'Proxy.Dockerfile', 'squid.conf', 'office_preview.py', 'codex-docx.py'):
        archive.add(root / 'deploy' / 'codex-standalone' / name, arcname=name)
    packages = {
        'annotated-doc', 'annotated-types', 'anyio', 'certifi', 'charset-normalizer', 'click', 'docker',
        'fastapi', 'h11', 'httpcore', 'httpx', 'idna', 'pydantic', 'pydantic-core', 'python-multipart',
        'psycopg', 'psycopg-binary', 'pypinyin', 'requests', 'starlette', 'typing-extensions', 'typing-inspection', 'urllib3', 'uvicorn',
    }
    locked = (root / 'backend' / 'requirements.lock').read_text().splitlines()
    lock = '\n'.join(entry for entry in locked if entry.split('==', 1)[0].lower().replace('_', '-') in packages)
    entry = tarfile.TarInfo('requirements.lock')
    data = (lock + '\n').encode()
    entry.size = len(data)
    entry.mode = 0o644
    archive.addfile(entry, io.BytesIO(data))
    archive.add(dist, arcname='dist')
    entry = tarfile.TarInfo('nginx.conf')
    entry.size = len(config)
    entry.mode = 0o644
    archive.addfile(entry, io.BytesIO(config))
