FROM python:3.12-slim@sha256:57cd7c3a7a273101a6485ba99423ee568157882804b1124b4dd04266317710de
RUN groupadd -g 10001 codex && useradd -u 10001 -g 10001 -d /workspace/home codex \
    && install -d -o 10001 -g 10001 /workspace
COPY --chmod=0755 codex bwrap /usr/local/bin/
COPY --chmod=0755 codex-docx.py /usr/local/bin/codex-docx
COPY --chmod=0755 codex_dashboard.py /usr/local/bin/codex-dashboard
RUN ln -s /usr/local/bin/codex /usr/local/bin/codex-linux-sandbox
COPY workspace-office.lock /tmp/workspace-office.lock
RUN --mount=type=bind,source=office-packages,target=/preloaded \
    if test -d /preloaded/docx; then cp -a /preloaded/. /usr/local/lib/python3.12/site-packages/; \
    else python -m pip install --no-cache-dir --timeout 120 --retries 2 -r /tmp/workspace-office.lock; fi \
    && python -c "from importlib.metadata import version; pins=dict(line.strip().split('==') for line in open('/tmp/workspace-office.lock')); assert all(version(name)==wanted for name,wanted in pins.items()); import docx, openpyxl, pptx, PIL" \
    && rm /tmp/workspace-office.lock
WORKDIR /workspace
ENV HOME=/workspace/home CODEX_HOME=/workspace/.codex-runtime PYTHONDONTWRITEBYTECODE=1
USER 10001:10001
CMD ["sleep", "infinity"]
