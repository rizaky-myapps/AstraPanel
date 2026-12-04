import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Shell de la machine (Paramètres → Shell), dans un vrai terminal (pseudo-terminal) relié au navigateur par WebSocket,
// avec le compte du panel (astrapanel).
//  - Avec le service root astrapanel-shell (installé par install.sh) : le panel se connecte à son socket et le service
//    ouvre le shell hors du service du panel, donc sans NoNewPrivileges : sudo y fonctionne (deploy/shell.py).
//  - Sans lui (panel pas encore mis à jour, développement) : le shell est lancé par le panel lui-même, sans sudo. Le
//    pseudo-terminal vient alors de python3 (console-pty.py, taille ajustable) ou, à défaut, de « script » (taille fixe).

const PTY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'console-pty.py');
const MAX_SESSIONS = 6;
const socketPath = () => process.env.ASTRA_SHELL_SOCKET || '/run/astrapanel-shell.sock';

const has = (cmd) => {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

const clampSize = (c, r, fallback = {}) => ({
  cols: Math.min(500, Math.max(20, Number(c) || fallback.cols || 80)),
  rows: Math.min(200, Math.max(5, Number(r) || fallback.rows || 24)),
});

// Trame vers le service root : type (« d » texte tapé, « r » taille), longueur sur 4 octets, données
function frame(kind, data) {
  const payload = Buffer.from(data);
  const head = Buffer.alloc(5);
  head.write(kind, 0, 'latin1');
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

export class TerminalService {
  constructor({ config, audit = null }) {
    this.config = config;
    this.audit = audit;
    this.sessions = new Set();
  }

  // sudo : le service root du Shell est installé
  status() {
    let sudo = false;
    try {
      sudo = fs.statSync(socketPath()).isSocket();
    } catch {
      sudo = false;
    }
    return { sudo, pty: sudo ? 'service' : has('python3') ? 'python3' : has('script') ? 'script' : null, panelUser: os.userInfo().username };
  }

  // Ouvre une session : ws relié au shell. start : { cols, rows }
  open(ws, { user: account, ip }, start) {
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('Trop de Shells ouverts en même temps');
    const size = clampSize(start.cols, start.rows);
    const st = this.status();
    if (!st.sudo && !st.pty) throw new Error('Pas de terminal disponible : installez python3');
    const session = st.sudo ? this.viaService(ws, size) : this.local(ws, size);
    this.sessions.add(session);
    this.audit?.record({ user: account, ip, category: 'machine', label: 'Shell de la machine ouvert', detail: `compte ${st.panelUser}${st.sudo ? ', sudo disponible' : ', sans sudo'}` });
    return session;
  }

  // Envoie la sortie du terminal au navigateur ; si la connexion ne suit pas, le terminal attend
  pipeOut(ws, stream) {
    stream.on('data', (chunk) => {
      ws.sendBinary(chunk);
      if (ws.socket.writableLength > 1 << 20) {
        stream.pause();
        ws.socket.once('drain', () => stream.resume());
      }
    });
  }

  onInput(ws, size, { input, resize }) {
    ws.on('message', (msg) => {
      if (typeof msg !== 'string') return input(msg);
      let m;
      try {
        m = JSON.parse(msg);
      } catch {
        return undefined;
      }
      if (m.t === 'i' && typeof m.d === 'string') input(m.d);
      else if (m.t === 'r') {
        const s = clampSize(m.c, m.r, size);
        resize(s.cols, s.rows);
      }
      return undefined;
    });
  }

  // Shell ouvert par le service root (sudo disponible)
  viaService(ws, size) {
    const sock = net.connect(socketPath());
    const session = { ws, close: () => sock.destroy() };
    let ready = false;
    let head = Buffer.alloc(0);
    let ended = false;
    const end = (message) => {
      if (ended) return;
      ended = true;
      this.sessions.delete(session);
      if (message) ws.send(JSON.stringify({ t: 'error', message }));
      else ws.send(JSON.stringify({ t: 'exit', code: 0 }));
      ws.close(1000);
    };
    sock.write(`${JSON.stringify(size)}\n`);
    // première ligne : « ok » ou « erreur : … », puis la sortie du terminal
    const onHead = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const nl = head.indexOf(10);
      if (nl < 0) {
        if (head.length > 1024) end('Réponse inattendue du service du Shell');
        return;
      }
      const line = head.subarray(0, nl).toString().trim();
      const rest = head.subarray(nl + 1);
      sock.off('data', onHead);
      if (line !== 'ok') {
        end(line.replace(/^erreur\s*:\s*/, '') || 'Shell refusé');
        sock.destroy();
        return;
      }
      ready = true;
      if (rest.length) ws.sendBinary(rest);
      this.pipeOut(ws, sock);
    };
    sock.on('data', onHead);
    sock.on('error', (err) => end(ready ? null : `Service du Shell injoignable (${err.code || err.message})`));
    sock.on('close', () => end(null));
    // envoyé tout de suite : le service lit ces trames après la ligne de départ
    this.onInput(ws, size, {
      input: (d) => !ended && sock.write(frame('d', d)),
      resize: (c, r) => !ended && sock.write(frame('r', `${c} ${r}`)),
    });
    // fenêtre fermée : le service arrête le shell et tout ce qu'il a lancé
    ws.on('close', () => {
      this.sessions.delete(session);
      sock.destroy();
    });
    return session;
  }

  // Shell lancé par le panel lui-même (sans sudo : NoNewPrivileges)
  local(ws, { cols, rows }) {
    const shell = ['/bin/bash', '/bin/sh'].find((s) => fs.existsSync(s)) || '/bin/sh';
    const env = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: this.config.dataDir,
      LANG: process.env.LANG || 'C.UTF-8',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    };
    const child = has('python3')
      ? spawn('python3', ['-I', PTY, String(cols), String(rows), shell, '-l'], { cwd: env.HOME, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
      : // sans python3 : « script » fournit le terminal (taille fixée au départ)
        spawn('script', ['-qfec', `stty cols ${cols} rows ${rows} 2>/dev/null; exec ${shell} -l`, '/dev/null'], { cwd: env.HOME, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const kill = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        // déjà terminé
      }
    };
    const session = { ws, close: () => kill('SIGHUP') };
    this.pipeOut(ws, child.stdout);
    this.pipeOut(ws, child.stderr);
    child.stdin.on('error', () => {});
    child.on('error', (err) => ws.send(JSON.stringify({ t: 'error', message: err.message })));
    child.on('exit', (code) => {
      this.sessions.delete(session);
      ws.send(JSON.stringify({ t: 'exit', code }));
      ws.close(1000);
    });
    this.onInput(ws, { cols, rows }, {
      input: (d) => child.stdin.write(d),
      resize: (c, r) => child.stdio[3]?.write(`${c} ${r}\n`),
    });
    // fenêtre fermée : le terminal et tout ce qu'il a lancé s'arrêtent
    ws.on('close', () => {
      this.sessions.delete(session);
      kill('SIGHUP');
      setTimeout(() => kill('SIGKILL'), 3000).unref?.();
    });
    return session;
  }

  stop() {
    for (const s of this.sessions) {
      s.close();
      s.ws.close(1001, 'Arrêt du panel');
    }
  }
}
