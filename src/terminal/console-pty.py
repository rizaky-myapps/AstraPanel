#!/usr/bin/env python3
# Pseudo-terminal de la console de la machine (AstraPanel).
# Usage : console-pty.py <colonnes> <lignes> <commande> [arguments…]
# Lance la commande dans un terminal, relaie l'entrée (fd 0) et la sortie (fd 1), et applique les changements de taille
# reçus sur le fd 3 (une ligne « colonnes lignes » par changement). Se termine avec la commande.
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', max(1, rows), max(1, cols), 0, 0))


def write_all(fd, data):
    while data:
        try:
            n = os.write(fd, data)
        except OSError as err:
            if err.errno in (errno.EAGAIN, errno.EINTR):
                continue
            raise
        data = data[n:]


def main():
    cols, rows = int(sys.argv[1]), int(sys.argv[2])
    argv = sys.argv[3:]
    pid, master = pty.fork()
    if pid == 0:
        # Python ignore SIGPIPE : le programme lancé doit retrouver le comportement normal (« yes | head »…)
        for sig in (signal.SIGPIPE, signal.SIGXFSZ):
            signal.signal(sig, signal.SIG_DFL)
        # taille connue avant que le programme ne démarre
        set_size(0, cols, rows)
        os.execvp(argv[0], argv)
    readers = [master, 0, 3]
    pending = b''
    while True:
        try:
            ready, _, _ = select.select(readers, [], [])
        except InterruptedError:
            continue
        if master in ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                data = b''
            if not data:
                break
            write_all(1, data)
        if 0 in ready:
            data = os.read(0, 65536)
            if not data:
                readers.remove(0)
                os.kill(pid, signal.SIGHUP)
            else:
                write_all(master, data)
        if 3 in ready:
            data = os.read(3, 4096)
            if not data:
                readers.remove(3)
            else:
                pending += data
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    try:
                        c, r = (int(x) for x in line.split())
                        set_size(master, c, r)
                    except (ValueError, OSError):
                        pass
    _, status = os.waitpid(pid, 0)
    sys.exit(os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1)


if __name__ == '__main__':
    main()
