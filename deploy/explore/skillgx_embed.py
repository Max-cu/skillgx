"""Validate one-use SkillGX login grants without changing an app's CAS flow."""
import base64
import hmac
import json
import os
import re
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


LOGIN = '/skillgx/embed/login'
HOME = '/?skillgx=1'
MAX_AGE = 8 * 60 * 60
_NONCE = re.compile(r'[A-Za-z0-9_-]{32}')
_STYLES = Path(__file__).with_suffix('.css')


class EmbedError(Exception):
    pass


def parent_origin():
    return os.environ.get('SKILLGX_EMBED_PARENT', '')


def child_origin():
    return os.environ.get('SKILLGX_EMBED_CHILD', '')


def frame_allowed(handler):
    url = urlsplit(handler.path)
    return bool(parent_origin()) and (
        url.path == LOGIN or (url.path == '/' and url.query == 'skillgx=1')
    )


def read_grant(handler, application):
    if not parent_origin() or handler.headers.get('Origin') != parent_origin():
        raise EmbedError('请求来源无效。')
    if (handler.headers.get('Transfer-Encoding')
            or handler.headers.get('Content-Type') != 'application/x-www-form-urlencoded'):
        raise EmbedError('请求格式无效。')
    try:
        count = int(handler.headers.get('Content-Length', 0))
        if not 0 < count <= 2048:
            raise ValueError()
        fields = parse_qs(handler.rfile.read(count).decode('ascii'), strict_parsing=True, max_num_fields=1)
        proof, = fields['grant']
        payload, signature = proof.split('.')
        path = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'skillgx-explore.key'
        secret = bytes.fromhex(path.read_text().strip())
        expected = hmac.digest(secret, payload.encode('ascii'), 'sha256').hex()
        if len(secret) < 32 or not hmac.compare_digest(expected, signature):
            raise ValueError()
        grant = json.loads(base64.b64decode(payload, altchars=b'-_', validate=True))
        now = int(time.time())
        if (grant['aud'] != application or not _NONCE.fullmatch(grant['nonce'])
                or not isinstance(grant['sub'], str) or not 0 < len(grant['sub']) <= 180
                or not grant['sub'].isprintable()
                or not now < grant['exp'] <= now + 45
                or not grant['exp'] <= grant['session_exp'] <= now + MAX_AGE):
            raise ValueError()
        return grant
    except (KeyError, ValueError, TypeError, OSError):
        raise EmbedError('登录凭证无效或已过期，请重试。') from None


def consume(connection, grant):
    connection.execute('CREATE TABLE IF NOT EXISTS skillgx_embed_grants (nonce TEXT PRIMARY KEY, expires INTEGER)')
    connection.execute('DELETE FROM skillgx_embed_grants WHERE expires<=?', (int(time.time()),))
    if not connection.execute('INSERT OR IGNORE INTO skillgx_embed_grants VALUES (?,?)',
                              (grant['nonce'], grant['exp'])).rowcount:
        raise EmbedError('登录凭证已使用，请重试。')
    # The calling application creates its native session in the same transaction.
    return max(1, grant['session_exp'] - int(time.time()))


def page(html):
    origin = json.dumps(parent_origin()).replace('<', '\\u003c')
    header = '''
<script>
window.skillgxEmbedded = true;
window.skillgxReport = (state, message) => window.parent.postMessage({
  type: "skillgx-explore-" + state, message
}, %s);
</script>
''' % origin
    return html.replace(b'</head>', b'<style>' + _STYLES.read_bytes() + b'</style>' + header.encode() + b'</head>', 1)


def error_page(message):
    message = json.dumps(message, ensure_ascii=True).replace('<', '\\u003c')
    html = b'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>'
    html += ('<body><script>window.skillgxReport("error", %s)</script></body></html>' % message).encode()
    return page(html)
