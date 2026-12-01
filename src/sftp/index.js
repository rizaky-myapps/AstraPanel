import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { HttpError } from '../http/util.js';
import { SshConnection, hostKeyInfo } from './ssh.js';
import { sftpSession } from './sftp.js';
import { firstLanIpv4 } from '../nat/lan.js';

// Serveur SFTP du panel : chaque application a son adresse, sftp://<pseudo>.<application>@<machine>:<port>.
// Connexion avec le mot de passe du compte du panel ; seuls les comptes qui ont accès à l'application entrent,
// et ils ne voient que son dossier. Réglages : Paramètres → Général (activé, port, adresse affichée).

const MAX_CONNECTIONS = 32;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const IPV6_RE = /^[0-9a-f:]+$/i;

// « pseudo.id-de-l-application » : l'identifiant de l'application ne contient jamais de point
export function parseLogin(login) {
  const s = String(login || '');
  const dot = s.lastIndexOf('.');
  if (dot < 1 || dot === s.length - 1) return null;
  return { username: s.slice(0, dot), appId: s.slice(dot + 1) };
}

export class SftpService {
  constructor({ store, config, auth, apps, audit }) {
    Object.assign(this, { store, config, auth, apps, audit });
    this.server = null;
    this.error = null;
    this.connections = new Set();
    this.keyFile = path.join(config.dataDir, 'sftp_host_ed25519.pem');
    this.hostKey = null;
  }

  get settings() {
    return this.store.data.settings.sftp;
  }

  // Clé d'hôte ed25519, créée au premier démarrage et gardée dans data/ (les clients la mémorisent)
  key() {
    if (!this.hostKey) {
      if (!existsSync(this.keyFile)) {
        const { privateKey } = crypto.generateKeyPairSync('ed25519');
        writeFileSync(this.keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
      }
      this.hostKey = crypto.createPrivateKey(readFileSync(this.keyFile));
    }
    return this.hostKey;
  }

  status() {
    const s = this.settings;
    return {
      enabled: s.enabled,
      port: s.port,
      host: s.host || '',
      running: Boolean(this.server?.listening),
      listenPort: this.server?.listening ? this.server.address().port : null,
      error: this.error,
      fingerprint: hostKeyInfo(this.key()).fingerprint,
      // adresse de la machine sur le réseau local : proposée quand aucune adresse n'est réglée
      lanIp: firstLanIpv4(),
    };
  }

  async authenticate(login, password, ip) {
    const parsed = parseLogin(login);
    const fail = () => {
      this.audit?.record({ ip, category: 'compte', label: 'Échec de connexion SFTP', detail: `identifiant : ${String(login).slice(0, 80)}` });
      return null;
    };
    try {
      this.auth.checkRateLimit(`sftp:${ip}`);
    } catch (err) {
      throw new Error(err.message); // trop de tentatives : connexion coupée
    }
    if (!parsed) return fail();
    const user = await this.auth.login(parsed.username, password);
    const app = user && this.apps.find(parsed.appId);
    if (!user || !app || !this.apps.canAccess(user, app)) return fail();
    this.auth.resetRateLimit(`sftp:${ip}`);
    this.audit?.record({ user, ip, category: 'fichiers', label: 'Connexion SFTP', app });
    return { user, app };
  }

  async start() {
    await this.stop();
    this.error = null;
    if (!this.settings.enabled) return;
    const server = net.createServer((socket) => {
      if (this.connections.size >= MAX_CONNECTIONS) return socket.destroy();
      this.connections.add(socket);
      socket.on('close', () => this.connections.delete(socket));
      // eslint-disable-next-line no-new
      new SshConnection(socket, {
        hostKey: this.key(),
        authenticate: (login, password, ip) => this.authenticate(login, password, ip),
        openSubsystem: (name, ctx, channel) => (name === 'sftp' && this.apps.find(ctx.app.id) ? sftpSession(this.apps.dir(ctx.app), channel) : null),
      });
    });
    // IPv6 et IPv4 ; IPv4 seulement si la machine n'a pas d'IPv6
    const listen = (host) =>
      new Promise((resolve) => {
        const onError = (err) => resolve(err);
        server.once('error', onError);
        server.listen(this.settings.port, host, () => {
          server.off('error', onError);
          resolve(null);
        });
      });
    let err = await listen('::');
    if (err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) err = await listen('0.0.0.0');
    if (err) {
      this.error = err.code === 'EADDRINUSE' ? `Le port ${this.settings.port} est déjà utilisé par un autre programme` : err.code === 'EACCES' ? `Port ${this.settings.port} non autorisé (choisissez un port à partir de 1024)` : err.message;
      return;
    }
    this.server = server;
  }

  async stop() {
    for (const s of this.connections) s.destroy();
    this.connections.clear();
    const server = this.server;
    this.server = null;
    if (server) await new Promise((r) => server.close(() => r()));
  }

  async update(input) {
    const s = this.settings;
    const next = { ...s };
    if ('enabled' in input) next.enabled = input.enabled === true;
    if ('port' in input) {
      const port = Number(input.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'Port SFTP invalide (1024 à 65535)');
      if (port === this.config.port) throw new HttpError(409, `Le port ${port} est celui du panel`);
      next.port = port;
    }
    if ('host' in input) {
      const host = String(input.host || '').trim().toLowerCase();
      if (host && !HOST_RE.test(host) && !IPV6_RE.test(host)) throw new HttpError(400, 'Adresse invalide (nom de domaine ou adresse IP)');
      next.host = host;
    }
    this.store.data.settings.sftp = next;
    this.store.save();
    await this.start();
    return this.status();
  }
}
