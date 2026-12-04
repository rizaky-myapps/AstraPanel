import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Console de la machine (Paramètres → Hardware), dans un vrai terminal (pseudo-terminal) relié au navigateur par
// WebSocket. Deux modes :
//  - « ssh » (par défaut) : session SSH sur la machine elle-même (127.0.0.1), avec un compte de la machine et son mot
//    de passe : les droits de ce compte, sudo compris. Le panel lui-même ne reçoit aucun droit en plus ;
//  - « panel » : un shell avec le compte du panel (astrapanel), sans droits root (sudo est bloqué pour le service).
// Le pseudo-terminal vient de python3 (console-pty.py, taille ajustable) ou, à défaut, de « script » (util-linux, taille fixe).

const PTY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'console-pty.py');
const USER_RE = /^[a-z_][a-z0-9_.-]{0,31}\$?$/i;
const MAX_SESSIONS = 6;

const has = (cmd) => {
  try {
    execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

// Le serveur SSH de la machine répond-il ?
function sshListening(port = 22) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port, timeout: 1500 }, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
    s.on('timeout', () => {
      s.destroy();
      resolve(false);
    });
  });
}

// Comptes humains de la machine (proposés pour la connexion SSH)
function machineUsers() {
  try {
    return fs
      .readFileSync('/etc/passwd', 'utf8')
      .split('\n')
      .map((l) => l.split(':'))
      .filter((f) => f.length >= 7 && Number(f[2]) >= 1000 && Number(f[2]) < 60000 && !/(nologin|false)$/.test(f[6]))
      .map((f) => f[0]);
  } catch {
    return [];
  }
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

export class TerminalService {
  constructor({ config, audit = null }) {
    this.config = config;
    this.audit = audit;
    this.sessions = new Set();
  }

  async status() {
    return {
      ssh: (await sshListening(Number(process.env.ASTRA_TERMINAL_SSH_PORT || 22))) && has('ssh'),
      pty: has('python3') ? 'python3' : has('script') ? 'script' : null,
      users: machineUsers(),
      panelUser: os.userInfo().username,
    };
  }

  // Commande lancée dans le terminal
  command({ mode, user }) {
    if (mode === 'ssh') {
      if (!USER_RE.test(user || '')) throw new Error('Compte de la machine invalide');
      const port = String(Number(process.env.ASTRA_TERMINAL_SSH_PORT || 22));
      const known = path.join(this.config.dataDir, 'console_known_hosts');
      return ['ssh', '-p', port, '-o', 'StrictHostKeyChecking=accept-new', '-o', `UserKnownHostsFile=${known}`, '-o', 'ServerAliveInterval=30', '-o', 'LogLevel=ERROR', '--', `${user}@127.0.0.1`];
    }
    const shell = ['/bin/bash', '/bin/sh'].find((s) => fs.existsSync(s)) || '/bin/sh';
    return [shell, '-l'];
  }

  // Ouvre une session : ws relié au terminal. start : { mode, user, cols, rows }
  open(ws, { user: account, ip }, start) {
    if (this.sessions.size >= MAX_SESSIONS) throw new Error('Trop de consoles ouvertes en même temps');
    const cols = Math.min(500, Math.max(20, Number(start.cols) || 80));
    const rows = Math.min(200, Math.max(5, Number(start.rows) || 24));
    const argv = this.command(start);
    const env = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: start.mode === 'panel' ? this.config.dataDir : process.env.HOME || this.config.dataDir,
      LANG: process.env.LANG || 'C.UTF-8',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    };
    let child;
    if (has('python3')) {
      child = spawn('python3', ['-I', PTY, String(cols), String(rows), ...argv], { cwd: env.HOME, env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    } else {
      // sans python3 : « script » fournit le terminal (taille fixée au départ)
      child = spawn('script', ['-qfec', `stty cols ${cols} rows ${rows} 2>/dev/null; exec ${argv.map(quote).join(' ')}`, '/dev/null'], { cwd: env.HOME, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    }
    const session = { child, ws };
    this.sessions.add(session);
    this.audit?.record({ user: account, ip, category: 'machine', label: 'Console de la machine ouverte', detail: start.mode === 'ssh' ? `SSH : ${start.user}@127.0.0.1` : `compte du panel (${os.userInfo().username})` });

    const out = (chunk) => {
      ws.sendBinary(chunk);
      // le navigateur ne suit pas (connexion lente) : le terminal attend
      if (ws.socket.writableLength > 1 << 20) {
        child.stdout.pause();
        ws.socket.once('drain', () => child.stdout.resume());
      }
    };
    child.stdout.on('data', out);
    child.stderr.on('data', out);
    child.stdin.on('error', () => {});
    child.on('error', (err) => ws.send(JSON.stringify({ t: 'error', message: err.message })));
    child.on('exit', (code) => {
      this.sessions.delete(session);
      ws.send(JSON.stringify({ t: 'exit', code }));
      ws.close(1000);
    });
    ws.on('message', (msg) => {
      if (typeof msg !== 'string') return child.stdin.write(msg);
      let m;
      try {
        m = JSON.parse(msg);
      } catch {
        return undefined;
      }
      if (m.t === 'i' && typeof m.d === 'string') child.stdin.write(m.d);
      else if (m.t === 'r' && child.stdio[3]) {
        const c = Math.min(500, Math.max(20, Number(m.c) || cols));
        const r = Math.min(200, Math.max(5, Number(m.r) || rows));
        child.stdio[3].write(`${c} ${r}\n`);
      }
      return undefined;
    });
    // fenêtre fermée : le terminal et tout ce qu'il a lancé s'arrêtent
    ws.on('close', () => {
      this.sessions.delete(session);
      try {
        process.kill(-child.pid, 'SIGHUP');
      } catch {
        // déjà terminé
      }
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // déjà terminé
        }
      }, 3000).unref?.();
    });
    return session;
  }

  stop() {
    for (const s of this.sessions) s.ws.close(1001, 'Arrêt du panel');
  }
}
