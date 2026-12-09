"""Files delivered by Codex outlive the task volume that produced them."""
from __future__ import annotations

import json
import os
import re
from contextlib import closing
from pathlib import PurePosixPath
from time import time
from uuid import NAMESPACE_URL, uuid4, uuid5

from .codex_artifacts import artifact


RETENTION_SECONDS = 15 * 24 * 60 * 60
STAGING_SECONDS = 24 * 60 * 60
DELIVERY_PREFIX = '/workspace/deliveries/'
STAGED_UPLOAD = re.compile(r'/workspace/attachment-([0-9a-f]{32})/[^/]+')


class Deliveries:
    tables = ('delivery_files', 'delivery_links', 'delivery_pending')

    def __init__(self, store, root):
        self.store = store
        self.root = root
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
    def initialize(self):
        order = self.store.order_column
        self.store.initialize([
                f'''CREATE TABLE IF NOT EXISTS delivery_files (
                    {order}
                    id TEXT PRIMARY KEY, account TEXT NOT NULL, source TEXT NOT NULL, name TEXT NOT NULL,
                    size BIGINT NOT NULL, kind TEXT NOT NULL, published BIGINT NOT NULL, expires BIGINT,
                    purged INTEGER NOT NULL DEFAULT 0
                )''',
                'CREATE INDEX IF NOT EXISTS delivery_files_account ON delivery_files(account, expires)',
                '''CREATE TABLE IF NOT EXISTS delivery_links (
                    id TEXT NOT NULL, account TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL,
                    role TEXT NOT NULL, PRIMARY KEY (id, account, thread, turn, role)
                )''',
                'CREATE INDEX IF NOT EXISTS delivery_by_thread ON delivery_links(account, thread, role, turn)',
                f'''CREATE TABLE IF NOT EXISTS delivery_pending (
                    {order}
                    volume TEXT PRIMARY KEY, account TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL,
                    baseline TEXT NOT NULL
                )''',
        ])

    def connect(self):
        return self.store.connect(named_rows=True)

    @staticmethod
    def identifier(path):
        if path.startswith(DELIVERY_PREFIX):
            rest = path[len(DELIVERY_PREFIX):].split('/')
            return rest[0] if len(rest) == 2 and re.fullmatch(r'[0-9a-f]{32}', rest[0]) else None
        match = STAGED_UPLOAD.fullmatch(path)
        return match[1] if match else None

    @staticmethod
    def public(row, now=None):
        path = (DELIVERY_PREFIX + row['id'] + '/' + row['name']) if row['kind'] == 'output' else row['source']
        file = artifact(path, (row['size'],))
        if row['kind'] == 'output':
            file['sourcePath'] = row['source']
        if row['expires'] is not None and row['kind'] == 'output':
            file['expiresAt'] = row['expires'] * 1000
        if row['purged'] or row['expires'] is not None and row['expires'] <= (time() if now is None else now):
            file['expired'] = True
        return file

    def _write(self, file_id, data):
        temporary = self.root / ('.' + uuid4().hex)
        try:
            with temporary.open('xb') as output:
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            temporary.replace(self.root / file_id)
            fd = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            temporary.unlink(missing_ok=True)

    def upload(self, account, name, content):
        file_id = uuid4().hex
        path = f'/workspace/attachment-{file_id}/{name}'
        now = int(time())
        self._write(file_id, content)
        try:
            with closing(self.connect()) as db, db:
                db.execute('''INSERT INTO delivery_files (id,account,source,name,size,kind,published,expires)
                            VALUES (?,?,?,?,?,?,?,?)''',
                           (file_id, account, path, name, len(content), 'upload', now, now + STAGING_SECONDS))
        except Exception:
            (self.root / file_id).unlink(missing_ok=True)
            raise
        return artifact(path, (len(content),))

    def schedule(self, run_volume, account, thread, turn, baseline, policy):
        with closing(self.connect()) as db, db:
            db.execute('''INSERT INTO delivery_pending (volume,account,thread,turn,baseline)
                       VALUES (?,?,?,?,?) ON CONFLICT (volume) DO UPDATE SET baseline=excluded.baseline
                       WHERE delivery_pending.account=excluded.account AND delivery_pending.thread=excluded.thread
                       AND delivery_pending.turn=excluded.turn''',
                       (run_volume, account, thread, turn, json.dumps({'files': baseline, 'policy': policy})))

    def pending(self):
        with closing(self.connect()) as db:
            return db.execute('SELECT * FROM delivery_pending ORDER BY rowid').fetchall()

    def pending_for(self, account, thread):
        with closing(self.connect()) as db:
            return db.execute('SELECT 1 FROM delivery_pending WHERE account=? AND thread=? LIMIT 1',
                              (account, thread)).fetchone() is not None

    def finish(self, run_volume):
        with closing(self.connect()) as db, db:
            db.execute('DELETE FROM delivery_pending WHERE volume=?', (run_volume,))

    def publish(self, account, thread, turn, outputs):
        now = int(time())
        with closing(self.connect()) as db, db:
            for source, data in outputs:
                file_id = uuid5(NAMESPACE_URL, f'codex-delivery/{account}/{turn}/{source}').hex
                if not db.execute('SELECT 1 FROM delivery_files WHERE id=?', (file_id,)).fetchone():
                    self._write(file_id, data)
                db.execute('''INSERT INTO delivery_files (id,account,source,name,size,kind,published,expires)
                            VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING''',
                           (file_id, account, source, PurePosixPath(source).name, len(data),
                            'output', now, now + RETENTION_SECONDS))
                db.execute('INSERT INTO delivery_links VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING',
                           (file_id, account, thread, turn, 'output'))
        return self.list(account, thread, outputs=True, turn=turn, include_expired=True)

    def get(self, account, path, *, content=False):
        file_id = self.identifier(path)
        if not file_id:
            return None
        with closing(self.connect()) as db:
            row = db.execute('SELECT * FROM delivery_files WHERE id=? AND account=?', (file_id, account)).fetchone()
        if row is None:
            return None
        file = self.public(row)
        if file['path'] != path or not content:
            return file if file['path'] == path else None
        if file.get('expired'):
            return file, None
        try:
            return file, (self.root / row['id']).read_bytes()
        except FileNotFoundError:
            return file, None

    def attach(self, account, thread, turn, paths, role='input'):
        with closing(self.connect()) as db, db:
            now = int(time())
            for path in paths:
                file_id = self.identifier(path)
                if not file_id:
                    continue
                db.execute('''INSERT INTO delivery_links
                    SELECT id, account, ?, ?, ? FROM delivery_files WHERE account=? AND id=?
                    AND purged=0 AND (expires IS NULL OR expires>?) ON CONFLICT DO NOTHING''',
                           (thread, turn, role, account, file_id, now))
                db.execute('''UPDATE delivery_files SET expires=NULL WHERE account=? AND id=? AND kind='upload'
                    AND EXISTS (SELECT 1 FROM delivery_links WHERE id=delivery_files.id AND account=delivery_files.account)''',
                           (account, file_id))

    def list(self, account, thread=None, *, outputs=False, turn=None, include_expired=False, latest=False):
        sql = '''SELECT f.*, l.turn, l.role FROM delivery_links AS l JOIN delivery_files f
                    ON f.id=l.id AND f.account=l.account WHERE l.account=?
                    AND (CAST(? AS TEXT) IS NULL OR l.thread=?) AND (CAST(? AS TEXT) IS NULL OR l.turn=?)
                    AND (?=0 OR l.role='output')
                    AND (?=1 OR (f.purged=0 AND (f.expires IS NULL OR f.expires>?)))
                 ORDER BY f.published DESC, f.rowid DESC, CASE WHEN l.role='output' THEN 0 ELSE 1 END'''
        with closing(self.connect()) as db:
            rows = db.execute(sql, (account, thread, thread, turn, turn, int(outputs), int(include_expired), int(time()))).fetchall()
        if latest and rows:
            rows = [row for row in rows if row['turn'] == rows[0]['turn']]
        found = {}
        for row in rows:
            file = self.public(row)
            if row['role'] == 'output':
                file['turnId'] = row['turn']
            found.setdefault(file['path'], file)
        return list(found.values())

    def continuation(self, account, thread):
        # Codex uses time-ordered UUIDv7 turn IDs. A newer explicit input starts a new file context.
        sql = '''WITH linked AS (
                    SELECT f.*, f.rowid AS file_order, l.turn,
                           CASE WHEN l.role='output' THEN 'output' ELSE 'source' END AS context_role
                    FROM delivery_links l JOIN delivery_files f ON f.id=l.id AND f.account=l.account
                    WHERE l.account=? AND l.thread=? AND (l.role IN ('output','selected')
                          OR (l.role='input' AND f.kind='upload'))
                 ), source_turn AS (
                    SELECT MAX(turn) AS id FROM linked WHERE context_role='source'
                 ), output_turn AS (
                    SELECT MAX(turn) AS id FROM linked, source_turn s WHERE context_role='output'
                        AND (s.id IS NULL OR turn>=s.id)
                 )
                 SELECT linked.* FROM linked, source_turn s, output_turn o
                 WHERE (context_role='source' AND turn=s.id) OR (context_role='output' AND turn=o.id)
                 ORDER BY CASE WHEN context_role='source' THEN 0 ELSE 1 END, published DESC, file_order DESC'''
        with closing(self.connect()) as db:
            rows = db.execute(sql, (account, thread)).fetchall()
        return [(self.public(row), row['context_role']) for row in rows]

    def fork(self, account, source, target, turns):
        with closing(self.connect()) as db, db:
            db.executemany('''INSERT INTO delivery_links
                SELECT id, account, ?, turn, role FROM delivery_links WHERE account=? AND thread=? AND turn=?
                ON CONFLICT DO NOTHING''',
                           ((target, account, source, turn) for turn in turns))

    def staged(self, account):
        with closing(self.connect()) as db:
            rows = db.execute('''SELECT * FROM delivery_files
                WHERE account=? AND kind='upload' AND purged=0 AND expires>?
                ORDER BY published DESC''', (account, int(time()))).fetchall()
        return [self.public(row) for row in rows]

    def delete_thread(self, account, thread):
        with closing(self.connect()) as db, db:
            if not self.store.postgres:
                db.execute('BEGIN IMMEDIATE')
            rows = db.execute('''SELECT DISTINCT f.* FROM delivery_files f JOIN delivery_links l
                ON l.account=f.account AND l.id=f.id WHERE l.account=? AND l.thread=? AND NOT EXISTS (
                  SELECT 1 FROM delivery_links other WHERE other.account=l.account AND other.id=l.id AND other.thread<>l.thread
                )''', (account, thread)).fetchall()
            db.execute('DELETE FROM delivery_links WHERE account=? AND thread=?', (account, thread))
            db.executemany('UPDATE delivery_files SET expires=? WHERE id=?', ((int(time()), row['id']) for row in rows))
        removed = self.purge([row['id'] for row in rows])
        return removed, [self.public(row)['path'] for row in rows]

    def purge(self, ids=None):
        removed = 0
        with closing(self.connect()) as db, db:
            rows = (db.execute('SELECT id,kind FROM delivery_files WHERE purged=0 AND expires<=? LIMIT 256', (int(time()),))
                    if ids is None else (row for file_id in ids for row in db.execute(
                        'SELECT id,kind FROM delivery_files WHERE id=? AND purged=0', (file_id,))))
            for row in rows:
                try:
                    (self.root / row['id']).unlink()
                    removed += 1
                except FileNotFoundError:
                    pass
                except OSError:
                    continue
                db.execute('UPDATE delivery_files SET purged=1 WHERE id=?', (row['id'],))
        return removed
