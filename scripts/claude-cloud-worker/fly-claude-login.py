#!/usr/bin/env python3
"""Signs the self-host server's Claude account in from a Claude Code session.

`claude auth login` on the Fly machine needs a terminal, and a Claude Code
session's shell has none, so `flyctl ssh console --pty` run directly hangs.
This runs it on a pseudo-terminal in the background and lets the session hand
it the code the person reads off the sign-in page, in two calls:

    fly-claude-login.py start <app>    prints the sign-in link, leaves the login waiting
    fly-claude-login.py code <code>    types the code in, waits for the login to finish,
                                       prints its last output, exits with its status

State lives in /tmp/tlda-claude-login. TLDA_FLY_LOGIN_COMMAND, a JSON argv,
replaces the flyctl command; it exists for the test.
"""
import json
import os
import pty
import re
import select
import signal
import sys
import time

STATE = os.environ.get('TLDA_FLY_LOGIN_STATE', '/tmp/tlda-claude-login')
OUT, FIFO, STATUS = (os.path.join(STATE, name) for name in ('out.log', 'in.fifo', 'status'))
LINK_WAIT_S, FINISH_WAIT_S = 90, 180
LINK = re.compile(r'https://\S+')
ANSI = re.compile(r'\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r')


def login_command(app):
    override = os.environ.get('TLDA_FLY_LOGIN_COMMAND')
    if override:
        return json.loads(override)
    remote = "mkdir -p /data/claude-account && CLAUDE_CONFIG_DIR=/data/claude-account claude auth login --claudeai"
    return ['flyctl', 'ssh', 'console', '--app', app, '--pty', '-C', f"sh -c '{remote}'"]


def output():
    try:
        with open(OUT, 'rb') as f:
            return ANSI.sub('', f.read().decode('utf-8', 'replace'))
    except FileNotFoundError:
        return ''


def status():
    try:
        with open(STATUS) as f:
            return int(f.read().strip())
    except (FileNotFoundError, ValueError):
        return None


def tail(text, lines=15):
    return '\n'.join([line for line in text.splitlines() if line.strip()][-lines:])


def drive(argv):
    """The background driver: the login on a pty, its output to OUT, FIFO lines typed in."""
    pid, master = pty.fork()
    if pid == 0:
        os.execvp(argv[0], argv)
    fifo = os.open(FIFO, os.O_RDWR | os.O_NONBLOCK)  # read-write: never sees EOF
    with open(OUT, 'ab', buffering=0) as out:
        while True:
            ready, _, _ = select.select([master, fifo], [], [], 1)
            if master in ready:
                try:
                    data = os.read(master, 4096)
                except OSError:
                    data = b''
                if not data:
                    break
                out.write(data)
            if fifo in ready:
                for line in os.read(fifo, 4096).decode().splitlines():
                    os.write(master, line.strip().encode() + b'\r')
    _, raw = os.waitpid(pid, 0)
    with open(STATUS, 'w') as f:
        f.write(str(os.waitstatus_to_exitcode(raw)))


def start(app):
    if os.path.exists(STATE) and status() is None and os.path.exists(FIFO):
        sys.exit(f'a login is already waiting (state in {STATE}); finish it with `code`, or remove {STATE}')
    os.makedirs(STATE, exist_ok=True)
    for path in (OUT, STATUS, FIFO):
        if os.path.exists(path):
            os.remove(path)
    os.mkfifo(FIFO)
    argv = login_command(app)
    if os.fork() == 0:
        os.setsid()
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        devnull = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(devnull, fd)
        drive(argv)
        os._exit(0)
    deadline = time.time() + LINK_WAIT_S
    while time.time() < deadline:
        text, done = output(), status()
        match = LINK.search(text)
        if match:
            print(match.group(0))
            return
        if done is not None:
            sys.exit(f'the login ended (exit {done}) before printing a sign-in link; its output:\n{tail(text)}')
        time.sleep(0.5)
    sys.exit(f'no sign-in link after {LINK_WAIT_S}s; the login is still running (state in {STATE}); its output so far:\n{tail(output())}')


def code(value):
    if status() is not None:
        sys.exit(f'the login already ended (exit {status()}); its output:\n{tail(output())}')
    if not os.path.exists(FIFO):
        sys.exit(f'no login is waiting ({FIFO} is missing); run `start` first')
    with open(FIFO, 'w') as f:
        f.write(value.strip() + '\n')
    deadline = time.time() + FINISH_WAIT_S
    while time.time() < deadline:
        done = status()
        if done is not None:
            print(tail(output()))
            sys.exit(done)
        time.sleep(0.5)
    sys.exit(f'the login did not finish within {FINISH_WAIT_S}s of the code; its output so far:\n{tail(output())}')


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == 'start':
        start(sys.argv[2])
    elif len(sys.argv) == 3 and sys.argv[1] == 'code':
        code(sys.argv[2])
    else:
        sys.exit('usage: fly-claude-login.py start <app> | code <code>')
