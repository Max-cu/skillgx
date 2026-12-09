from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from app.codex_artifacts import (EXPORT_LOCATIONS, delegated_delivery_paths, delivery_policy, delivery_references,
                                 missing_delivery_formats, missing_delivery_paths, select_deliveries)
from app.codex_deliveries import Deliveries
from app.codex_history import History
from app.codex_metadata import MetadataStore
from app.codex_web import archive_run


def test_deck_is_selected_before_the_artifact_limit():
    deck = '/workspace/成果/LNG 工艺流程报告.pptx'
    assets = {f'/workspace/assets/icon-{index}.svg': (150, index + 2) for index in range(50)}
    after = {deck: (40_000, 1), **assets}
    policy = delivery_policy('生成LNG工艺流程报告ppt[联网搜索：ON][ppt风格：Default]')
    assert [file['path'] for file in select_deliveries({}, after, policy)] == [deck]
    assert not select_deliveries({}, assets, policy)


def test_final_link_wins_over_a_newer_presentation():
    final = '/workspace/成果/工程 报告.pptx'
    scratch = '/workspace/draft.pptx'
    reply = '[下载](sandbox:/workspace/成果/工程%20报告.pptx) `draft.svg`'
    policy = {**delivery_policy('制作一个PPT'), 'references': delivery_references(reply)}
    assert [file['path'] for file in select_deliveries({}, {final: (200, 1), scratch: (100, 2)}, policy)] == [final]


def test_explicit_multiple_formats_remain_available_and_inputs_are_not_delivered():
    files = {'/workspace/inputs/original.pdf': (300, 3), '/workspace/report.pdf': (200, 2),
             '/workspace/report.pptx': (100, 1)}
    policy = delivery_policy('生成 PPTX 和 PDF 两种格式')
    assert [file['name'] for file in select_deliveries({}, files, policy)] == ['report.pptx', 'report.pdf']


def test_old_pending_records_and_requests_to_examine_a_format_keep_existing_behavior():
    files = {'/workspace/diagram.svg': (100, 1)}
    for policy in (None, delivery_policy('请检查这个 PPTX 的问题'),
                   delivery_policy('生成一个脚本读取 PDF 和 PPTX 文件')):
        assert [file['name'] for file in select_deliveries({}, files, policy)] == ['diagram.svg']


def test_conversion_uses_the_target_format():
    assert delivery_policy('把 PDF 转成 PPTX')['formats'] == ['.pptx']


def test_final_only_delivers_files_linked_in_the_reply():
    files = {'/workspace/report.html': (200, 1), '/workspace/draft.html': (100, 2)}
    policy = {**delivery_policy('只交付最终报告'), 'references': delivery_references('`report.html`')}
    assert [file['name'] for file in select_deliveries({}, files, policy)] == ['report.html']


def test_skill_exports_remain_visible_when_intermediate_artifacts_fill_the_inventory():
    with TemporaryDirectory() as root:
        history = History(Path(root))
        workspace = Path(root, 'run', '_data')
        intermediate = workspace / 'skill' / 'assets'
        intermediate.mkdir(parents=True)
        for index in range(2100):
            (intermediate / f'icon-{index}.svg').touch()
        deck = workspace / 'skill' / 'exports' / 'LNG 工艺流程.pptx'
        deck.parent.mkdir()
        deck.write_bytes(b'exported deck')
        found = history.files('run', include_all=True, priority=EXPORT_LOCATIONS)
        assert '/workspace/skill/exports/LNG 工艺流程.pptx' in found


def test_archive_publishes_deep_deck_named_with_spaces_and_ignores_symlinks():
    with TemporaryDirectory() as root:
        root = Path(root)
        history = History(root)
        deliveries = Deliveries(MetadataStore(root / 'test.db'), root / 'deliveries')
        deliveries.initialize()
        state = SimpleNamespace(history=history, deliveries=deliveries)
        workspace = root / 'run' / '_data'
        deck = workspace / 'skill' / 'project' / 'items' / 'run' / 'finished' / 'exports' / 'LNG 工艺流程.pptx'
        deck.parent.mkdir(parents=True)
        deck.write_bytes(b'exported deck')
        (workspace / 'unrelated.pptx').write_bytes(b'intermediate')
        (workspace / 'invalid.pptx').symlink_to(root / 'test.db')
        deck_path = '/workspace/' + deck.relative_to(workspace).as_posix()
        policy = delivery_policy('生成LNG工艺流程报告ppt[联网搜索：ON][ppt风格：default]')
        policy['references'] = delivery_references(
            f'[下载](sandbox:{deck_path}) [无效](sandbox:/workspace/invalid.pptx)')
        files = archive_run(state, 'run', 'owner', 'thread', 'turn', {}, policy)
        final, = files
        assert final['sourcePath'] == deck_path
        assert deliveries.get('owner', final['path'], content=True)[1] == b'exported deck'
        assert missing_delivery_formats(policy, files) == []
        assert missing_delivery_formats(policy, []) == ['PPTX']


def test_parallel_reports_archive_both_assigned_outputs_even_when_root_links_one():
    request = '生产LNG工艺流程报告以及工业碱的工艺流程报告'
    policy = delivery_policy(request)
    lng = '/workspace/LNG_工艺流程报告.docx'
    soda = '/workspace/工业碱 工艺流程报告.docx'
    agents = [{'task': f'生成 LNG 报告，保存为 {lng}。'},
              {'task': '执行 Word 文档生成命令', 'status': 'completed', 'steps': [
                  {'type': 'commandExecution', 'exitCode': 0,
                   'command': f'/bin/sh -lc echo report | codex-docx "{soda}"'}]}]
    policy['expected_paths'] = delegated_delivery_paths(request, policy, agents)
    assert policy['expected_paths'] == [lng, soda]
    named = f'{request}。请分别保存为 {lng} 和保存为 `{soda}`。'
    assert delegated_delivery_paths(named, delivery_policy(named), []) == [lng, soda]
    policy['references'] = [lng, *policy['expected_paths']]
    with TemporaryDirectory() as root:
        root = Path(root)
        workspace = root / 'run' / '_data'
        workspace.mkdir(parents=True)
        deliveries = Deliveries(MetadataStore(root / 'test.db'), root / 'deliveries')
        deliveries.initialize()
        state = SimpleNamespace(history=History(root), deliveries=deliveries)
        (workspace / Path(lng).name).write_bytes(b'lNG report')
        (workspace / 'draft.docx').write_bytes(b'unrelated draft')
        files = archive_run(state, 'run', 'owner', 'thread', 'turn', {}, policy)
        assert [file['sourcePath'] for file in files] == [lng]
        assert missing_delivery_paths(policy, files) == [Path(soda).name]
        (workspace / Path(soda).name).write_bytes(b'industrial report')
        files = archive_run(state, 'run', 'owner', 'thread', 'turn', {}, policy)
        assert {file['sourcePath'] for file in files} == {lng, soda}
        assert not missing_delivery_paths(policy, files)
