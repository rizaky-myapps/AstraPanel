#!/usr/bin/env python3
# Shell de la machine (Paramètres → Shell), lancé en root par systemd pour chaque connexion du panel sur
# /run/astrapanel-shell.sock (astrapanel-shell.socket, Accept=yes : la connexion arrive sur l'entrée standard).
#
# Ouvre un pseudo-terminal et y lance un shell de connexion avec le compte du panel. Ce shell ne dépend pas du
# service du panel (lancé avec NoNewPrivileges) : sudo y fonctionne, grâce à /etc/sudoers.d/astrapanel. Les
# applications, lancées par le panel, gardent NoNewPrivileges : sudo leur reste refusé.
# Seul le processus principal du service du panel peut ouvrir une session (vérifié avec SO_PEERCRED) : pas une
# application, qui tourne pourtant avec le même compte.
#
# Usage : shell.py <compte du panel> <service du panel>
# Échanges : le panel envoie une ligne JSON {"cols", "rows"} ; la réponse est une ligne « ok » (ou « erreur : … »),
# puis la sortie du terminal, telle quelle. Ensuite, le panel envoie des trames : un octet de type (« d » : texte
# tapé, « r » : nouvelle taille « colonnes lignes »), la longueur sur 4 octets (gros-boutiste), puis les données.

import fcntl
import json
import os
import pty
import pwd
import select
import signal
import socket
import struct
import subprocess
import sys
import termios
import time

MAX_FRAME = 1 << 20
PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'


def log(message):
    print(message, file=sys.stderr, flush=True)


def clamp(value, low, high, default):
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


def set_size(fd, cols, rows):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def main_pid(service):
    try:
        out = subprocess.run(['systemctl', 'show', '-p', 'MainPID', '--value', service], capture_output=True, text=True, timeout=10)
        return int(out.stdout.strip() or 0)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 0


def read_line(sock, limit=4096):
    buf = b''
    while b'\n' not in buf:
        chunk = sock.recv(4096)
        if not chunk or len(buf) > limit:
            return None, b''
        buf += chunk
    line, rest = buf.split(b'\n', 1)
    return line, rest


def start_shell(user, cols, rows):
    child, master = pty.fork()
    if child == 0:
        # enfant : le terminal est déjà son terminal de contrôle ; il prend le compte du panel puis lance le shell
        try:
            # Python et systemd ignorent SIGPIPE : le shell et ses programmes doivent retrouver le comportement normal
            for sig in (signal.SIGPIPE, signal.SIGXFSZ):
                signal.signal(sig, signal.SIG_DFL)
            set_size(0, cols, rows)
            os.initgroups(user.pw_name, user.pw_gid)
            os.setgid(user.pw_gid)
            os.setuid(user.pw_uid)
            home = user.pw_dir if os.path.isdir(user.pw_dir) else '/'
            os.chdir(home)
            shell = '/bin/bash' if os.path.exists('/bin/bash') else '/bin/sh'
            env = {
                'HOME': home,
                'USER': user.pw_name,
                'LOGNAME': user.pw_name,
                'SHELL': shell,
                'PATH': PATH,
                'TERM': 'xterm-256color',
                'COLORTERM': 'truecolor',
                'LANG': os.environ.get('LANG', 'C.UTF-8'),
            }
            # « -bash » : shell de connexion (lit /etc/profile)
            os.execve(shell, ['-' + os.path.basename(shell)], env)
        except BaseException as err:  # noqa: BLE001 — l'enfant ne doit jamais revenir dans la boucle du parent
            os.write(2, f'Shell impossible à lancer : {err}\r\n'.encode())
            os._exit(127)
    return child, master


def take_frames(pending, master):
    """Applique les trames complètes reçues du panel ; renvoie (reste, texte tapé à transmettre au terminal)."""
    typed = b''
    while len(pending) >= 5:
        kind = pending[0:1]
        size = struct.unpack('>I', pending[1:5])[0]
        if size > MAX_FRAME:
            raise ValueError('trame trop grande')
        if len(pending) < 5 + size:
            break
        payload, pending = pending[5:5 + size], pending[5 + size:]
        if kind == b'd':
            typed += payload
        elif kind == b'r':
            parts = payload.split()
            if len(parts) == 2:
                set_size(master, clamp(parts[0], 20, 500, 80), clamp(parts[1], 5, 200, 24))
    return pending, typed


def relay(sock, master, pending):
    os.set_blocking(master, False)
    # trames arrivées avec la ligne de départ (texte tapé tout de suite)
    pending, to_pty = take_frames(pending, master)
    while True:
        # le texte tapé attend si le programme ne le lit pas (collage énorme…) : la connexion n'est plus lue
        readers = [master] + ([sock] if len(to_pty) < MAX_FRAME else [])
        writers = [master] if to_pty else []
        r, w, _ = select.select(readers, writers, [])
        if master in w:
            try:
                n = os.write(master, to_pty[:65536])
                to_pty = to_pty[n:]
            except BlockingIOError:
                pass
            except OSError:
                return
        if master in r:
            try:
                data = os.read(master, 65536)
            except BlockingIOError:
                data = None
            except OSError:
                return  # le shell est terminé (EIO)
            if data == b'':
                return
            if data:
                sock.sendall(data)
        if sock in r:
            chunk = sock.recv(65536)
            if not chunk:
                return  # le panel a fermé la session
            pending, typed = take_frames(pending + chunk, master)
            to_pty += typed


def stop(child, master):
    try:
        os.close(master)
    except OSError:
        pass
    for sig, delay in ((signal.SIGHUP, 3), (signal.SIGKILL, 1)):
        try:
            os.killpg(child, sig)
        except ProcessLookupError:
            pass
        end = time.monotonic() + delay
        while time.monotonic() < end:
            try:
                if os.waitpid(child, os.WNOHANG)[0]:
                    return
            except ChildProcessError:
                return
            time.sleep(0.1)


def refuse(sock, message):
    # réponse lue par le panel : ce qu'il a déjà envoyé est vidé d'abord (sinon la connexion est coupée net)
    try:
        sock.sendall(f'erreur : {message}\n'.encode())
        sock.shutdown(socket.SHUT_WR)
        sock.settimeout(2)
        while sock.recv(65536):
            pass
    except OSError:
        pass
    return 1


def main():
    if len(sys.argv) != 3:
        log('usage : shell.py <compte du panel> <service du panel>')
        return 2
    user = pwd.getpwnam(sys.argv[1])
    sock = socket.socket(fileno=0)
    pid, uid, _gid = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
    sock.settimeout(10)
    line, pending = read_line(sock)
    if line is None:
        return 1
    if uid != user.pw_uid or pid != main_pid(sys.argv[2]):
        log(f'Session refusée : processus {pid} (uid {uid}), ce n\'est pas le panel')
        return refuse(sock, 'seul le panel peut ouvrir le Shell')
    try:
        start = json.loads(line)
    except ValueError:
        return refuse(sock, 'demande invalide')
    sock.settimeout(None)
    child, master = start_shell(user, clamp(start.get('cols'), 20, 500, 80), clamp(start.get('rows'), 5, 200, 24))
    log(f'Shell ouvert pour le panel (processus {child})')
    try:
        sock.sendall(b'ok\n')
        relay(sock, master, pending)
    except (OSError, ValueError):
        pass
    finally:
        stop(child, master)
        log('Shell fermé')
    return 0


if __name__ == '__main__':
    sys.exit(main())
