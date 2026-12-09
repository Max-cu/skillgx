FROM codex-office-preview-deps:0.1.0
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
RUN groupadd -g 10001 preview && useradd -u 10001 -g 10001 -M preview
COPY office_preview.py /srv/office_preview.py
USER 10001:10001
EXPOSE 8080
CMD ["python", "/srv/office_preview.py"]
