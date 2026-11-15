#!/usr/bin/env python3
"""Keep this foreground caller alive to reap this preview's orphaned descendants."""
import ctypes
import os
import signal
import subprocess
import sys
import time


def children_of(parent):
    children = []
    for name in os.listdir('/proc'):
        if not name.isdigit():
            continue
        try:
            with open(f'/proc/{name}/stat') as stream:
                stat = stream.read()
            if int(stat[stat.rfind(')') + 2:].split()[1]) == parent:
                children.append(int(name))
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            pass
    return children


def run(argv):
    # Linux's subreaper adopts descendants when their immediate parent exits.
    # Unlike a detached supervisor, this process itself has a waiting caller.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
        raise OSError(ctypes.get_errno(), 'Cannot enable preview child reaping')
    child = None
    outcome = None
    stopping = None
    signalled = set()
    pending_signal = None

    def forward(sig, _frame):
        nonlocal stopping, pending_signal
        stopping = stopping or time.monotonic()
        pending_signal = sig
        if child is None:
            return
        try:
            os.kill(child.pid, sig)
        except ProcessLookupError:
            pass

    signal.signal(signal.SIGTERM, forward)
    signal.signal(signal.SIGINT, forward)
    child = subprocess.Popen(argv)
    if pending_signal is not None:
        forward(pending_signal, None)
    while True:
        no_children = False
        while True:
            try:
                pid, status = os.waitpid(-1, os.WNOHANG)
            except ChildProcessError:
                no_children = True
                break
            if not pid:
                break
            if pid == child.pid:
                outcome = os.waitstatus_to_exitcode(status)
                child.returncode = outcome
                stopping = stopping or time.monotonic()
        if no_children:
            return outcome if outcome is not None and outcome >= 0 else 128 - (outcome or 0)
        if stopping is not None:
            elapsed = time.monotonic() - stopping
            # Only our direct children: original CLI or descendants adopted by
            # this subreaper. Never signal a machine-wide process group.
            children = children_of(os.getpid())
            for pid in children:
                sig = signal.SIGKILL if elapsed >= 2 else signal.SIGTERM
                if (pid, sig) not in signalled:
                    try:
                        os.kill(pid, sig)
                    except ProcessLookupError:
                        pass
                    signalled.add((pid, sig))
            if elapsed >= 5:
                raise RuntimeError(f'Preview children did not exit after TERM/KILL: {children}')
        time.sleep(0.02)


if __name__ == '__main__':
    if len(sys.argv) < 2:
        raise SystemExit('Expected foreground command and arguments')
    raise SystemExit(run(sys.argv[1:]))
