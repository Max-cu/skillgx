#!/usr/local/bin/python3 -I
"""Take a host-wide command slot before launching the native bubblewrap."""

import fcntl
import os
import signal
import subprocess
import sys
from pathlib import Path
from time import sleep


BWRAP = '/usr/local/bin/bwrap-real'
SLOT_ROOT = Path('/run/codex-command-slots')
STATE_ROOT = Path('/workspace/.codex-command-state')
WAIT_MARKER = f'.codex-command-wait-{os.getpid()}'
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def wait_for_slot(workspace_fd):
    count = int((SLOT_ROOT / 'limit').read_text())
    if count < 1:
        raise ValueError('Command slot capacity must be positive')
    marker = None
    try:
        while True:
            for offset in range(count):
                slot = (os.getpid() + offset) % count
                fd = os.open(SLOT_ROOT / f'slot-{slot}', os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    os.close(fd)
                except BaseException:
                    os.close(fd)
                    raise
                else:
                    return fd
            if marker is None:
                marker = os.open(WAIT_MARKER, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                                 0o600, dir_fd=workspace_fd)
            os.utime(marker, None)
            sleep(0.20)
    finally:
        if marker is not None:
            os.close(marker)
            try:
                os.unlink(WAIT_MARKER, dir_fd=workspace_fd)
            except FileNotFoundError:
                pass


def main(args):
    if args in (['--help'], ['--version']):
        os.execv(BWRAP, [BWRAP, *args])
    child = None

    def forward(signum, _frame):
        if child is None:
            raise SystemExit(128 + signum)
        if child.poll() is None:
            child.send_signal(signum)

    for signum in (signal.SIGHUP, signal.SIGINT, signal.SIGQUIT, signal.SIGTERM):
        signal.signal(signum, forward)

    workspace_fd = os.open('/workspace', DIRECTORY_FLAGS)
    try:
        slot = wait_for_slot(workspace_fd)
    finally:
        os.close(workspace_fd)
    # Native Codex supplies mount descriptors. Python opens the permit close-on-exec.
    try:
        command_start = args.index('--')
        # Codex's capability probes launch /bin/true instead of the inner helper.
        inner = args[command_start + 1:]
        if '--' in inner:
            inner = inner[:inner.index('--')]
        uses_sandbox = '--apply-seccomp-then-exec' in inner
        masks = ['--tmpfs', str(SLOT_ROOT)]
        if uses_sandbox:
            masks.extend(['--tmpfs', str(STATE_ROOT)])
        native = [*args[:command_start], *masks, *args[command_start:]]
        child = subprocess.Popen([BWRAP, *native], close_fds=False)
        if uses_sandbox:
            try:
                flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
                os.close(os.open(STATE_ROOT / 'used', flags, 0o600))
            except OSError:
                pass  # A recording failure must not interrupt the actual command.
        result = child.wait()
        return result if result >= 0 else 128 - result
    finally:
        os.close(slot)


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, ValueError) as error:
        sys.exit(f'Codex command capacity unavailable: {error}')
