import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { Resolver } from 'node:dns/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { HttpError } from './http/util.js';
import { AcmeClient, LETSENCRYPT, keyPem, newKey } from './acme.js';
import { DAV_PREFIX } from './webdav.js';
import { assertDomainsFree, normalizeDomains } from './domains.js';

// Lecteur réseau en accès direct, en HTTPS, sans passer par le tunnel Cloudflare (donc sans sa limite de 100 Mo par
// fichier) :
//  - depuis Internet : https://<domaine>:<port>/dav/<application>/, comme le SFTP (domaine « DNS uniquement » vers la
//    box, port ouvert dans la box) ;
//  - chez soi : https://local.<domaine>:<port>/dav/…, un nom qui pointe sur l'adresse de la machine sur le réseau local
//    (directement vers elle, sans dépendre de la box).
// Le chiffrement (HTTPS, exigé par Windows) vient d'un certificat Let's Encrypt gratuit pour ces deux noms, obtenu et
// renouvelé par le panel : validation par des enregistrements DNS TXT créés chez Cloudflare (mode « Géré depuis le
// panel » du tunnel), sans port 80 à ouvrir.

const RENEW_CHECK = 12 * 3600_000;
const RETRY_AFTER = [3600_000, 6 * 3600_000, 24 * 3600_000]; // après un échec (limites de Let's Encrypt)
// noms couverts par le certificat : le domaine (Internet) et son nom local
export const directNames = (domain) => (domain ? [domain, `local.${domain}`] : []);
const sameNames = (a, b) => a.length === b.length && a.every((n) => b.includes(n));

export class DirectDav {
  constructor({ store, config, webdav, tunnel, ports = null, apps = null, audit = null, publish = null }) {
    Object.assign(this, { store, config, webdav, tunnel, ports, apps, audit, publish });
    this.dir = path.join(config.dataDir, 'webdav-tls');
    this.server = null;
    this.error = null;
    this.issuing = null;
    this.failures = 0;
    this.nextTry = 0;
    this.log = (line) => this.tunnel?.log?.system?.(`Lecteur réseau : ${line}`);
  }

  get settings() {
    return this.store.data.settings.webdav;
  }

  file(name) {
    return path.join(this.dir, name);
  }

  // Le panel peut créer les enregistrements DNS (domaine et validation) : tunnel « Géré depuis le panel »
  canIssue() {
    const cf = this.store.data.settings.tunnel;
    return Boolean(cf?.mode === 'api' && cf.api?.apiToken && cf.api?.accountId);
  }

  // Certificat enregistré : { key, cert, domain, validFrom, validTo } ou null
  readCert() {
    try {
      const cert = readFileSync(this.file('cert.pem'), 'utf8');
      const key = readFileSync(this.file('key.pem'), 'utf8');
      const x509 = new crypto.X509Certificate(cert);
      const names = [...(x509.subjectAltName || '').matchAll(/DNS:([^,\s]+)/g)].map((m) => m[1]);
      return { key, cert, names, domain: names[0] || null, validFrom: Date.parse(x509.validFrom), validTo: Date.parse(x509.validTo) };
    } catch {
      return null;
    }
  }

  // À demander ou à renouveler ? (renouvelé au dernier tiers de sa durée de validité)
  needsCert(now = Date.now()) {
    const domain = this.settings.domain;
    if (!this.settings.enabled || !domain) return false;
    const c = this.readCert();
    if (!c || !sameNames(c.names, directNames(domain))) return true;
    return c.validTo - now < (c.validTo - c.validFrom) / 3;
  }

  ensureCert({ force = false } = {}) {
    if (this.issuing) return this.issuing;
    const domain = this.settings.domain;
    if (!domain || !this.settings.enabled) return Promise.resolve(null);
    if (!force && (!this.needsCert() || Date.now() < this.nextTry)) return Promise.resolve(null);
    if (!this.canIssue()) {
      this.setCert({ status: 'error', error: 'Le certificat se demande par le DNS de Cloudflare : passez le tunnel en mode « Géré depuis le panel » (Paramètres → Tunnel Cloudflare)' });
      return Promise.resolve(null);
    }
    this.issuing = (async () => {
      this.setCert({ status: 'pending', error: null });
      this.log(`demande d’un certificat Let's Encrypt pour ${domain}…`);
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      let accountKey;
      if (existsSync(this.file('account.pem'))) accountKey = crypto.createPrivateKey(readFileSync(this.file('account.pem')));
      else {
        accountKey = newKey();
        writeFileSync(this.file('account.pem'), keyPem(accountKey), { mode: 0o600 });
      }
      const client = new AcmeClient({ directoryUrl: process.env.ASTRA_ACME_DIRECTORY || LETSENCRYPT, accountKey, log: this.log });
      const certKey = newKey();
      const pem = await client.certificate(directNames(domain), certKey, {
        set: (n, v) => this.tunnel.setTxt(n, v),
        remove: (n, v) => this.tunnel.removeTxt(n, v),
        wait: (n, v) => waitTxt(n, v),
      });
      // le domaine a pu changer pendant la demande : ce certificat ne sert plus
      if (this.settings.domain !== domain) return null;
      writeFileSync(this.file('key.pem'), keyPem(certKey), { mode: 0o600 });
      writeFileSync(this.file('cert.pem'), pem, { mode: 0o600 });
      const c = this.readCert();
      this.failures = 0;
      this.nextTry = 0;
      this.setCert({ status: 'ok', error: null, domain, validFrom: c?.validFrom || null, validTo: c?.validTo || null });
      this.log(`certificat obtenu pour ${domain}`);
      this.audit?.record({ category: 'panel', label: 'Certificat du lecteur réseau obtenu', detail: domain });
      await this.start();
      return c;
    })()
      .catch((err) => {
        this.failures++;
        this.nextTry = Date.now() + RETRY_AFTER[Math.min(this.failures, RETRY_AFTER.length) - 1];
        this.setCert({ status: 'error', error: err.message });
        this.log(`✖ certificat : ${err.message}`);
        this.audit?.record({ category: 'panel', label: 'Échec du certificat du lecteur réseau', detail: `${domain} : ${err.message}`.slice(0, 300) });
        return null;
      })
      .finally(() => {
        this.issuing = null;
      });
    return this.issuing;
  }

  setCert(patch) {
    this.store.data.settings.webdav = { ...this.settings, cert: { ...(this.settings.cert || {}), ...patch, at: Date.now() } };
    this.store.save();
  }

  // ---- Serveur HTTPS (seulement le lecteur réseau) ---------------------------------------------------------
  async start() {
    await this.stop();
    this.error = null;
    const { enabled, domain, port } = this.settings;
    if (!enabled || !domain) return;
    const c = this.readCert();
    if (!c || !sameNames(c.names, directNames(domain))) return; // en attente du certificat
    const server = https.createServer({ key: c.key, cert: c.cert }, (req, res) => {
      const { pathname } = new URL(req.url, 'https://localhost');
      if (this.webdav.matches(req, pathname)) return this.webdav.handle(req, res, pathname);
      const body = `Lecteur réseau AstraPanel : ${DAV_PREFIX}/<application>/\n`;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
      return res.end(body);
    });
    server.requestTimeout = 60 * 60 * 1000; // gros fichiers sur une connexion lente
    server.headersTimeout = 60 * 1000;
    const listen = (host) =>
      new Promise((resolve) => {
        const onError = (err) => resolve(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve(null);
        });
      });
    let err = await listen('::');
    if (err && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) err = await listen('0.0.0.0');
    if (err) {
      this.error = err.code === 'EADDRINUSE' ? `Le port ${port} est déjà utilisé par un autre programme` : err.code === 'EACCES' ? `Port ${port} non autorisé (choisissez un port à partir de 1024)` : err.message;
      return;
    }
    this.server = server;
  }

  async stop() {
    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    }
  }

  // Au démarrage du panel : serveur, puis demande ou renouvellement du certificat (vérifié deux fois par jour)
  async bootstrap() {
    await this.start();
    this.timer = setInterval(() => this.ensureCert().catch(() => {}), RENEW_CHECK);
    this.timer.unref?.();
    this.first = setTimeout(() => this.ensureCert().catch(() => {}), 15_000);
    this.first.unref?.();
  }

  async shutdown() {
    clearInterval(this.timer);
    clearTimeout(this.first);
    await this.stop();
  }

  // ---- Port (comme le SFTP : dans la plage que la box sait ouvrir) ---------------------------------------
  async portAvailable(port) {
    if (port === this.config.port || port === this.store.data.settings.sftp?.port) return false;
    if (this.apps?.apps.some((a) => a.port === port || a.extraPorts?.some((x) => x.port === port))) return false;
    if (this.ports?.settings.rules.some((r) => r.port === port)) return false;
    if (this.server?.listening && this.server.address().port === port) return true;
    return new Promise((resolve) => {
      const probe = net.createServer();
      probe.once('error', () => resolve(false));
      probe.listen(port, () => probe.close(() => resolve(true)));
    });
  }

  async fitPort() {
    const range = this.ports?.range();
    const s = this.settings;
    if (!range || !s.domain || (s.port >= range[0] && s.port <= range[1])) return null;
    const candidates = [50000 + (s.port % 10000), ...Array.from({ length: Math.min(500, range[1] - range[0] + 1) }, (_, i) => range[0] + i)];
    for (const p of candidates) {
      if (p >= Math.max(range[0], 1024) && p <= range[1] && (await this.portAvailable(p))) {
        const before = s.port;
        this.store.data.settings.webdav = { ...s, port: p };
        this.store.save();
        this.audit?.record({ category: 'panel', label: 'Port du lecteur réseau changé', detail: `${before} → ${p} (plage ouverte par la box : ${range[0]} à ${range[1]})` });
        await this.start();
        this.ports?.schedule();
        await this.publish?.().catch(() => {});
        return p;
      }
    }
    return null;
  }

  // ---- Réglages (administrateurs) -------------------------------------------------------------------------
  async update(input) {
    const s = this.settings;
    const next = { ...s };
    if ('domain' in input) {
      const domains = normalizeDomains(input.domain || '');
      if (domains.length > 1) throw new HttpError(400, 'Un seul domaine pour le lecteur réseau');
      if (domains[0]?.startsWith('*.')) throw new HttpError(400, 'Domaine invalide pour le lecteur réseau');
      if (domains[0]) assertDomainsFree(this.store, directNames(domains[0]), null, { exceptWebdav: true });
      next.domain = domains[0] || '';
    }
    if ('port' in input) {
      const port = Number(input.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'Port invalide (1024 à 65535)');
      next.port = port;
    }
    const range = this.ports?.range();
    if (next.domain && range && next.port !== s.port && (next.port < range[0] || next.port > range[1])) {
      throw new HttpError(400, `Le port ${next.port} n’est pas joignable depuis Internet : votre box (IPv4 partagée) n’ouvre que les ports ${range[0]} à ${range[1]}`);
    }
    if (next.port !== s.port && !(await this.portAvailable(next.port))) throw new HttpError(409, `Le port ${next.port} est déjà utilisé`);
    const domainChanged = next.domain !== s.domain;
    if (domainChanged) next.cert = null;
    this.store.data.settings.webdav = next;
    this.store.save();
    if (next.domain) await this.fitPort();
    await this.start();
    this.ports?.schedule();
    const routing = domainChanged || next.port !== s.port ? (await this.publish?.()) || {} : {};
    // nouveau domaine : certificat demandé tout de suite (en arrière-plan : une à deux minutes)
    if (next.domain && domainChanged) this.ensureCert({ force: true });
    return { ...this.status(), ...routing };
  }

  // Où en est l'accès direct : DNS, box, certificat, serveur
  status() {
    const s = this.settings;
    const route = this.tunnel?.lastSync?.routes?.find((r) => r.hostname === s.domain);
    const localRoute = s.domain ? this.tunnel?.lastSync?.routes?.find((r) => r.hostname === `local.${s.domain}`) : null;
    const box = this.ports?.state?.routes?.find((r) => r.key === 'webdav');
    const running = Boolean(this.server?.listening);
    return {
      domain: s.domain || '',
      port: s.port,
      running,
      error: this.error,
      canIssue: this.canIssue(),
      cert: s.cert || null,
      issuing: Boolean(this.issuing),
      range: this.ports?.range() || null,
      // même forme que le SFTP (Paramètres → Général)
      dns: { auto: this.canIssue(), status: route?.status || null, message: route?.message || '', publicIp: this.tunnel?.publicIp || null },
      portForward: this.ports ? { enabled: this.ports.settings.enabled, method: this.ports.method(), status: box?.status || null, message: box?.message || '' } : null,
      url: running && s.domain ? `https://${s.domain}${s.port === 443 ? '' : `:${s.port}`}${DAV_PREFIX}/` : null,
      localUrl: running && s.domain ? `https://local.${s.domain}${s.port === 443 ? '' : `:${s.port}`}${DAV_PREFIX}/` : null,
      localDns: { status: localRoute?.status || null, message: localRoute?.message || '', ip: localRoute?.ip || null },
    };
  }
}

// Attend que l'enregistrement TXT de validation soit visible (résolveurs publics), deux minutes au plus : Let's Encrypt
// le lit sur les serveurs de Cloudflare, en général à jour en quelques secondes. ASTRA_ACME_DNS_WAIT : 0 pour ne pas
// attendre (tests), ou une durée fixe en millisecondes à la place de la vérification.
async function waitTxt(name, value) {
  const fixed = process.env.ASTRA_ACME_DNS_WAIT;
  if (fixed !== undefined) return new Promise((r) => setTimeout(r, Number(fixed) || 0));
  const resolver = new Resolver({ timeout: 4000, tries: 1 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const found = await resolver.resolveTxt(name).then((rows) => rows.some((parts) => parts.join('') === value), () => false);
    if (found) return new Promise((r) => setTimeout(r, 5000)); // un peu de marge pour tous les serveurs de Cloudflare
    await new Promise((r) => setTimeout(r, 4000));
  }
  return undefined; // pas vu d'ici (résolveur injoignable ?) : Let's Encrypt essaie quand même
}
