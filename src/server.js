#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { Store } from './store.js';
import { Auth } from './auth.js';
import { AppManager } from './apps/manager.js';
import { Metrics } from './metrics.js';
import { AppMetrics } from './app-metrics.js';
import { Tunnel } from './tunnel.js';
import { PortManager } from './nat/index.js';
import { SftpService } from './sftp/index.js';
import { WebDavService } from './webdav.js';
import { DirectDav } from './webdav-direct.js';
import { NasStats } from './nas-stats.js';
import { TerminalService } from './terminal/index.js';
import { acceptWebSocket } from './http/ws.js';
import { routePerm } from './perms.js';
import { Updater } from './update.js';
import { AuditLog } from './audit.js';
import { Hardware } from './hardware.js';
import { bootId } from './system.js';
import { REFUSED_ALREADY_RUNNING, acquireInstanceLock, launchedByApp } from './instance.js';
import { Router } from './http/router.js';
import { serveStatic } from './http/static.js';
import { listPanelAssets, servePanelAsset } from './http/panel-assets.js';
import { HttpError, clientIp, readJson, sendJson } from './http/util.js';
import { authRoutes } from './routes/auth.js';
import { accountRoutes } from './routes/account.js';
import { appRoutes } from './routes/apps.js';
import { settingsRoutes } from './routes/settings.js';
import { portRoutes } from './routes/ports.js';
import { diskJobs, diskRoutes } from './routes/disks.js';
import { fileRoutes } from './routes/files.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Adresse du panel lui-même (en-tête Host), si elle est bien formée : la console de la machine s'y connecte en
// WebSocket (certains navigateurs, dont d'anciens Safari, ne l'incluent pas dans 'self')
const HOST_RE = /^([a-z0-9-]+(\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(:\d{1,5})?$/i;

function securityHeaders(res, req) {
  const host = String(req?.headers?.host || '');
  const ws = HOST_RE.test(host) ? ` ws://${host} wss://${host}` : '';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'${ws}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  );
}

export function createPanel(cfg = config) {
  for (const dir of [cfg.dataDir, cfg.appsDir, cfg.logsDir, cfg.tmpDir]) mkdirSync(dir, { recursive: true, mode: 0o750 });

  const store = new Store(cfg.dbFile);
  const auth = new Auth(store, cfg.dataDir);
  auth.ensureSetupToken();
  // compte Master (celui créé à l'installation) : désigné une fois pour les panels installés avant
  auth.ensureMaster();
  const tunnel = new Tunnel({ store, config: cfg });
  // les domaines des applis sont publiés par le tunnel Cloudflare
  const publish = async () => ({ tunnel: await tunnel.sync() });
  const apps = new AppManager({ store, config: cfg, publish });
  // ports de la box : serveurs de jeux créés, supprimés ou changés de port → redirections mises à jour
  const ports = new PortManager({ store, config: cfg, apps });
  apps.onPortsChange = () => ports.schedule();
  apps.publicPortRange = () => ports.range();
  // zone Cloudflare d'un domaine (sous-domaines web des ports de serveurs de jeux)
  apps.zoneName = (hostname) => tunnel.zoneName(hostname);
  // disque d'applications débranché puis rebranché : remonté au même endroit par le service root
  const disks = diskJobs(cfg);
  apps.onStorageMissing = (root) => disks.remount(root).catch(() => {});
  const metrics = new Metrics(path.join(cfg.dataDir, 'metrics.json'));
  const appMetrics = new AppMetrics(path.join(cfg.dataDir, 'app-metrics.json'), apps);
  const updater = new Updater({ store, config: cfg });
  const audit = new AuditLog({ file: path.join(cfg.dataDir, 'audit.log'), store });
  // mise à jour automatique lancée par le panel lui-même : notée dans le journal d'activité
  updater.onAutoUpdate = (version) => audit.record({ category: 'panel', label: 'Mise à jour automatique du panel lancée', detail: `vers la version ${version}` });
  const hardware = new Hardware({ config: cfg });
  // accès SFTP au dossier de chaque application (démarré avec le panel)
  const sftp = new SftpService({ store, config: cfg, auth, apps, audit, publish, ports, tunnel });
  ports.onRangeChange = () => {
    sftp.fitPort().catch(() => {});
    directDav.fitPort().catch(() => {});
  };
  // lecteur réseau (WebDAV) : le dossier d'une application comme un disque sous Windows, macOS ou Linux
  const webdav = new WebDavService({ store, auth, apps, audit, config: cfg });
  // lecteur réseau en accès direct (HTTPS sur un port de la box, certificat Let's Encrypt)
  const directDav = new DirectDav({ store, config: cfg, webdav, tunnel, ports, apps, audit, publish });
  webdav.direct = directDav;
  // NAS : place occupée (mesurée toutes les heures)
  const nasStats = new NasStats({ apps, file: path.join(cfg.dataDir, 'nas-stats.json') });
  // console de la machine (Paramètres → Hardware)
  const terminal = new TerminalService({ config: cfg, audit });

  const router = new Router();
  const deps = { store, auth, apps, config: cfg, metrics, appMetrics, tunnel, updater, publish, audit, hardware, ports, sftp, webdav, directDav, nasStats, terminal, diskJobs: disks };
  authRoutes(router, deps);
  accountRoutes(router, deps);
  appRoutes(router, deps);
  fileRoutes(router, deps);
  settingsRoutes(router, deps);
  portRoutes(router, deps);
  diskRoutes(router, deps);

  async function handle(req, res) {
    securityHeaders(res, req);
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    try {
      if (webdav.matches(req, pathname)) {
        await webdav.handle(req, res, pathname);
        return;
      }
      if (pathname.startsWith('/docs/images/')) {
        await serveStatic(req, res, path.join(cfg.root, 'docs', 'images'), pathname.slice('/docs/images'.length));
        return;
      }
      if (!pathname.startsWith('/api/') && !pathname.startsWith('/hooks/')) {
        if (await servePanelAsset(req, res, cfg.publicDir, pathname, cfg.version)) return;
        await serveStatic(req, res, cfg.publicDir, pathname, { cacheControl: 'no-cache' });
        return;
      }
      const match = router.match(req.method, pathname);
      if (!match) throw new HttpError(404, 'Route introuvable');
      const { route, params } = match;

      // Protection CSRF : les navigateurs ne peuvent pas ajouter cet en-tête depuis un autre site.
      if (pathname.startsWith('/api/') && MUTATING.has(req.method) && req.headers['x-astra'] !== '1') {
        throw new HttpError(403, 'En-tête X-Astra manquant');
      }
      const ctx = {
        req,
        res,
        url,
        params,
        query: url.searchParams,
        ip: clientIp(req),
        user: null,
        body: null,
        // le corps lu est gardé pour le journal d'activité
        json: async (limit = cfg.limits.jsonBody) => (ctx.body = await readJson(req, limit)),
      };
      if (route.auth) {
        ctx.user = auth.userFromRequest(req);
        if (!ctx.user) throw new HttpError(401, 'Non connecté');
        if (route.admin && ctx.user.role !== 'admin') throw new HttpError(403, 'Action réservée aux administrateurs');
        if (route.app) {
          const app = apps.getFor(ctx.user, params.id); // 404 si l'appli n'est pas accessible à ce compte
          // droit sur l'application demandé par la route (console, fichiers, démarrage…)
          const perm = routePerm(req.method, route.pattern);
          if (perm) apps.assertPerm(ctx.user, app, perm);
        }
      }
      // journal d'activité : chaque action réussie d'un compte connecté
      const pre = ctx.user && MUTATING.has(req.method) ? audit.prepare(ctx, route, apps) : null;
      const extra = pre?.key === 'POST /api/update/apply' ? { version: updater.state.latestVersion } : {};
      const result = await route.handler(ctx);
      if (pre) audit.done(pre, ctx, result, extra);
      if (!res.headersSent) sendJson(res, 200, result ?? { ok: true });
    } catch (err) {
      if (!(err instanceof HttpError)) {
        if (err.code === 'ENOENT') err = new HttpError(404, 'Fichier ou dossier introuvable');
        else if (err.code === 'EACCES' || err.code === 'EPERM') err = new HttpError(403, 'Permission refusée');
        else console.error(err);
      }
      // réponse envoyée avant d'avoir lu tout le corps (envoi trop gros refusé…) : la connexion ne sera pas réutilisée,
      // sinon le client enverrait sa requête suivante sur une connexion que le serveur ferme
      if (!req.complete && !res.headersSent) res.setHeader('Connection', 'close');
      if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || 'Erreur interne' });
      else res.end();
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res);
  });
  server.requestTimeout = 60 * 60 * 1000; // gros téléversements sur une connexion lente
  server.headersTimeout = 60 * 1000;

  // Shell de la machine : WebSocket réservé aux administrateurs, depuis une page du panel (même origine). Le premier
  // message ouvre la session : { t: 'start', cols, rows }.
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    if (url.pathname !== '/api/terminal/ws') return refuse('404 Not Found');
    const user = auth.userFromRequest(req);
    let sameOrigin = false;
    try {
      sameOrigin = new URL(req.headers.origin).host === req.headers.host;
    } catch {
      sameOrigin = false;
    }
    if (!user || user.role !== 'admin' || !sameOrigin) return refuse('403 Forbidden');
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return undefined;
    ws.once('message', (msg) => {
      try {
        const start = JSON.parse(String(msg));
        if (start.t !== 'start') throw new Error('Message de départ attendu');
        terminal.open(ws, { user, ip: clientIp(req) }, start);
      } catch (err) {
        ws.send(JSON.stringify({ t: 'error', message: err.message }));
        ws.close(1011, 'refusé');
      }
    });
    return undefined;
  });

  return { server, store, auth, apps, metrics, appMetrics, tunnel, updater, audit, hardware, ports, sftp, webdav, directDav, nasStats, terminal };
}

async function main() {
  // Garde-fous : jamais lancé par une application du panel, et un seul panel par dossier de données
  const fromApp = launchedByApp();
  if (fromApp) {
    console.error(fromApp);
    process.exit(1);
  }
  const lock = acquireInstanceLock(config.dataDir);
  if (!lock.ok) {
    console.error(
      `✖ ${REFUSED_ALREADY_RUNNING} (${config.dataDir}${lock.pid ? `, processus ${lock.pid}` : ''}) : un second panel ne peut pas démarrer. ` +
        'Le service tourne déjà : sudo systemctl status astrapanel',
    );
    process.exit(1);
  }

  const panel = createPanel();
  const { server, store, auth, apps, metrics, appMetrics, tunnel, updater, ports, sftp, directDav, nasStats, terminal } = panel;

  // Premier lancement depuis le démarrage de la machine ? (sans identifiant connu, on considère un simple redémarrage)
  const currentBoot = bootId();
  const systemBoot = Boolean(currentBoot && store.data.state.bootId && store.data.state.bootId !== currentBoot);
  if (currentBoot !== store.data.state.bootId) {
    store.data.state.bootId = currentBoot;
    store.save();
  }

  // Le tunnel Cloudflare démarre tout de suite, en même temps que le serveur web du panel.
  tunnel.bootstrap();

  server.listen(config.port, config.host, async () => {
    console.log(`AstraPanel ${config.version} — http://${config.host === '0.0.0.0' ? '<ip-de-la-machine>' : config.host}:${config.port}`);
    console.log(`Données : ${config.dataDir}`);
    const token = auth.ensureSetupToken();
    if (token) {
      console.log('──────────────────────────────────────────────');
      console.log(` Première connexion : jeton d'installation = ${token}`);
      console.log(` (aussi disponible dans ${config.dataDir}/setup-token)`);
      console.log('──────────────────────────────────────────────');
    }
    metrics.start();
    appMetrics.start();
    nasStats.start();
    updater.start();
    // disques des applications : pause si l'un d'eux est absent, reprise à son retour
    apps.startStorageWatch();
    apps.bootstrap({ systemBoot });
    // ports de la box : détection de l'opérateur au premier lancement, puis redirections tenues à jour
    ports.bootstrap();
    // lecteur réseau en accès direct : serveur HTTPS, puis certificat demandé ou renouvelé
    directDav
      .fitPort()
      .catch(() => {})
      .then(() => directDav.bootstrap())
      .catch((err) => console.error(`Lecteur réseau (accès direct) : ${err.message}`));
    // SFTP : démarré, puis placé dans la plage de ports de la box si elle est connue (IPv4 partagée)
    sftp
      .start()
      .then(() => sftp.fitPort())
      .then(() => {
        const s = sftp.status();
        if (s.running) console.log(`SFTP : port ${s.listenPort}`);
        else if (s.error) console.error(`SFTP indisponible : ${s.error}`);
      });
  });
  server.on('error', (err) => {
    console.error(`Impossible de démarrer le serveur : ${err.message}`);
    process.exit(1);
  });

  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} reçu : arrêt des applications…`);
    server.close();
    metrics.stop();
    appMetrics.stop();
    nasStats.stop();
    terminal.stop();
    updater.stop();
    ports.shutdown();
    await Promise.all([apps.shutdown(), tunnel.shutdown(), sftp.stop(), directDav.shutdown()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
