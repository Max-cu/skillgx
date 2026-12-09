"""Stage the SkillGX embed adapters against the three existing Python gateways."""
import argparse
from pathlib import Path
from shutil import copyfile


def replace(source, before, after):
    if source.count(before) != 1:
        raise ValueError(f'Gateway source changed at {before!r}')
    return source.replace(before, after)


def adjust_login_script(source, drawing):
    source = replace(source, '  const login = () => {', '''  const login = () => {
    if (window.skillgxEmbedded) {
      window.skillgxReport("error", "应用会话已失效，请重试。");
      return;
    }''')
    if drawing:
        source = replace(source, '''      redirecting = true;
      location.assign('/api/auth/login?service=' + encodeURIComponent(service));''', '''      redirecting = true;
      login();''')
    ready = "    await loadScript('/drawing.js?v=2');await loadScript('/app.js?v=14');" if drawing else "    await loadScript('/motion.js');"
    source = replace(source, ready, ready + '''
    if (window.skillgxEmbedded) window.skillgxReport("ready");''')
    error = '  const showError = message => {'
    return replace(source, error, error + '''
    if (window.skillgxEmbedded) {
      window.skillgxReport("error", message);
      return;
    }''')


def aippt(gateway, script):
    gateway = replace(gateway, 'class Store:', '''import skillgx_embed as embed


class Store:''')
    gateway = replace(gateway, '    def user(self, token):', '''    def embed_session(self, grant, previous):
        token = secrets.token_urlsafe(32)
        with self.connect() as db:
            ttl = embed.consume(db, grant)
            if previous:
                db.execute('DELETE FROM sessions WHERE id=?', (digest(previous),))
            db.execute('INSERT INTO sessions VALUES (?, ?, ?, ?)',
                       (digest(token), grant['sub'], '', time.time() + ttl))
        return token, ttl

    def user(self, token):''')
    gateway = replace(gateway, "        self.send_header('X-Frame-Options', 'DENY')", """        if embed.frame_allowed(self):
            self.send_header('Content-Security-Policy', 'frame-ancestors ' + embed.parent_origin())
        else:
            self.send_header('X-Frame-Options', 'DENY')""")
    gateway = replace(gateway, "        if parsed.path == '/api/auth/login' and self.command == 'GET':", """        if parsed.path == embed.LOGIN and self.command == 'POST':
            try:
                grant = embed.read_grant(self, 'aippt')
                if config['allowed_users'] and grant['sub'] not in config['allowed_users']:
                    raise embed.EmbedError('当前账号未开通 PPT 服务。')
                name = config['cookie_name']
                token, ttl = self.server.store.embed_session(grant, self.cookies().get(name))
                return self.redirect(embed.HOME, [self.cookie(name, token, ttl)])
            except embed.EmbedError as error:
                return self.respond(403, embed.error_page(str(error)), 'text/html; charset=utf-8')
        if parsed.path == '/api/auth/login' and self.command == 'GET':""")
    gateway = replace(gateway, '        self.respond(200, data, kind)', '''        if name == 'index.html' and embed.frame_allowed(self):
            if not username:
                return self.respond(401, embed.error_page('应用会话已失效，请重试。'), kind)
            data = embed.page(data)
        self.respond(200, data, kind)''')
    return {'gateway.py': gateway, 'auth-ui.js': adjust_login_script(script, False)}


def cas_auth(source):
    source = replace(source, 'class CasAuth:', '''import skillgx_embed as embed


class CasAuth:''')
    return replace(source, '    def logout(self, headers):', '''    def embed_session(self, grant, headers):
        token = secrets.token_hex(32)
        with self.db() as con:
            ttl = embed.consume(con, grant)
            if previous := self.token(headers):
                con.execute('DELETE FROM auth_sessions WHERE token_hash=?',
                            (hashlib.sha256(previous.encode()).hexdigest(),))
            con.execute('INSERT INTO auth_sessions VALUES (?,?,?)',
                        (hashlib.sha256(token.encode()).hexdigest(), grant['sub'], time.time() + ttl))
        return self.cookie(token, ttl)

    def logout(self, headers):''')


def embed_login(application, auth, method):
    return f'''        if path == embed.LOGIN and self.command == 'POST':
            try:
                grant = embed.read_grant(self, {application!r})
                self.auth_cookie = {auth}.embed_session(grant, self.headers)
                return self.redirect(embed.HOME)
            except embed.EmbedError as error:
                return self.{method}(403, embed.error_page(str(error)), 'text/html; charset=utf-8')
'''


def drawing(gateway, auth, script, html):
    gateway = replace(gateway, 'from cas_auth import CasAuth, AuthError',
                      'from cas_auth import CasAuth, AuthError\nimport skillgx_embed as embed')
    gateway = replace(gateway, "        self.send_header('Referrer-Policy', 'same-origin')", """        self.send_header('Referrer-Policy', 'same-origin')
        if embed.frame_allowed(self):
            self.send_header('Content-Security-Policy', 'frame-ancestors ' + embed.parent_origin())""")
    gateway = replace(gateway, '    def respond(self, status, data):\n        body = json.dumps(data, ensure_ascii=False).encode()',
                      '''    def respond(self, status, data):
        return self.embed_reply(status, json.dumps(data, ensure_ascii=False).encode(),
                                'application/json; charset=utf-8')

    def embed_reply(self, status, body, content_type):''')
    gateway = replace(gateway, "        self.send_header('Content-Type', 'application/json; charset=utf-8')",
                      "        self.send_header('Content-Type', content_type)")
    gateway = replace(gateway, "        if self.command == 'POST' and path.startswith('/api/auth/'):", embed_login('drawing', 'AUTH', 'embed_reply') +
                      "        if self.command == 'POST' and path.startswith('/api/auth/'):")
    gateway = replace(gateway, "        return super().do_HEAD() if self.command == 'HEAD' else super().do_GET()", '''        if path == '/' and embed.frame_allowed(self):
            if not self.owner_id:
                return self.embed_reply(401, embed.error_page('应用会话已失效，请重试。'), 'text/html; charset=utf-8')
            return self.embed_reply(200, embed.page(target.read_bytes()), 'text/html; charset=utf-8')
        return super().do_HEAD() if self.command == 'HEAD' else super().do_GET()''')
    html = replace(html, 'src="auth.js?v=2"', 'src="auth.js?v=3"')
    return {'backend/server.py': gateway, 'backend/cas_auth.py': cas_auth(auth),
            'dist/auth.js': adjust_login_script(script, True), 'dist/index.html': html}


def procurement(gateway, auth):
    gateway = replace(gateway, 'from cas_auth import AuthError, CasAuth',
                      'from cas_auth import AuthError, CasAuth\nimport skillgx_embed as embed')
    policies = ("frame-ancestors 'none'; base-uri 'none'", "base-uri 'none'")
    for policy in policies:
        header = f'''        self.send_header('Content-Security-Policy', "{policy}")'''
        if header in gateway:
            gateway = replace(gateway, header,
                              f'''        if embed.frame_allowed(self):
            self.send_header('Content-Security-Policy', f"frame-ancestors {{embed.parent_origin()}}; base-uri 'none'")
        else:
    {header}''')
            break
    else:
        raise ValueError('Procurement gateway frame policy changed')
    gateway = replace(gateway, '        auth = self.server.auth\n', '        auth = self.server.auth\n' +
                      embed_login('procurement', 'auth', 'reply'))
    gateway = replace(gateway, "        if self.command == 'POST' and self.headers.get('Origin') != auth.origin:", '''        origin = self.headers.get('Origin')
        embed_post = (auth.is_embed_request(self.headers) and origin == embed.child_origin()
                      and (path in ('/api/jobs', '/api/auth/logout') or path.startswith('/api/jobs/')))
        if self.command == 'POST' and origin != auth.origin and not embed_post:''')
    gateway = replace(gateway, '''        if path == '/':
            # Process''', '''        if path == '/':
            if embed.frame_allowed(self):
                if not user:
                    return self.reply(401, embed.error_page('应用会话已失效，请重试。'), 'text/html; charset=utf-8')
                template = (DIST / 'index.html').read_text(encoding='utf-8')
                template = template.replace('<!--CAS_ACCOUNT-->', escape(user))
                template = template.replace('</body>',
                    '<script>document.addEventListener("DOMContentLoaded", '
                    '() => window.skillgxReport("ready"), { once: true });</script></body>', 1)
                return self.reply(200, embed.page(template.encode()), 'text/html; charset=utf-8')
            # Process''')
    auth = cas_auth(auth)
    auth = replace(auth, '    def token(self, headers):', '''    def is_embed_request(self, headers):
        target = urllib.parse.urlsplit(embed.child_origin())
        return bool(target.netloc) and headers.get('Host') == target.netloc

    def embed_cookie(self, token='', expires=TTL):
        secure = '; Secure' if embed.child_origin().startswith('https://') else ''
        return f'{COOKIE}_embed={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={expires}{secure}'

    def token(self, headers):''')
    auth = replace(auth, "            token = cookies[COOKIE].value if COOKIE in cookies else ''",
                   "            name = COOKIE + '_embed' if self.is_embed_request(headers) else COOKIE\n"
                   "            token = cookies[name].value if name in cookies else ''")
    auth = replace(auth, '        return self.cookie(token, ttl)', '        return self.embed_cookie(token, ttl)')
    auth = replace(auth, '        return self.cookie(expires=0)',
                   '        return self.embed_cookie(expires=0) if self.is_embed_request(headers) else self.cookie(expires=0)')
    return {'backend/server.py': gateway, 'backend/cas_auth.py': auth}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('aippt', type=Path)
    parser.add_argument('drawing', type=Path)
    parser.add_argument('procurement', type=Path)
    parser.add_argument('stage', type=Path)
    args = parser.parse_args()

    def read(root, paths):
        return [(root / path).read_text(encoding='utf-8') for path in paths]

    backend = ('backend/server.py', 'backend/cas_auth.py')
    applications = (
        ('aippt', aippt(*read(args.aippt, ('gateway.py', 'auth-ui.js'))), 'skillgx_embed.py'),
        ('drawing', drawing(*read(args.drawing, (*backend, 'dist/auth.js', 'dist/index.html'))),
         'backend/skillgx_embed.py'),
        ('procurement', procurement(*read(args.procurement, backend)), 'backend/skillgx_embed.py'),
    )
    for name, files, common in applications:
        for path, content in files.items():
            target = args.stage / name / path
            target.parent.mkdir(parents=True, exist_ok=True)
            if target.suffix == '.py':
                compile(content, path, 'exec')
            target.write_text(content, encoding='utf-8')
        copyfile(Path(__file__).with_name('skillgx_embed.py'), args.stage / name / common)
        copyfile(Path(__file__).with_name('skillgx_embed.css'), (args.stage / name / common).with_suffix('.css'))


if __name__ == '__main__':
    main()
