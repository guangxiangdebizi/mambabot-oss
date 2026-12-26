#!/usr/bin/env python3
"""Gives a tunnel's port to the computer's new connection when the old one is dead (docs/links.md).

    free-port.py 23671 23681        as root, on the server, e.g. from systemd

When a computer's address changes, sshd goes on believing in its old connection until keep-alives
fail, 90 seconds and more; so long the published port stays taken and each new login fails with
"cannot listen to port". On that line in sshd's log this program asks at the port for the greeting
every SSH server sends. If it comes, the old connection is alive and is left alone (the same tunnel
runs twice, say). If not, the process holding the port is ended, and the computer's next try,
seconds later, gets it. Only the ports named are ever touched, and only processes of sshd.
"""
import os
import re
import signal
import socket
import subprocess
import sys

GREETING_S = 4.0
NAMES = {"sshd", "sshd-session"}  # OpenSSH 9.8 and later run sessions under the second name
TAKEN = re.compile(r"cannot listen to port: (\d+)")


def answers(port, wait=GREETING_S):
    try:
        with socket.create_connection(("127.0.0.1", port), wait) as s:
            s.settimeout(wait)
            return s.recv(4) == b"SSH-"
    except OSError:
        return False


def holders(port, names=NAMES):
    """Processes called one of `names` that listen on 127.0.0.1:port."""
    want = "0100007F:%04X" % port
    with open("/proc/net/tcp") as table:
        rows = [line.split() for line in table.readlines()[1:]]
    inodes = {"socket:[%s]" % r[9] for r in rows if r[1] == want and r[3] == "0A"}
    found = []
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            with open(f"/proc/{pid}/comm") as f:
                if f.read().strip() not in names:
                    continue
            if any(os.readlink(f"/proc/{pid}/fd/{fd}") in inodes for fd in os.listdir(f"/proc/{pid}/fd")):
                found.append(int(pid))
        except OSError:
            pass  # it has ended meanwhile
    return found


def release(port, names=NAMES):
    if answers(port):
        return f"port {port}: the connection that has it is alive, left alone"
    pids = holders(port, names)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    return f"port {port}: dead connection ended ({', '.join(map(str, pids)) or 'already gone'})"


def main():
    args, names, log = sys.argv[1:], NAMES, ["journalctl", "-f", "-n", "0", "-o", "cat", "_COMM=sshd", "+", "_COMM=sshd-session"]
    if args[:1] == ["--test"]:  # --test <process name> <log command> ports...
        names, log, args = {args[1]}, ["sh", "-c", args[2]], args[3:]
    ports = {int(a) for a in args}
    if not ports:
        sys.exit(__doc__)
    print("watching ports", *sorted(ports), flush=True)
    with subprocess.Popen(log, stdout=subprocess.PIPE, text=True, errors="replace") as follow:
        for line in follow.stdout:
            m = TAKEN.search(line)
            if m and int(m.group(1)) in ports:
                print(release(int(m.group(1)), names), flush=True)
    sys.exit("the log has ended")


if __name__ == "__main__":
    main()
