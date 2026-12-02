import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { HttpError } from '../http/util.js';
import { assertDomainsFree, normalizeDomains } from '../domains.js';
import { SshConnection, hostKeyInfo } from './ssh.js';
import { sftpSession } from './sftp.js';
import { firstLanIpv4 } from '../nat/lan.js';
import { accountPerms } from '../perms.js';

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
  // publish : synchronisation Cloudflare (domaine du SFTP) ; ports : ouverture du port sur la box ; tunnel : état DNS
  constructor({ store, config, auth, apps, audit, publish = null, ports = null, tunnel = null }) {
    Object.assign(this, { store, config, auth, apps, audit, publish, ports, tunnel });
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
      // ports que la box sait ouvrir (IPv4 partagée) : le champ Port s'y limite
      range: this.ports?.range() || null,
      // domaine pour se connecter depuis Internet : enregistrement « DNS uniquement » vers la box + port ouvert
      domain: s.domain || '',
      ...(s.domain ? this.remote() : {}),
    };
  }

  // Où en est l'accès depuis Internet : enregistrement DNS (Cloudflare) et port ouvert sur la box
  remote() {
    const cf = this.store.data.settings.tunnel;
    const dnsAuto = Boolean(cf.mode === 'api' && cf.api?.apiToken && cf.api?.accountId);
    const route = this.tunnel?.lastSync?.routes?.find((r) => r.hostname === this.settings.domain);
    const port = this.ports?.state?.routes?.find((r) => r.key === 'sftp');
    return {
      dns: dnsAuto ? { auto: true, status: route?.status || null, message: route?.message || '' } : { auto: false, publicIp: this.tunnel?.publicIp || null },
      portForward: this.ports ? { enabled: this.ports.settings.enabled, method: this.ports.method(), status: port?.status || null, message: port?.message || '' } : null,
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
    // accès à distance permis pour ce compte, et droit de gérer les fichiers de cette application
    if (!user || !app || !this.apps.can(user, app, 'files') || !accountPerms(user).remoteFiles) return fail();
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
        // le dossier n'est servi que si son disque est là (disque débranché : refusé, pas de dossier vide)
        openSubsystem: (name, ctx, channel) => {
          const app = this.apps.find(ctx.app.id);
          if (name !== 'sftp' || !app || !this.apps.storageReady(app)) return null;
          // NAS : taille maximale
          const quota = app.quota ? { left: () => this.apps.quotaLeft(app), add: (n) => this.apps.noteUsage(app, n) } : null;
          return sftpSession(this.apps.dir(app), channel, { quota });
        },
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

  // Port libre pour le SFTP : ni le panel, ni une application, ni une redirection ajoutée, ni un autre programme
  async portAvailable(port) {
    if (port === this.config.port || this.apps.apps.some((a) => a.port === port)) return false;
    if (this.ports?.settings.rules.some((r) => r.port === port)) return false;
    if (this.server?.listening && this.server.address().port === port) return true;
    return new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, () => probe.close(() => resolve(true)));
    });
  }

  // Box à IPv4 partagée : le port SFTP doit être dans la plage qu'elle sait ouvrir, comme celui des serveurs de jeux.
  // Hors de la plage (2022 par défaut, avec une plage 49152 à 65535) : un port libre de la plage est choisi tout seul,
  // 52022 si possible. Retourne le nouveau port, ou null.
  async fitPort() {
    const range = this.ports?.range();
    const s = this.settings;
    if (!range || (s.port >= range[0] && s.port <= range[1])) return null;
    const candidates = [50000 + (s.port % 10000), ...Array.from({ length: Math.min(500, range[1] - range[0] + 1) }, (_, i) => range[0] + i)];
    let port = null;
    for (const p of candidates) {
      if (p >= Math.max(range[0], 1024) && p <= range[1] && (await this.portAvailable(p))) {
        port = p;
        break;
      }
    }
    if (!port) return null;
    const before = s.port;
    this.store.data.settings.sftp = { ...s, port };
    this.store.save();
    this.audit?.record({ category: 'panel', label: 'Port SFTP changé', detail: `${before} → ${port} (plage ouverte par la box : ${range[0]} à ${range[1]})` });
    if (s.enabled) await this.start();
    this.ports?.schedule();
    if (s.domain) await this.publish?.().catch(() => {});
    return port;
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
    // domaine pour Internet (un seul), libre : ni une application ni le panel ne l'utilisent
    if ('domain' in input) {
      const domains = normalizeDomains(input.domain);
      if (domains.length > 1) throw new HttpError(400, 'Un seul domaine pour le SFTP');
      if (domains[0]?.startsWith('*.')) throw new HttpError(400, 'Domaine invalide pour le SFTP');
      if (domains[0]) assertDomainsFree(this.store, domains, null, { exceptSftp: true });
      next.domain = domains[0] || '';
    }
    // comme les serveurs de jeux : un nouveau port doit être dans la plage que la box sait ouvrir (IPv4 partagée)
    const range = this.ports?.range();
    if (range && next.port !== s.port && (next.port < range[0] || next.port > range[1])) {
      throw new HttpError(400, `Le port ${next.port} n’est pas joignable depuis Internet : votre box (IPv4 partagée) n’ouvre que les ports ${range[0]} à ${range[1]}. Choisissez un port SFTP dans cette plage.`);
    }
    if (next.port !== s.port && !(await this.portAvailable(next.port))) throw new HttpError(409, `Le port ${next.port} est déjà utilisé`);
    const before = { ...s };
    this.store.data.settings.sftp = next;
    this.store.save();
    await this.start();
    // domaine ou port changé : enregistrement DNS et port de la box mis à jour
    let routing = {};
    if (before.domain !== next.domain || before.port !== next.port || before.enabled !== next.enabled) {
      this.ports?.schedule();
      if (this.publish && (before.domain || next.domain)) routing = await this.publish();
    }
    return { ...this.status(), ...routing };
  }
}
