FROM python:3.12-slim@sha256:57cd7c3a7a273101a6485ba99423ee568157882804b1124b4dd04266317710de
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
RUN groupadd -g 10001 codex && useradd -u 10001 -g 10001 -M codex
WORKDIR /srv/codex
COPY requirements.lock /srv/codex/requirements.lock
RUN python -m pip install --no-cache-dir -r requirements.lock
RUN install -d -o 10001 -g 10001 /var/lib/codex-portal /var/lib/codex-command-slots
COPY codex_web.py codex_app_server.py codex_history.py codex_artifacts.py codex_deliveries.py codex_dashboard.py codex_vision.py codex_skillhub.py codex_metadata.py codex_metadata_migrate.py codex_cas.py codex_projects.py codex_project_directory.py codex_project_chat.py codex_project_plan.py codex_web_fetch.py /srv/codex/app/
COPY codex_chat_provider.py /srv/codex/app/
USER 10001:10001
EXPOSE 8000
