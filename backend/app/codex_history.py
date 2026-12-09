"""Read the visible messages from Codex 0.165 rollout files without starting Codex."""
from __future__ import annotations

import json
import os
import re
import stat
from contextlib import ExitStack, contextmanager
from pathlib import Path, PurePosixPath
from urllib.parse import unquote
from uuid import UUID

from .codex_app_server import visible_assistant_text
from .codex_web_fetch import web_fetch_activity


ROLLOUT = re.compile(r'rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([0-9a-f-]{36})\.jsonl')
DAY = (re.compile(r'\d{4}'), re.compile(r'\d{2}'), re.compile(r'\d{2}'))
OPEN_DIR = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
OPEN_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
MAX_LINE = 16 * 1024 * 1024
PREVIOUS_TASK_NOTE = ('本轮运行目录已由平台检查。/workspace 是本轮新分配的目录，尚无历史交付文件。'
                      '旧文件按需以副本形式放入 /workspace/inputs。可以使用与上轮相同的输出文件名。'
                      '任何创建成功或同名冲突都须由本轮工具确认。\n\n用户请求：\n')
TASK_NOTE = ('本轮使用新工作区。历史文件以本轮参考资料列出的实际路径为准。'
             '生成文件请放在 /workspace 下的输出路径。可以使用与上轮相同的输出文件名。'
             '任何创建成功或同名冲突都须由本轮工具确认。\n\n用户请求：\n')
STEER_NOTE = re.compile(r'^\[SkillGX 补充指令 ([a-f0-9]{32})\]\n')
STEER_CONTEXT = '\n\n以下为本轮补充资料。'
ARTIFACT_SUFFIXES = {'.docx', '.pptx', '.xlsx', '.pdf', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif',
                     '.csv', '.tsv', '.txt', '.md', '.zip', '.json', '.html'}


@contextmanager
def directory(name, parent=None):
    try:
        fd = os.open(name, OPEN_DIR, dir_fd=parent)
    except (FileNotFoundError, NotADirectoryError):
        yield None
        return
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def rollout_file(parent, name):
    fd = os.open(name, OPEN_FILE, dir_fd=parent)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise FileNotFoundError(name)
        yield stream


def events(stream):
    while raw := stream.readline(MAX_LINE + 1):
        if len(raw) > MAX_LINE:
            while raw and not raw.endswith(b'\n'):
                raw = stream.readline(MAX_LINE + 1)
            continue
        try:
            entry = json.loads(raw)
        except ValueError:
            # A live writer may have appended part of the last JSON line.
            continue
        if isinstance(entry, dict) and isinstance(entry.get('payload'), dict):
            yield entry.get('type'), entry['payload']


def is_subagent(metadata):
    source = metadata.get('source')
    return isinstance(source, dict) and 'subagent' in source


def message(event, *, command_detail_id=None):
    item = event.get('item')
    turn = event.get('turn_id')
    if not isinstance(item, dict) or not isinstance(turn, str) or not isinstance(item.get('id'), str):
        return None
    if item.get('type') == 'McpToolCall':
        activity = web_fetch_activity(item)
        return (turn, activity) if activity else None
    if item.get('type') == 'Reasoning':
        summary = item.get('summary_text')
        if isinstance(summary, list):
            text = '\n\n'.join(part for part in summary if isinstance(part, str))
            if text.strip():
                return turn, {'id': item['id'], 'type': 'reasoning', 'text': text}
        return None
    if item.get('type') == 'CommandExecution':
        argv = item.get('command')
        text = ' '.join(part for part in argv if isinstance(part, str)) if isinstance(argv, list) else ''
        elapsed = item.get('duration')
        duration_ms = None
        if isinstance(elapsed, dict) and type(elapsed.get('secs')) is int and type(elapsed.get('nanos')) is int:
            duration_ms = elapsed['secs'] * 1000 + elapsed['nanos'] // 1_000_000
        result = {'id': item['id'], 'type': 'commandExecution', 'command': text,
                  'status': item.get('status'), 'exitCode': item.get('exit_code'), 'durationMs': duration_ms}
        output = item.get('aggregated_output')
        if isinstance(output, str):
            if item['id'] == command_detail_id:
                result['output'] = output[-16000:]
            elif result['exitCode'] not in (None, 0):
                result['output'] = output[-1600:]
        return turn, result
    content = item.get('content')
    if not isinstance(content, list):
        return None
    text = [part['text'] for part in content
            if isinstance(part, dict) and isinstance(part.get('text'), str)]
    if item.get('type') == 'UserMessage' and text:
        text = [part.removeprefix(TASK_NOTE).removeprefix(PREVIOUS_TASK_NOTE) for part in text]
        steer_id = STEER_NOTE.match(text[0])
        if steer_id:
            text[0] = text[0][steer_id.end():].split(STEER_CONTEXT, 1)[0]
        return turn, {'id': item['id'], 'type': 'userMessage', **({'steerId': steer_id[1]} if steer_id else {}),
                      'content': [{'type': 'text', 'text': part} for part in text]}
    if item.get('type') == 'AgentMessage' and text:
        visible = visible_assistant_text(''.join(text))
        if not visible:
            return None
        result = {'id': item['id'], 'type': 'agentMessage', 'text': visible}
        if isinstance(item.get('phase'), str):
            result['phase'] = item['phase']
        return turn, result
    return None


def inspect_rollout(stream, thread_id, *, summary=False, allow_empty=False, limit=None, before=None,
                    only_turn=None, command_detail_id=None):
    rows = events(stream)
    first = next(rows, None)
    if first is None or first[0] != 'session_meta' or first[1].get('id') != thread_id or is_subagent(first[1]):
        return None
    detail = {'id': thread_id, 'preview': '', 'updatedAt': int(os.fstat(stream.fileno()).st_mtime)}
    turns = {}
    cut = False
    evicted = False
    for kind, payload in rows:
        if kind == 'event_msg' and payload.get('type') == 'token_count':
            info = payload.get('info')
            if not summary and isinstance(info, dict) and isinstance(info.get('last_token_usage'), dict):
                used = info['last_token_usage'].get('total_tokens')
                window = info.get('model_context_window')
                if type(used) is int and type(window) is int and used >= 0 and window > 0:
                    detail['contextUsage'] = {'last': {'totalTokens': used}, 'modelContextWindow': window}
            continue
        if kind != 'event_msg' or payload.get('type') != 'item_completed':
            continue
        if only_turn is not None and payload.get('turn_id') != only_turn:
            continue
        parsed = message(payload, command_detail_id=command_detail_id)
        if parsed is None:
            continue
        turn_id, item = parsed
        if not detail['preview'] and item['type'] == 'userMessage':
            detail['preview'] = ' '.join(part['text'] for part in item['content'])[:300]
            if summary:
                return detail
        if not summary:
            if before is not None and turn_id == before:
                cut = True
            if cut:
                continue
            turns.setdefault(turn_id, []).append(item)
            if limit is not None and len(turns) > limit:
                del turns[next(iter(turns))]
                evicted = True
    if not summary:
        detail['turns'] = [{'id': turn_id, 'items': items} for turn_id, items in turns.items()]
        if limit is not None:
            detail['olderBefore'] = next(iter(turns), None) if evicted else None
            detail['invalidBefore'] = before is not None and not cut
    return detail if not summary or detail['preview'] or allow_empty else None


def list_days(parent, prefix=()):
    if len(prefix) == len(DAY):
        yield prefix, parent
        return
    for name in os.listdir(parent):
        if DAY[len(prefix)].fullmatch(name):
            with directory(name, parent) as child:
                if child is not None:
                    yield from list_days(child, (*prefix, name))


@contextmanager
def open_day(sessions, parts):
    with directory(parts[0], sessions) as year:
        if year is not None:
            with directory(parts[1], year) as month:
                if month is not None:
                    with directory(parts[2], month) as day:
                        yield day
                        return
    yield None


def visible_strings(value):
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        return '\n'.join(visible_strings(item) for item in value.values())
    if isinstance(value, list):
        return '\n'.join(visible_strings(item) for item in value)
    return ''


class History:
    def __init__(self, volume_root: Path):
        self.volume_root = volume_root

    def workspace(self, volume):
        return directory(self.volume_root / volume / '_data')

    def names(self, volume):
        names = {}
        try:
            with self.workspace(volume) as data:
                if data is None:
                    return names
                with directory('.codex-runtime', data) as state:
                    if state is None:
                        return names
                    with rollout_file(state, 'session_index.jsonl') as stream:
                        offset = max(0, os.fstat(stream.fileno()).st_size - 2 * 1024 * 1024)
                        if offset:
                            stream.seek(offset)
                            stream.readline()
                        for raw in stream:
                            try:
                                record = json.loads(raw)
                            except ValueError:
                                continue
                            if isinstance(record, dict) and isinstance(record.get('id'), str) and isinstance(record.get('thread_name'), str):
                                names[record['id']] = record['thread_name'][:120]
        except OSError:
            pass
        return names

    @contextmanager
    def sessions(self, volume):
        # Docker owns the volume directory. The browser account can edit files
        # only below its mounted _data directory, so walk its children by fd.
        with self.workspace(volume) as data:
            if data is not None:
                with directory('.codex-runtime', data) as state:
                    if state is not None:
                        with directory('sessions', state) as sessions:
                            yield sessions
                            return
        yield None

    @staticmethod
    def candidates(sessions):
        for parts, day in list_days(sessions):
            with os.scandir(day) as entries:
                for entry in entries:
                    match = ROLLOUT.fullmatch(entry.name)
                    if match and entry.is_file(follow_symlinks=False):
                        try:
                            thread_id = str(UUID(match[1]))
                            modified = entry.stat(follow_symlinks=False).st_mtime_ns
                        except (FileNotFoundError, ValueError):
                            continue
                        yield modified, parts, entry.name, thread_id

    def list(self, volume, limit=40):
        return [detail for _, detail in self._summaries(volume, limit)]

    def page(self, volume, limit, before, forks):
        records = self._summaries(volume, limit + 1, before=before, forks=forks)
        next_before = None
        if len(records) > limit:
            modified, thread_id = records[limit - 1][0]
            next_before = f'{modified}:{thread_id}'
        return [detail for _, detail in records[:limit]], next_before

    def pinned(self, volume, pins, forks):
        if not pins:
            return []
        records = self._summaries(volume, len(pins), forks=forks, only=set(pins))
        by_id = {detail['id']: detail for _, detail in records}
        return [by_id[thread] for thread in pins if thread in by_id]

    def _summaries(self, volume, limit, *, before=None, forks=(), only=None):
        names = self.names(volume)
        with self.sessions(volume) as sessions:
            if sessions is None:
                return []
            results = []
            seen = set()
            candidates = sorted(self.candidates(sessions), key=lambda entry: (entry[0], entry[3]), reverse=True)
            for modified, parts, filename, thread_id in candidates:
                position = (modified, thread_id)
                if thread_id in seen or (only is not None and thread_id not in only):
                    continue
                seen.add(thread_id)
                if before is not None and position >= before:
                    continue
                with open_day(sessions, parts) as day:
                    if day is not None:
                        try:
                            with rollout_file(day, filename) as stream:
                                detail = inspect_rollout(stream, thread_id, summary=True, allow_empty=thread_id in forks)
                        except OSError:
                            continue
                        if detail:
                            if name := names.get(thread_id):
                                detail['name'] = name
                            results.append((position, detail))
                            if len(results) == limit:
                                break
            return results

    def read(self, volume, thread_id, **options):
        with self.sessions(volume) as sessions:
            if sessions is not None:
                for _, parts, filename, candidate in self.candidates(sessions):
                    if candidate == thread_id:
                        with open_day(sessions, parts) as day:
                            if day is not None:
                                try:
                                    with rollout_file(day, filename) as stream:
                                        return inspect_rollout(stream, thread_id, **options)
                                except OSError:
                                    return None
        return None

    def shared_files(self, volume, thread, paths):
        """Find other rollouts that reference each exact path."""
        pending = {path: re.compile(re.escape(path) + r'(?![\w./-])') for path in paths}
        shared = {}
        with self.sessions(volume) as sessions:
            if sessions is None:
                return dict.fromkeys(paths)
            for _, parts, filename, candidate in self.candidates(sessions):
                if candidate == thread:
                    continue
                try:
                    with open_day(sessions, parts) as day:
                        if day is None:
                            return {**dict.fromkeys(pending), **shared}
                        with rollout_file(day, filename) as stream:
                            first = next(events(stream), None)
                            if first and first[0] == 'session_meta' and is_subagent(first[1]):
                                continue
                            stream.seek(0)
                            while raw := stream.readline(MAX_LINE + 1):
                                if len(raw) > MAX_LINE:
                                    return {**dict.fromkeys(pending), **shared}
                                text = raw.decode('utf-8', errors='replace')
                                if chr(92) in text:
                                    try:
                                        text += '\n' + visible_strings(json.loads(raw))
                                    except (ValueError, RecursionError):
                                        return {**dict.fromkeys(pending), **shared}
                                decoded = unquote(text)
                                hits = [path for path, pattern in pending.items() if pattern.search(text) or pattern.search(decoded)]
                                for path in hits:
                                    shared[path] = candidate
                                    del pending[path]
                                if not pending:
                                    return shared
                except OSError:
                    return {**dict.fromkeys(pending), **shared}
        return shared

    @staticmethod
    def fingerprint(st):
        return st.st_size, st.st_mtime_ns, st.st_ino, st.st_ctime_ns

    def file_version(self, volume, path):
        path = PurePosixPath(path)
        parts = path.parts[2:]
        attachment = len(parts) == 2 and re.fullmatch(r'attachment-[0-9a-f]{32}', parts[0])
        if (path.parts[:2] != ('/', 'workspace') or not parts or parts[0] == 'home' or
                not attachment and any(part.startswith('.') for part in parts)):
            return None

        def visit(fd, parts):
            if len(parts) > 1:
                with directory(parts[0], fd) as child:
                    return None if child is None else visit(child, parts[1:])
            info = os.stat(parts[0], dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                return None
            return self.fingerprint(info)

        try:
            with self.workspace(volume) as root:
                return None if root is None else visit(root, parts)
        except (FileNotFoundError, NotADirectoryError):
            return None

    def files(self, volume, *, ownership=False, include_all=False, priority=()):
        found = {}
        budget = 2048
        visited = set()

        def walk(fd, parents=()):
            nonlocal budget
            if parents in visited:
                return
            visited.add(parents)
            with os.scandir(fd) as entries:
                for entry in entries:
                    budget -= 1
                    if budget < 0:
                        if ownership:
                            raise OSError('Workspace inventory limit exceeded')
                        return
                    if entry.name.startswith('.') or entry.name in {'node_modules', '__pycache__'} or (not parents and entry.name == 'home'):
                        continue
                    parts = (*parents, entry.name)
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            attachment_dir = not parents and re.fullmatch(r'attachment-[0-9a-f]{32}', entry.name)
                            if len(parts) < 5 and (include_all or not attachment_dir):
                                with directory(entry.name, fd) as child:
                                    if child is not None:
                                        walk(child, parts)
                        elif (ownership or include_all or Path(entry.name).suffix.lower() in ARTIFACT_SUFFIXES) and entry.is_file(follow_symlinks=False):
                            info = entry.stat(follow_symlinks=False)
                            if ownership or include_all or info.st_size:
                                found['/workspace/' + '/'.join(parts)] = self.fingerprint(info) if ownership else (
                                    info.st_size, info.st_mtime_ns)
                    except (FileNotFoundError, PermissionError):
                        if ownership:
                            raise
                        continue

        with self.workspace(volume) as root:
            if root is not None:
                for parts in priority:
                    with ExitStack() as stack:
                        fd = root
                        for name in parts:
                            fd = stack.enter_context(directory(name, fd))
                            if fd is None:
                                break
                        if fd is not None:
                            walk(fd, parts)
                budget = 2048
                walk(root)
        return found

    def file_bytes(self, volume, path, limit):
        def read(fd, parts):
            if len(parts) > 1:
                with directory(parts[0], fd) as child:
                    return None if child is None else read(child, parts[1:])
            try:
                with rollout_file(fd, parts[0]) as stream:
                    if os.fstat(stream.fileno()).st_size > limit:
                        return None
                    data = stream.read(limit + 1)
                    return data if len(data) <= limit else None
            except OSError:
                return None

        with self.workspace(volume) as root:
            if root is not None:
                return read(root, path.parts)
        return None
