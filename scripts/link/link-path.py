#!/usr/bin/env python3
"""ProxyCommand for a computer that is reached over more than one line (docs/links.md):

    Host my-pc
        ProxyCommand /path/to/link-path.py 23671 23681
        ProxyUseFdpass yes

The numbers are the ports its tunnels publish on this server, the preferred one first. ssh is given
the first of them at whose end an SSH server answers and talks to it directly from then on: this
program ends at once. A port that merely accepts proves nothing, as that of a dead tunnel does too.
"""
import select
import socket
import sys
import time

PATIENCE = 15.0  # seconds; ssh's own ConnectTimeout ends it earlier where it is shorter
GRACE = 1.0      # the preferred line may be this much slower than another and is still taken


def dial(ports):
    conns = []
    for port in ports:
        s = socket.socket()
        try:
            s.connect(("127.0.0.1", port))
            conns.append(s)
        except OSError:
            s.close()
    return conns


def pick(conns, patience=PATIENCE, grace=GRACE):
    """The first connection that says something, the earlier ones in the list having a head start."""
    waiting, best, until = list(conns), None, time.monotonic() + patience
    while waiting and not (best and conns.index(best) < min(conns.index(s) for s in waiting)):
        left = until - time.monotonic()
        if left <= 0:
            break
        for s in select.select(waiting, [], [], left)[0]:
            waiting.remove(s)
            try:
                said = s.recv(4, socket.MSG_PEEK)  # stays there for ssh to read
            except OSError:
                said = b""
            if said and (best is None or conns.index(s) < conns.index(best)):
                if best is None:
                    until = min(until, time.monotonic() + grace)
                best = s
    return best


def main():
    ports = [int(a) for a in sys.argv[1:]]
    conns = dial(ports)
    if not conns:
        sys.exit("link-path: no line is up: Connection refused")
    best = pick(conns)
    if best is None:
        sys.exit("link-path: Connection timed out during banner exchange")
    with socket.socket(fileno=1) as ssh:
        socket.send_fds(ssh, [b"\0"], [best.fileno()])


if __name__ == "__main__":
    main()
