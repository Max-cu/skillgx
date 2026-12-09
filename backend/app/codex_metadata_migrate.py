"""Copy portal metadata with the portal stopped and verify the copied rows."""
from __future__ import annotations

import argparse
import os
import sqlite3
from collections import Counter
from contextlib import closing
from pathlib import Path

from .codex_artifacts import ArtifactIndex
from .codex_cas import CasAccounts
from .codex_deliveries import Deliveries
from .codex_metadata import MetadataStore
from .codex_project_chat import ProjectChat
from .codex_projects import Projects


COLUMNS = {
    'turns': 'volume,thread,turn,items',
    'turn_summaries': 'volume,thread,turn,summary',
    'thread_files': 'volume,path,thread,version',
    'thread_titles': 'volume,thread,title',
    'thread_pins': 'volume,thread,pinned_at',
    'turn_attachments': 'volume,thread,turn,items',
    'fork_history': 'volume,thread,source_turns',
    'delivery_files': 'id,account,source,name,size,kind,published,expires,purged',
    'delivery_links': 'id,account,thread,turn,role',
    'delivery_pending': 'volume,account,thread,turn,baseline',
}
ORDERED_TABLES = {'turns', 'fork_history', 'delivery_files', 'delivery_pending'}


def transfer(source, target):
    counts = {}
    with closing(target.connect()) as destination, destination:
        for table in COLUMNS:
            if destination.execute(f'SELECT 1 FROM {table} LIMIT 1').fetchone():
                raise RuntimeError(f'Cannot overwrite existing metadata in {table}')
        for table, columns in COLUMNS.items():
            select = f'SELECT {columns} FROM {table}'
            ordered = table in ORDERED_TABLES
            if ordered:
                select += ' ORDER BY rowid'
            placeholders = ','.join('?' for _ in columns.split(','))
            if table == 'thread_pins' and isinstance(source, sqlite3.Connection) and not source.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_pins'").fetchone():
                original = []
            else:
                original = source.execute(select).fetchall()
            if original:
                destination.executemany(f'INSERT INTO {table} ({columns}) VALUES ({placeholders})', original)
            copied = destination.execute(select).fetchall()
            preserved = original == copied if ordered else Counter(original) == Counter(copied)
            if not preserved:
                raise RuntimeError(f'Metadata verification failed in {table}')
            counts[table] = len(original)
    return counts


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sqlite_file', type=Path)
    parser.add_argument('--to-sqlite', action='store_true', help='Export PostgreSQL to a new SQLite file for rollback')
    args = parser.parse_args()
    dsn = os.environ.get('CODEX_METADATA_DSN', '')
    if not dsn:
        parser.error('Set CODEX_METADATA_DSN for the migration role.')
    path = args.sqlite_file.resolve()
    postgres = MetadataStore(path, dsn)
    if args.to_sqlite:
        if path.exists():
            parser.error('Choose a new SQLite output file.')
        target = MetadataStore(path)
        reader = postgres.connect()
        reader.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    else:
        target = postgres
        reader = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
        reader.execute('BEGIN')
    with closing(reader) as source:
        ArtifactIndex(target).initialize()
        Deliveries(target, path.parent / 'deliveries').initialize()
        if target.postgres:
            CasAccounts(target).initialize()
            target.initialize(Projects.schema + ProjectChat.schema)
        for table, count in transfer(source, target).items():
            print(f'{table}: {count}')


if __name__ == '__main__':
    main()
