"""Convert bounded Office documents in a dedicated rendering service."""
import http.server
import io
import os
import re
import signal
import subprocess
import tempfile
import threading
import urllib.parse
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path, PurePosixPath


MAX_BYTES = 20 * 1024 * 1024
MAX_UNPACKED_BYTES = 100 * 1024 * 1024
EXPECTED_PART = {'docx': 'word/document.xml', 'pptx': 'ppt/presentation.xml'}
SUPPORTED_FORMATS = {*EXPECTED_PART, 'ppt'}
POWERPOINT_SIGNATURE = bytes.fromhex('d0cf11e0a1b11ae1')
MACROS_DISABLED = '''<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting">
<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
</item>
</oor:items>'''
slots = threading.BoundedSemaphore(1)
BARE_AMPERSAND = re.compile(rb'&(?!amp;|lt;|gt;|quot;|apos;|#[0-9]+;|#x[0-9a-fA-F]+;)')


def validate_package(source, extension):
    with zipfile.ZipFile(io.BytesIO(source)) as archive:
        entries = archive.infolist()
        if len(entries) > 3000 or sum(entry.file_size for entry in entries) > MAX_UNPACKED_BYTES:
            raise ValueError('Office archive exceeds its preview budget')
        names = set(archive.namelist())
        if not {'[Content_Types].xml', EXPECTED_PART[extension]} <= names:
            raise ValueError('Missing OOXML document parts')
        if any(name.lower().endswith('vbaproject.bin') for name in names):
            raise ValueError('Office macros are unavailable in preview')
        if any(PurePosixPath(name).is_absolute() or '..' in PurePosixPath(name).parts or '\\' in name for name in names):
            raise ValueError('Unsafe Office package path')
        if extension == 'docx':
            part = EXPECTED_PART[extension]
            xml = archive.read(part)
            if re.search(rb'<!\s*(?:DOCTYPE|ENTITY)', xml, re.IGNORECASE):
                raise ValueError('Unsupported Word XML declaration')
            try:
                ET.fromstring(xml)
            except ET.ParseError:
                # Preview a copy of manually assembled Word files with bare text ampersands.
                corrected = BARE_AMPERSAND.sub(b'&amp;', xml)
                ET.fromstring(corrected)
                repaired = io.BytesIO()
                with zipfile.ZipFile(repaired, 'w', compression=zipfile.ZIP_DEFLATED) as package:
                    for entry in entries:
                        package.writestr(entry, corrected if entry.filename == part else archive.read(entry))
                source = repaired.getvalue()
    return source


def office_pdf(source, extension):
    if extension == 'ppt':
        if not source.startswith(POWERPOINT_SIGNATURE):
            raise ValueError('Invalid legacy PowerPoint document')
    else:
        source = validate_package(source, extension)

    with tempfile.TemporaryDirectory(prefix='office-') as tmp:
        root = Path(tmp)
        input_file = root / ('input.' + extension)
        input_file.write_bytes(source)
        profile = root / 'profile'
        user_config = profile / 'user'
        user_config.mkdir(parents=True)
        (user_config / 'registrymodifications.xcu').write_text(MACROS_DISABLED, encoding='utf-8')
        input_filter = ['--infilter=MS PowerPoint 97'] if extension == 'ppt' else []
        with subprocess.Popen(['soffice', '-env:UserInstallation=' + profile.as_uri(), '--headless', *input_filter,
                               '--convert-to', 'pdf', '--outdir', tmp, str(input_file)], start_new_session=True,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
            try:
                returncode = process.wait(timeout=40)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
                raise
        output = root / 'input.pdf'
        if returncode or not output.is_file() or output.stat().st_size > MAX_BYTES:
            raise ValueError('Office conversion did not produce a supported PDF')
        pdf = output.read_bytes()
        if not pdf.startswith(b'%PDF-'):
            raise ValueError('Unexpected preview output')
        return pdf


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def setup(self):
        super().setup()
        self.connection.settimeout(45)

    def do_POST(self):
        url = urllib.parse.urlsplit(self.path)
        extension = urllib.parse.parse_qs(url.query).get('ext', [''])[0]
        if url.path != '/render' or extension not in SUPPORTED_FORMATS:
            self.send_error(404)
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            size = 0
        if not 0 < size <= MAX_BYTES:
            self.send_error(413)
            return
        if not slots.acquire(blocking=False):
            self.send_error(429)
            return
        try:
            data = self.rfile.read(size)
            if len(data) != size:
                raise ValueError('Incomplete input')
            pdf = office_pdf(data, extension)
        except (OSError, ValueError, subprocess.TimeoutExpired, zipfile.BadZipFile, ET.ParseError):
            self.send_error(422)
            return
        finally:
            slots.release()
        self.send_response(200)
        self.send_header('Content-Type', 'application/pdf')
        self.send_header('Content-Length', str(len(pdf)))
        self.end_headers()
        self.wfile.write(pdf)


http.server.ThreadingHTTPServer(('0.0.0.0', 8080), Handler).serve_forever()
