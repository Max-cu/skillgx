import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from app.codex_dashboard import DATA_TAG, dashboard_data, render_dashboard


class DashboardTest(unittest.TestCase):
    def test_csv_dashboard_respects_header_and_column_selection(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / '岗位.csv'
            output = Path(folder) / '看板.html'
            source.write_text('岗位汇总\n地区,学历,岗位\n河东,本科,监测\n,,\n河西,硕士,教师\n', encoding='utf-8-sig')
            command = [sys.executable, '-m', 'app.codex_dashboard', str(source), str(output),
                       '--header-row', '2', '--group-by', '地区', '--filter', '学历']
            subprocess.run(command, check=True, capture_output=True)
            content = output.read_bytes()
            data = dashboard_data(content)
            self.assertEqual(data['columns'], ['地区', '学历', '岗位'])
            self.assertEqual(data['rows'], [['河东', '本科', '监测'], ['河西', '硕士', '教师']])
            self.assertEqual((data['group'], data['filters']), (0, [1]))
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)
            self.assertEqual(output.read_bytes(), content)

    def test_preview_rebuilds_only_validated_data(self):
        script = '<script src="https://example.invalid/extra.js"></script>'
        data = {'version': 1, 'title': '看板', 'columns': ['地区'], 'rows': [[script]], 'group': 0, 'filters': []}
        html = render_dashboard(data)
        foreign_document = html.replace(b'</html>', script.encode() + b'</html>')
        preview = render_dashboard(dashboard_data(foreign_document))
        self.assertEqual(preview, html)
        self.assertNotIn(script.encode(), preview)
        self.assertEqual(dashboard_data(preview)['rows'], [[script]])

    def test_plain_html_retains_existing_source_preview_path(self):
        self.assertIsNone(dashboard_data(b'<html><button>Hello</button></html>'))
        with self.assertRaises(ValueError):
            dashboard_data(DATA_TAG + b'{"version":1}</script>')
