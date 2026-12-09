#!/usr/bin/env python3
"""Build and preview self-contained SkillGX dashboards."""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import json
from pathlib import Path


DASHBOARD_MEDIA_TYPE = 'application/vnd.skillgx.dashboard+html'
DATA_TAG = b'<script type="application/json" id="skillgx-dashboard-data">'
DATA_LIMIT = 5 * 1024 * 1024
MAX_ROWS = 10_000
MAX_COLUMNS = 40

STYLE = """
:root{color-scheme:light dark;--surface:#fff;--line:#d9e1e6;--ink:#162432;--muted:#526575;--accent:#2563c2}
@media(prefers-color-scheme:dark){:root{--surface:#15181b;--line:#333c46;--ink:#eef2f5;--muted:#b1bdc7;--accent:#79aaff}}
*{box-sizing:border-box}
body{margin:0;color:var(--ink);background:var(--surface);font:14px/1.5 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:1120px;margin:auto;padding:clamp(16px,4vw,32px)}
h1{font-size:clamp(21px,4vw,32px);line-height:1.3;margin:0 0 16px;overflow-wrap:anywhere}
h2{font-size:15px;margin:0 0 12px}
section{margin-block:18px}
button,input,select{font:inherit;color:inherit;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:7px 9px}
button{cursor:pointer}button:disabled{cursor:default;opacity:.55}
button:hover:not(:disabled){border-color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:end}
.filters label{display:grid;gap:4px;color:var(--muted);min-width:9rem;max-width:100%;font-size:12px}
.filters input,.filters select{max-width:100%;color:var(--ink);font-size:13px}
.metrics{color:var(--muted);margin-block:16px 0;font-variant-numeric:tabular-nums}
.metrics strong{color:var(--ink);font-size:22px;margin-right:5px}
.chart{display:grid;gap:5px}
.bar{border-color:transparent;border-radius:6px;display:grid;grid-template-columns:minmax(5ch,30%) 1fr minmax(3ch,auto);gap:8px;text-align:start;align-items:center}
.bar[aria-pressed="true"]{border-color:var(--accent)}
.bar span:first-child{overflow-wrap:anywhere}
.track{background:color-mix(in srgb,var(--accent) 12%,var(--surface));border-radius:4px;overflow:hidden}
.fill{display:block;height:10px;border-radius:4px;background:var(--accent)}
.table-wrap{border:1px solid var(--line);border-radius:9px;overflow:auto}
table{border-collapse:collapse;width:100%;min-width:360px}
th,td{border-bottom:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}
th{background:var(--surface);white-space:nowrap}
th button{border:0;padding:3px 0;font-weight:650}
td{min-width:90px;max-width:380px;overflow-wrap:anywhere;white-space:pre-wrap}
tbody tr:last-child td{border-bottom:0}
.paging{display:flex;gap:10px;align-items:center;margin-top:10px;color:var(--muted)}
.note{margin:8px 0;color:var(--muted);font-size:12px}
"""

SCRIPT = """
const data = JSON.parse(document.querySelector("#skillgx-dashboard-data").textContent);
const get = id => document.getElementById(id);
const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const display = value => value || "（空白）";
const collator = new Intl.Collator("zh-CN", { numeric: true });
const format = new Intl.NumberFormat("zh-CN");
const pageSize = 25;
let selectedGroup = null, page = 0, sortIndex = -1, ascending = true;
const controls = new Map();

document.title = data.title;
get("title").textContent = data.title;
get("chart-title").textContent = "按" + data.columns[data.group] + "统计";
for (const column of data.filters) {
  const label = element("label", data.columns[column]);
  const select = element("select");
  select.add(new Option("全部", ""));
  const values = [...new Set(data.rows.map(row => row[column]))].sort(collator.compare);
  for (const [index, value] of values.entries()) select.add(new Option(display(value), String(index)));
  select.addEventListener("change", () => {
    if (column === data.group) selectedGroup = null;
    page = 0;
    render();
  });
  label.append(select);
  get("clear").before(label);
  controls.set(column, { select, values });
}

const headers = data.columns.map((title, index) => {
  const header = element("th");
  header.scope = "col";
  const sort = element("button", title);
  sort.type = "button";
  sort.addEventListener("click", () => {
    ascending = sortIndex === index ? !ascending : true;
    sortIndex = index;
    page = 0;
    render();
  });
  header.append(sort);
  get("head").append(header);
  return { header, sort, title };
});

function render() {
  const query = get("search").value.trim().toLocaleLowerCase();
  const filters = [...controls].filter(([, control]) => control.select.value !== "");
  const scoped = data.rows.filter(row =>
    (!query || row.some(value => value.toLocaleLowerCase().includes(query))) &&
    filters.every(([index, control]) => row[index] === control.values[Number(control.select.value)]));
  const groups = new Map();
  for (const row of scoped) groups.set(row[data.group], (groups.get(row[data.group]) || 0) + 1);
  const order = [...groups].sort((a, b) => b[1] - a[1] || collator.compare(a[0], b[0]));
  const bars = order.slice(0, 12);
  if (selectedGroup !== null && groups.has(selectedGroup) && !bars.some(([name]) => name === selectedGroup))
    bars[11] = [selectedGroup, groups.get(selectedGroup)];
  get("chart").replaceChildren(...bars.map(([name, count]) => {
    const button = element("button", undefined, "bar");
    button.type = "button";
    button.setAttribute("aria-pressed", String(name === selectedGroup));
    const track = element("span", undefined, "track");
    track.setAttribute("aria-hidden", "true");
    const fill = element("span", undefined, "fill");
    fill.style.width = (count / order[0][1]) * 100 + "%";
    track.append(fill);
    button.append(element("span", display(name)), track, element("span", format.format(count)));
    button.addEventListener("click", () => {
      selectedGroup = name === selectedGroup ? null : name;
      page = 0;
      render();
      const next = [...get("chart").children].find(el => el.firstElementChild.textContent === display(name));
      next?.focus();
    });
    return button;
  }));
  get("chart-note").textContent = order.length > 12 ? "显示 12 个分组，可用筛选查看其他分组。" : "";
  const rows = selectedGroup === null ? scoped : scoped.filter(row => row[data.group] === selectedGroup);
  if (sortIndex !== -1) rows.sort((a, b) => (ascending ? 1 : -1) * collator.compare(a[sortIndex], b[sortIndex]));
  const selectedLabel = selectedGroup === null ? "" : " · " + display(selectedGroup);
  get("count").textContent = format.format(rows.length);
  get("count-label").textContent = "条记录" + selectedLabel;
  for (const [index, { header, sort, title }] of headers.entries()) {
    const active = sortIndex === index;
    header.setAttribute("aria-sort", active ? (ascending ? "ascending" : "descending") : "none");
    sort.textContent = title + (active ? (ascending ? " ↑" : " ↓") : "");
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  page = Math.min(page, totalPages - 1);
  get("rows").replaceChildren(...rows.slice(page * pageSize, (page + 1) * pageSize).map(row => {
    const tr = element("tr");
    tr.append(...row.map(value => element("td", value)));
    return tr;
  }));
  get("empty").hidden = rows.length > 0;
  get("page").textContent = (page + 1) + " / " + totalPages;
  get("previous").disabled = page === 0;
  get("next").disabled = page + 1 === totalPages;
}

get("search").addEventListener("input", () => { page = 0; render(); });
get("clear").addEventListener("click", () => {
  get("search").value = "";
  for (const { select } of controls.values()) select.value = "";
  selectedGroup = null;
  page = 0;
  render();
});
get("previous").addEventListener("click", () => { page--; render(); });
get("next").addEventListener("click", () => { page++; render(); });
render();
"""

SCRIPT_HASH = base64.b64encode(hashlib.sha256(SCRIPT.encode()).digest()).decode('ascii')


def dashboard_data(content: bytes) -> dict | None:
    """Read the data block without including any of the supplied document's markup."""
    start = content.find(DATA_TAG, 0, 16 * 1024)
    if start == -1:
        return None
    start += len(DATA_TAG)
    end = content.find(b'</script>', start, start + DATA_LIMIT + len(b'</script>'))
    if end == -1:
        raise ValueError('看板数据缺失或超过 5 MiB')
    data = json.loads(content[start:end].decode('utf-8'))
    if not isinstance(data, dict) or type(data.get('version')) is not int or data['version'] != 1:
        raise ValueError('看板格式无效')
    title, columns, rows, filters, group = (data.get(key) for key in ('title', 'columns', 'rows', 'filters', 'group'))
    if not isinstance(title, str) or not title.strip() or len(title) > 150:
        raise ValueError('看板标题无效')
    if (not isinstance(columns, list) or not 1 <= len(columns) <= MAX_COLUMNS
            or any(not isinstance(value, str) or not value or len(value) > 160 for value in columns)
            or len(set(columns)) != len(columns)):
        raise ValueError('看板列名无效')
    if (not isinstance(rows, list) or len(rows) > MAX_ROWS
            or any(not isinstance(row, list) or len(row) != len(columns)
                   or any(not isinstance(value, str) for value in row) for row in rows)):
        raise ValueError('看板明细无效')
    if (type(group) is not int or not 0 <= group < len(columns)
            or not isinstance(filters, list) or len(filters) > 5
            or any(type(value) is not int or not 0 <= value < len(columns) for value in filters)
            or len(set(filters)) != len(filters)):
        raise ValueError('看板分组或筛选字段无效')
    return {'version': 1, 'title': title, 'columns': columns, 'rows': rows, 'filters': filters, 'group': group}


def render_dashboard(data: dict) -> bytes:
    payload = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
    payload = payload.replace('<', r'\u003c').replace('>', r'\u003e').replace('&', r'\u0026')
    if len(payload.encode('utf-8')) > DATA_LIMIT:
        raise ValueError('看板数据超过 5 MiB，请先筛选数据或减少列数')
    csp = (f"default-src 'none'; script-src 'sha256-{SCRIPT_HASH}'; style-src 'unsafe-inline'; "
           "base-uri 'none'; form-action 'none'")
    return f"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="{csp}">
<title>数据看板</title>
<style>{STYLE}</style>
<main>
  <h1 id="title"></h1>
  <div class="filters">
    <label>搜索记录<input type="search" id="search" autocomplete="off"></label>
    <button type="button" id="clear">清空筛选</button>
  </div>
  <p class="metrics" aria-live="polite"><strong id="count"></strong><span id="count-label"></span></p>
  <section aria-labelledby="chart-title">
    <h2 id="chart-title"></h2>
    <div id="chart" class="chart"></div>
    <p id="chart-note" class="note"></p>
  </section>
  <section aria-labelledby="details-title">
    <h2 id="details-title">明细</h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="数据明细">
      <table><thead><tr id="head"></tr></thead><tbody id="rows"></tbody></table>
    </div>
    <p id="empty" class="note" hidden>没有符合条件的记录。</p>
    <nav class="paging" aria-label="明细分页">
      <button type="button" id="previous">上一页</button><span id="page"></span><button type="button" id="next">下一页</button>
    </nav>
  </section>
</main>
{DATA_TAG.decode()}{payload}</script>
<script>{SCRIPT}</script>
</html>
""".encode('utf-8')


def table_values(source, sheet, header_row):
    if source.suffix.lower() in {'.csv', '.tsv'}:
        if sheet:
            raise ValueError('只有 Excel 支持选择工作表')
        with source.open(encoding='utf-8-sig', newline='') as stream:
            delimiter = '\t' if source.suffix.lower() == '.tsv' else ','
            yield from read_rows(csv.reader(stream, delimiter=delimiter), header_row)
    elif source.suffix.lower() == '.xlsx':
        from openpyxl import load_workbook
        workbook = load_workbook(source, read_only=True, data_only=True, keep_links=False)
        try:
            worksheet = workbook[sheet] if sheet else workbook.active
            yield from read_rows(worksheet.iter_rows(max_col=MAX_COLUMNS + 1, values_only=True), header_row)
        finally:
            workbook.close()
    else:
        raise ValueError('输入文件须为 .xlsx、.csv 或 .tsv')


def read_rows(iterator, header_row):
    from itertools import islice
    records = islice(iterator, header_row - 1, None)
    header = list(next(records, ()))
    while header and header[-1] in (None, ''):
        header.pop()
    if not 1 <= len(header) <= MAX_COLUMNS:
        raise ValueError('表头须有 1 至 40 列')
    yield [str(value).strip() if value is not None else '' for value in header]
    count = 0
    size = 0
    for record in records:
        cells = [str(value) if value is not None else '' for value in record[:len(header)]]
        if not any(cells):
            continue
        count += 1
        if count > MAX_ROWS:
            raise ValueError('有效明细超过 10000 行，请先筛选数据')
        size += sum(len(value.encode('utf-8')) for value in cells)
        if size > DATA_LIMIT:
            raise ValueError('明细超过 5 MiB，请先筛选数据或减少列数')
        yield cells + [''] * (len(header) - len(cells))


def main():
    parser = argparse.ArgumentParser(description='Build an interactive SkillGX dashboard from a spreadsheet')
    parser.add_argument('input', type=Path, help='Source XLSX, CSV, or TSV')
    parser.add_argument('output', type=Path, help='Output .html path')
    parser.add_argument('--title')
    parser.add_argument('--sheet', help='Excel worksheet name; defaults to the active sheet')
    parser.add_argument('--header-row', type=int, default=1, help='1-based row number containing the column names')
    parser.add_argument('--group-by', required=True, help='Exact column name for the interactive count chart')
    parser.add_argument('--filter', action='append', default=[], help='Exact column name, repeat for up to five filters')
    args = parser.parse_args()
    if args.output.suffix.lower() != '.html' or args.header_row < 1:
        parser.error('请提供 .html 输出路径和有效表头行号')
    try:
        columns, *rows = table_values(args.input, args.sheet, args.header_row)
        data = {'version': 1, 'title': args.title or args.input.stem, 'columns': columns, 'rows': rows,
                'group': columns.index(args.group_by), 'filters': [columns.index(name) for name in args.filter]}
        rendered = render_dashboard(data)
        dashboard_data(rendered)
        with args.output.open('xb') as stream:
            stream.write(rendered)
    except (OSError, ValueError, KeyError) as exc:
        parser.error(str(exc))
    print(args.output)


if __name__ == '__main__':
    main()
