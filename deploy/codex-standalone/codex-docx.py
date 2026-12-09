#!/usr/local/bin/python3
"""Write a Word report from Markdown supplied on standard input."""

import argparse
import os
import re
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile

from docx import Document
from docx.oxml.ns import qn


HEADING = re.compile(r'^(#{1,6})\s+(.+)$')
MAX_INPUT = 512 * 1024


def make_document(markdown, fallback_title):
    document = Document()
    for name in ('Normal', 'Title', 'Heading 1', 'Heading 2', 'Heading 3', 'List Bullet'):
        font = document.styles[name].element.get_or_add_rPr().rFonts
        if font is None:
            document.styles[name].font.name = 'Noto Sans CJK SC'
            font = document.styles[name].element.rPr.rFonts
        font.set(qn('w:eastAsia'), 'Noto Sans CJK SC')

    lines = markdown.strip().splitlines()
    first_heading = HEADING.fullmatch(lines[0].strip())
    if first_heading and first_heading[1] == '#':
        document.add_heading(first_heading[2], 0)
        lines = lines[1:]
    else:
        document.add_heading(fallback_title, 0)

    paragraph = []
    for line in [*lines, '']:
        line = line.strip()
        heading = HEADING.fullmatch(line)
        bullet = line.startswith(('- ', '* '))
        if heading or bullet or not line:
            if paragraph:
                document.add_paragraph(' '.join(paragraph))
                paragraph.clear()
            if heading:
                document.add_heading(heading[2], max(1, len(heading[1]) - 1))
            elif bullet:
                document.add_paragraph(line[2:], 'List Bullet')
        else:
            paragraph.append(line)
    return document


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path, help='New .docx path in /workspace')
    args = parser.parse_args()
    output = args.output.resolve()
    if output.suffix.lower() != '.docx' or not output.is_relative_to('/workspace'):
        parser.error('Output must be a .docx file inside /workspace')
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(raw) > MAX_INPUT:
        parser.error('Report Markdown exceeds 512 KiB')
    try:
        markdown = raw.decode('utf-8').strip()
    except UnicodeDecodeError:
        parser.error('Report Markdown must be UTF-8')
    if not markdown:
        parser.error('Report Markdown is empty')

    document = make_document(markdown, output.stem)
    try:
        with NamedTemporaryFile(dir=output.parent, suffix='.part') as draft:
            document.save(draft)
            draft.flush()
            os.link(draft.name, output)
    except FileExistsError:
        parser.error('Output already exists. Pick a new filename.')
    print(output)


if __name__ == '__main__':
    main()
