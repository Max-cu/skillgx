FROM codex-standalone-workspace:0.165.0-office.1
USER root
RUN mv /usr/local/bin/bwrap /usr/local/bin/bwrap-real
COPY --chmod=0755 bwrap-capacity.py /usr/local/bin/bwrap
USER 10001:10001
