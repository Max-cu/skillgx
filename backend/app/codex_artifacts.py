"""Persist generated-file metadata for the Codex browser client."""
from __future__ import annotations

import json
import re
from collections import Counter
from contextlib import closing
from pathlib import PurePosixPath
from time import time_ns
from urllib.parse import unquote


TEXT_EXTENSIONS = {'.txt', '.md', '.json', '.yaml', '.yml', '.xml', '.html', '.css', '.js', '.ts', '.tsx',
                   '.py', '.sh', '.sql', '.toml', '.log'}
PREVIEW_EXTENSIONS = {'.docx', '.ppt', '.pptx', '.pdf', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif',
                      '.xlsx', '.csv', '.tsv'} | TEXT_EXTENSIONS
MAX_ARTIFACTS = 24
EXPORT_DIRS = ('exports', 'output', 'outputs')
EXPORT_LOCATIONS = tuple((name,) for name in EXPORT_DIRS) + tuple(('skill', name) for name in EXPORT_DIRS)


def artifact(path, data):
    file = PurePosixPath(path)
    return {'path': path, 'name': file.name, 'size': data[0], 'previewable': file.suffix.lower() in PREVIEW_EXTENSIONS}


def changed_files(before, after):
    changed = ((path, data) for path, data in after.items() if before.get(path) != data)
    return [artifact(path, data) for path, data in sorted(changed, key=lambda entry: entry[1][1], reverse=True)[:MAX_ARTIFACTS]]


DELIVERY_FORMAT = re.compile(r'(?<![a-z0-9])(?:pptx?|docx|xlsx|pdf|csv|zip)(?![a-z0-9])|幻灯片|演示文稿', re.I)
DELIVERY_ACTION = re.compile(r'生成|制作|做[一个份套]|写[一个份套]|转(?:换(?:成|为)?|成|为)|导出|输出|交付|另存为|格式为|'
                             r'给我(?=\s*(?:[一两\d]|\.?(?:pptx?|docx|xlsx|pdf|csv|zip)(?![a-z0-9])))|'
                             r'\b(?:create|generate|export|deliver)\b', re.I)
INPUT_ACTION = re.compile(r'(?<!不)读取|读入|解析|打开|参考|基于|输入|(?<![a-z])(?:using|read|parse)\b', re.I)
FINAL_ONLY = re.compile(r'只(?:需|要|用)?(?:给我|交付|输出|保留)|(?:交付|给我)最终|only (?:deliver|return|the final)', re.I)
FINAL_LINK = re.compile(r'(?<!!)\[[^\]\n]*\]\(<?((?:sandbox:)?/workspace/[^)\n>]+)>?\)|`([^`\n]+)`')
FINAL_NAME = re.compile(r'最终|定稿|(?<![a-z])final(?![a-z])', re.I)
DOCUMENT_REQUEST = re.compile(r'报告|文档|表格|演示文稿|幻灯片|\b(?:report|document|deck|spreadsheet)\b', re.I)
DELEGATED_OUTPUT = re.compile(
    r'(?:保存(?:到|为|至)?|写入|输出(?:到|为|至)?|生成到|另存为|\b(?:save|write|export)(?:\s+(?:as|to))?)'
    r'\s*[：:]?\s*[<\x22\x27\x60]?(?:sandbox:)?(/workspace/[^\r\n<>\x22\x27\x60]*?'
    r'\.(?:docx|pptx?|xlsx|pdf|csv|zip|md|html))(?=$|[\s<>\x22\x27\x60,;，。；、)）]|[.:](?![\w.]))', re.I)
DOCX_COMMAND_OUTPUT = re.compile(r'(?<![\w-])codex-docx\s+[\x22\x27]?(/workspace/[^\r\n<>\x22\x27\x60]+?\.docx)'
                                 r'(?=$|[\s\x22\x27\x60;|&),.，。])', re.I)


def delivery_policy(prompt):
    # Ignore UI hints such as [PPT风格：Default].
    request = re.sub(r'\[[^\[\]\n]*[：:][^\[\]\n]*\]', '', prompt)
    formats = []
    for clause in re.split(r'[\n，,。；;！？!?]', request):
        actions = list(DELIVERY_ACTION.finditer(clause))
        if not actions:
            continue
        destination = INPUT_ACTION.split(clause[actions[-1].end():], maxsplit=1)[0]
        for match in DELIVERY_FORMAT.finditer(destination):
            name = match[0].lower()
            if name in {'幻灯片', '演示文稿'} or (name == 'ppt' and destination[match.start() - 1:match.start()] != '.'):
                name = 'pptx'
            formats.append('.' + name)
    return {'formats': list(dict.fromkeys(formats)), 'final_only': bool(FINAL_ONLY.search(request))}


def delivery_references(reply):
    return list(dict.fromkeys(unquote((match[1] or match[2]).removeprefix('sandbox:'))
                              for match in FINAL_LINK.finditer(reply)))[:MAX_ARTIFACTS * 2]


def declared_delivery_paths(policy):
    for reference in policy.get('references', ()) if policy else ():
        if len(reference) > 3000 or any(ord(char) < 32 for char in reference):
            continue
        path = PurePosixPath(reference)
        if not path.is_absolute():
            path = PurePosixPath('/workspace') / path
        parts = path.parts[2:]
        if path.parts[:2] == ('/', 'workspace') and parts and not any(
                part.startswith('.') or len(part.encode('utf-8')) > 255 for part in parts):
            if parts[0] not in {'inputs', 'home'} and path.suffix:
                yield str(path)


def delegated_delivery_paths(request, policy, agents):
    if policy['final_only'] or not (DELIVERY_ACTION.search(request) or '生产' in request):
        return []
    if not (policy['formats'] or DOCUMENT_REQUEST.search(request)):
        return []
    refs = DELEGATED_OUTPUT.findall(request)
    for agent in agents:
        task = agent.get('task', '')[:480]
        assigned = [*DELEGATED_OUTPUT.findall(task), *DOCX_COMMAND_OUTPUT.findall(task)]
        for step in agent.get('steps', ()):
            if step.get('type') == 'commandExecution' and step.get('exitCode') == 0:
                assigned.extend(DOCX_COMMAND_OUTPUT.findall(step.get('command', '')))
        if not assigned and agent.get('status') == 'completed':
            assigned = [reference for reference in delivery_references(agent.get('result', ''))
                        if reference.startswith('/workspace/')]
        refs.extend(assigned)
    paths = declared_delivery_paths({'references': refs})
    return list(dict.fromkeys(path for path in paths
                              if not policy['formats'] or PurePosixPath(path).suffix.lower() in policy['formats']))


def missing_delivery_paths(policy, files):
    delivered = {file.get('sourcePath') for file in files if file['size'] > 0}
    return [PurePosixPath(path).name for path in policy.get('expected_paths', ()) if path not in delivered]


def missing_delivery_formats(policy, files):
    delivered = {PurePosixPath(file['name']).suffix.lower() for file in files if file['size'] > 0}
    return [extension.upper().lstrip('.') for extension in policy['formats'] if extension not in delivered]


def select_deliveries(before, after, policy):
    after = {path: values for path, values in after.items() if not path.startswith('/workspace/inputs/steer-')}
    if policy and policy.get('presented'):
        return [artifact(path, after[path]) for path in policy['presented'] if path in after and after[path][0] > 0]
    if not policy or not (policy['formats'] or policy['final_only'] or policy.get('references')):
        return changed_files(before, after)

    candidates = {path: data for path, data in after.items()
                  if before.get(path) != data and data[0] > 0 and not path.startswith('/workspace/inputs/')}
    by_name = {}
    for path in candidates:
        by_name.setdefault(PurePosixPath(path).name, []).append(path)

    linked = [path for path in declared_delivery_paths(policy) if path in candidates]
    for reference in policy.get('references', ()):
        if len(by_name.get(reference, ())) == 1:
            linked.extend(by_name[reference])

    if not policy['formats']:
        if not linked and not policy['final_only']:
            return changed_files(before, after)
        if not linked and len(candidates) == 1:
            linked = list(candidates)
        return [artifact(path, candidates[path]) for path in list(dict.fromkeys(linked))[:MAX_ARTIFACTS]]

    def fallback_rank(path):
        relative = PurePosixPath(path).parts[2:]
        return (any(part in EXPORT_DIRS for part in relative[:-1]), bool(FINAL_NAME.search(relative[-1])), len(relative) == 1,
                candidates[path][1], path)

    chosen = []
    for extension in policy['formats']:
        matches = [path for path in candidates if PurePosixPath(path).suffix.lower() == extension]
        final = [path for path in linked if path in matches]
        chosen.extend(final or ([max(matches, key=fallback_rank)] if matches else []))
    return [artifact(path, candidates[path]) for path in list(dict.fromkeys(chosen))[:MAX_ARTIFACTS]]


def present_paths(arguments):
    paths = arguments.get('paths') if isinstance(arguments, dict) and set(arguments) == {'paths'} else None
    if not isinstance(paths, list) or not 1 <= len(paths) <= MAX_ARTIFACTS:
        raise ValueError('请提供本轮要交付的文件路径。')
    normalized = []
    for path in paths:
        if (not isinstance(path, str) or len(path) > 512 or '\\' in path or
                any(ord(char) < 32 for char in path)):
            raise ValueError('交付路径无效。')
        file = PurePosixPath(path)
        if not file.is_absolute():
            file = PurePosixPath('/workspace') / file
        if (file.parts[:2] != ('/', 'workspace') or len(file.parts) <= 2 or
                file.parts[2] in {'home', 'inputs'} or any(part.startswith('.') for part in file.parts[2:])):
            raise ValueError('只能交付本轮工作区中的成品文件。')
        normalized.append(str(file))
    return list(dict.fromkeys(normalized))


class ArtifactIndex:
    pin_schema = '''CREATE TABLE IF NOT EXISTS thread_pins (
        volume TEXT NOT NULL, thread TEXT NOT NULL, pinned_at BIGINT NOT NULL,
        PRIMARY KEY (volume, thread))'''
    tables = ('turns', 'turn_summaries', 'thread_files', 'thread_titles', 'turn_attachments', 'fork_history', 'thread_pins')

    def __init__(self, store):
        self.store = store

    def initialize(self):
        order = self.store.order_column
        self.store.initialize([
            f'''CREATE TABLE IF NOT EXISTS turns (
                {order}
                volume TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL, items TEXT NOT NULL,
                PRIMARY KEY (volume, thread, turn))''',
            '''CREATE TABLE IF NOT EXISTS turn_summaries (
                volume TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL, summary TEXT NOT NULL,
                PRIMARY KEY (volume, thread, turn))''',
            '''CREATE TABLE IF NOT EXISTS thread_files (
                volume TEXT NOT NULL, path TEXT NOT NULL, thread TEXT, version TEXT NOT NULL,
                PRIMARY KEY (volume, path))''',
            'CREATE INDEX IF NOT EXISTS thread_files_owner ON thread_files(volume, thread)',
            '''CREATE TABLE IF NOT EXISTS thread_titles (
                volume TEXT NOT NULL, thread TEXT NOT NULL, title TEXT NOT NULL,
                PRIMARY KEY (volume, thread))''',
            self.pin_schema,
            '''CREATE TABLE IF NOT EXISTS turn_attachments (
                volume TEXT NOT NULL, thread TEXT NOT NULL, turn TEXT NOT NULL, items TEXT NOT NULL,
                PRIMARY KEY (volume, thread, turn))''',
            f'''CREATE TABLE IF NOT EXISTS fork_history (
                {order}
                volume TEXT NOT NULL, thread TEXT NOT NULL, source_turns TEXT NOT NULL,
                PRIMARY KEY (volume, thread))''',
        ])

    def titles(self, volume):
        with closing(self.store.connect()) as db:
            return dict(db.execute('SELECT thread, title FROM thread_titles WHERE volume=?', (volume,)))

    def save_title(self, volume, thread, title):
        with closing(self.store.connect()) as db, db:
            db.execute('INSERT INTO thread_titles VALUES (?,?,?) ON CONFLICT DO NOTHING', (volume, thread, title))

    def pins(self, volume):
        with closing(self.store.connect()) as db:
            return [thread for (thread,) in db.execute(
                'SELECT thread FROM thread_pins WHERE volume=? ORDER BY pinned_at DESC,thread', (volume,))]

    def set_pin(self, volume, thread, pinned):
        with closing(self.store.connect()) as db, db:
            if pinned:
                db.execute('INSERT INTO thread_pins VALUES (?,?,?) ON CONFLICT DO NOTHING', (volume, thread, time_ns()))
            else:
                db.execute('DELETE FROM thread_pins WHERE volume=? AND thread=?', (volume, thread))

    def save_attachments(self, volume, thread, turn, paths, text, references=(), reply_quote=None, files=None):
        with closing(self.store.connect()) as db, db:
            if files is None:
                files = []
                for path in paths:
                    row = db.execute('SELECT version FROM thread_files WHERE volume=? AND path=?', (volume, path)).fetchone()
                    if row:
                        files.append(artifact(path, json.loads(row[0])))
            db.execute('''INSERT INTO turn_attachments VALUES (?,?,?,?)
                       ON CONFLICT (volume, thread, turn) DO UPDATE SET items=excluded.items''',
                       (volume, thread, turn, json.dumps({'files': files, 'text': text, 'references': list(references),
                                                         'replyQuote': reply_quote})))
        return files

    def attachments(self, volume, thread):
        with closing(self.store.connect()) as db:
            return {turn: json.loads(items) for turn, items in db.execute(
                'SELECT turn, items FROM turn_attachments WHERE volume=? AND thread=?', (volume, thread))}

    def save_steer(self, volume, thread, turn, item):
        with closing(self.store.connect()) as db, db:
            key = (volume, thread, turn)
            row = db.execute('SELECT items FROM turn_attachments WHERE volume=? AND thread=? AND turn=?', key).fetchone()
            if row is None:
                return
            info = json.loads(row[0])
            info.setdefault('steers', {})[item['itemId']] = item
            db.execute('UPDATE turn_attachments SET items=? WHERE volume=? AND thread=? AND turn=?',
                       (json.dumps(info), *key))

    def save_fork(self, volume, thread, parent, turns):
        with closing(self.store.connect()) as db, db:
            db.execute('INSERT INTO fork_history (volume,thread,source_turns) VALUES (?,?,?)',
                       (volume, thread, json.dumps(turns)))
            for turn in turns:
                for table in ('turn_attachments', 'turn_summaries', 'turns'):
                    payload = "summary" if table == "turn_summaries" else "items"
                    db.execute(f'INSERT INTO {table} (volume,thread,turn,{payload}) SELECT volume, ?, turn, '
                               f'{payload} FROM {table} '
                               'WHERE volume=? AND thread=? AND turn=?', (thread, volume, parent, turn['id']))

    def fork_ids(self, volume):
        with closing(self.store.connect()) as db:
            return [row[0] for row in db.execute('SELECT thread FROM fork_history WHERE volume=? ORDER BY rowid DESC', (volume,))]

    def fork_turns(self, volume, thread):
        with closing(self.store.connect()) as db:
            row = db.execute('SELECT source_turns FROM fork_history WHERE volume=? AND thread=?', (volume, thread)).fetchone()
            return json.loads(row[0]) if row else []

    def register_upload(self, volume, path, version):
        with closing(self.store.connect()) as db, db:
            db.execute('INSERT INTO thread_files VALUES (?,?,NULL,?)', (volume, path, json.dumps(version)))

    def attach(self, volume, thread, paths):
        with closing(self.store.connect()) as db, db:
            db.executemany('UPDATE thread_files SET thread=? WHERE volume=? AND path=? AND thread IS NULL',
                           ((thread, volume, path) for path in paths))

    def record_created(self, volume, thread, before, after):
        with closing(self.store.connect()) as db, db:
            db.executemany('INSERT INTO thread_files VALUES (?,?,?,?) ON CONFLICT DO NOTHING',
                           ((volume, path, thread, json.dumps(version)) for path, version in after.items()
                            if path not in before))
            db.executemany('''UPDATE thread_files SET version=? WHERE volume=? AND path=? AND thread=? AND version=?''',
                           ((json.dumps(version), volume, path, thread, json.dumps(before[path]))
                            for path, version in after.items() if path in before and before[path] != version))

    def owned_files(self, volume, thread):
        with closing(self.store.connect()) as db:
            return {path: tuple(json.loads(version)) for path, version in db.execute(
                'SELECT path, version FROM thread_files WHERE volume=? AND thread=?', (volume, thread))}

    def file_link_owners(self, volume, thread=None, *, excluding=None):
        item_path = "json_extract(file.value, '$.path')"
        item_rows = 'json_each(turn.items)'
        attachment_rows = "json_each(turn.items, '$.files')"
        reference_rows = "json_each(turn.items, '$.references')"
        reference_path = 'file.value'
        if self.store.postgres:
            item_path = "file.value->>'path'"
            item_rows = 'jsonb_array_elements(turn.items::jsonb)'
            attachment_rows = "jsonb_array_elements(turn.items::jsonb->'files')"
            reference_rows = "jsonb_array_elements(turn.items::jsonb->'references')"
            reference_path = "file.value #>> '{}'"
        query = f'''
            WITH linked AS (
                SELECT path, thread FROM thread_files WHERE volume=? AND thread IS NOT NULL
                UNION ALL
                SELECT {item_path}, turn.thread
                FROM turns AS turn, {item_rows} AS file WHERE turn.volume=?
                UNION ALL
                SELECT {item_path}, turn.thread
                FROM turn_attachments AS turn, {attachment_rows} AS file WHERE turn.volume=?
                UNION ALL
                SELECT {reference_path}, turn.thread
                FROM turn_attachments AS turn, {reference_rows} AS file WHERE turn.volume=?
            )
            SELECT DISTINCT path, thread FROM linked
            WHERE path IS NOT NULL AND (CAST(? AS TEXT) IS NULL OR thread=?) AND (CAST(? AS TEXT) IS NULL OR thread<>?)
            ORDER BY thread
        '''
        with closing(self.store.connect()) as db:
            return dict(db.execute(query, (volume, volume, volume, volume, thread, thread, excluding, excluding)))

    def file_links(self, volume, thread=None):
        return set(self.file_link_owners(volume, thread))

    def save_summary(self, volume, thread, turn, summary):
        with closing(self.store.connect()) as db, db:
            db.execute('''INSERT INTO turn_summaries VALUES (?,?,?,?)
                       ON CONFLICT (volume, thread, turn) DO UPDATE SET summary=excluded.summary''',
                       (volume, thread, turn, json.dumps(summary)))

    def read_summaries(self, volume, thread):
        with closing(self.store.connect()) as db:
            rows = db.execute('SELECT turn, summary FROM turn_summaries WHERE volume=? AND thread=?',
                              (volume, thread)).fetchall()
        return {turn: json.loads(summary) for turn, summary in rows}

    def delete_thread(self, volume, thread, shared=None):
        with closing(self.store.connect()) as db, db:
            if shared:
                db.executemany('UPDATE thread_files SET thread=? WHERE volume=? AND thread=? AND path=?',
                               ((owner, volume, thread, path) for path, owner in shared.items() if owner))
            db.execute('DELETE FROM turns WHERE volume=? AND thread=?', (volume, thread))
            db.execute('DELETE FROM turn_summaries WHERE volume=? AND thread=?', (volume, thread))
            db.execute('DELETE FROM thread_files WHERE volume=? AND thread=?', (volume, thread))
            db.execute('DELETE FROM thread_titles WHERE volume=? AND thread=?', (volume, thread))
            db.execute('DELETE FROM thread_pins WHERE volume=? AND thread=?', (volume, thread))
            db.execute('DELETE FROM turn_attachments WHERE volume=? AND thread=?', (volume, thread))
            db.execute('DELETE FROM fork_history WHERE volume=? AND thread=?', (volume, thread))

    def save(self, volume, thread, turn, items):
        query = ('INSERT INTO turns (volume,thread,turn,items) VALUES (?,?,?,?) '
                 'ON CONFLICT (volume, thread, turn) DO UPDATE SET items=excluded.items, rowid=DEFAULT'
                 if self.store.postgres else 'INSERT OR REPLACE INTO turns VALUES (?,?,?,?)')
        with closing(self.store.connect()) as db, db:
            db.execute(query, (volume, thread, turn, json.dumps(items)))

    def read(self, volume, thread, files, isolated_turns=()):
        with closing(self.store.connect()) as db:
            rows = db.execute('SELECT turn, items FROM turns WHERE volume=? AND thread=? ORDER BY rowid DESC LIMIT 40',
                              (volume, thread['id'])).fetchall()
        generated = set()
        indexed = []
        for turn_id, row in rows:
            for item in json.loads(row):
                path = item['path']
                generated.add(path)
                if path in files:
                    indexed.append({**artifact(path, files[path]), 'turnId': turn_id})
        # Older threads only have paths mentioned in assistant messages.
        names = Counter(PurePosixPath(path).name for path in files)
        legacy = []
        for turn in thread['turns']:
            if turn['id'] in isolated_turns:
                continue
            messages = '\n'.join(unquote(item.get('text', '')) for item in turn['items']
                                 if item['type'] == 'agentMessage')
            for path, data in files.items():
                name = PurePosixPath(path).name
                if path not in generated and (path in messages or (names[name] == 1 and name in messages)):
                    legacy.append({**artifact(path, data), 'turnId': turn['id']})
                    generated.add(path)
        return indexed + legacy
