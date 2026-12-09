FROM codex-standalone-workspace:0.165.0-office.4
COPY --chmod=0755 codex codex-code-mode-host /usr/local/bin/
RUN codex --version | grep -Fx 'codex-cli 0.174.0' && python3 -c 'import docx, openpyxl, pptx, PIL'
