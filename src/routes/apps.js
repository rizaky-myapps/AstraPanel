import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { createReadStream, existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { stripAnsi } from '../apps/logs.js';
import { HttpError, readBody, receiveToFile, streamLog } from '../http/util.js';
import { RANGE_LIST } from '../metrics.js';
import { FLAVORS, listVersions, machineCores, machineMemory } from '../apps/minecraft.js';
import { FIVEM_BUILDS, FIVEM_MODES, fivemSupported } from '../apps/fivem.js';
import { DB_LABELS, listSeries } from '../apps/database.js';
import { accountPerms, fieldsPerms } from '../perms.js';
import { deepSubdomain, domainOwner, normalizeDomains } from '../domains.js';
import { statfs } from 'node:fs/promises';
import { publicIp } from '../tunnel.js';
import { appLocations } from './disks.js';

export function sendDownload(res, file, size, name, type = 'application/octet-stream') {
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Cache-Control': 'no-store',
  });
  createReadStream(file).pipe(res);
}

export function appRoutes(router, { apps, appMetrics, config, store, ports, tunnel, nasStats }) {
  // Domaines proposés pour les applications : zones du compte Cloudflare (mode « Géré depuis le panel », gardées
  // 5 minutes) et domaines déjà utilisés (applications, panel)
  let zoneCache = { at: 0, names: [] };
  async function rootDomains(user) {
    const cf = store.data.settings.tunnel;
    if (tunnel && cf.mode === 'api' && cf.api?.apiToken && cf.api?.accountId && Date.now() - zoneCache.at > 5 * 60_000) {
      try {
        zoneCache = { at: Date.now(), names: (await tunnel.zones(cf.api.accountId)).map((z) => z.name) };
      } catch {
        zoneCache = { at: Date.now() - 4 * 60_000, names: zoneCache.names }; // nouvel essai dans une minute
      }
    }
    const roots = new Set(zoneCache.names);
    // un utilisateur ne voit que les domaines de ses applications (un administrateur : tous, et celui du panel)
    const mine = user?.role === 'admin' ? apps.apps : apps.apps.filter((a) => apps.canAccess(user, a));
    const admin = user?.role === 'admin';
    const used = [...mine.flatMap((a) => a.domains || []), admin ? store.data.settings.panelDomain : '', admin ? store.data.settings.sftp?.domain : ''].filter(Boolean);
    for (const d of used) {
      const zone = zoneCache.names.find((z) => d === z || d.endsWith(`.${z}`));
      roots.add(zone || d.split('.').slice(-2).join('.'));
    }
    return [...roots].sort();
  }

  const q = (ctx, key) => ctx.query.get(key) ?? '';

  // --- Applications -------------------------------------------------------
  // L'accès aux routes /api/apps/:id… est vérifié une fois pour toutes dans server.js (apps.getFor).
  router.get('/api/apps', (ctx) => apps.list(ctx.user));
  router.post('/api/apps', async (ctx) => apps.create(await ctx.json(), ctx.user));
  router.get('/api/apps/:id', (ctx) => apps.serialize(apps.get(ctx.params.id), ctx.user));
  router.patch('/api/apps/:id', async (ctx) => {
    const input = await ctx.json();
    const app = apps.get(ctx.params.id);
    // variables, dépôt Git ou réglages : chacun son droit
    for (const perm of fieldsPerms(input)) apps.assertPerm(ctx.user, app, perm);
    if (app.type === 'minecraft') {
      apps.assertRam(ctx.user, input.mc?.ramMax);
      apps.assertCores(ctx.user, input.mc?.cores);
    }
    // compte obligé d'utiliser un nom de domaine : il ne peut pas tous les retirer
    if ('domains' in input && ctx.user.role !== 'admin' && accountPerms(ctx.user).requireDomain && app.type !== 'bot' && app.type !== 'nas' && !normalizeDomains(input.domains).length) {
      throw new HttpError(400, 'Votre compte doit utiliser un nom de domaine : gardez-en au moins un');
    }
    const result = await apps.update(ctx.params.id, input);
    return { ...result, app: apps.serialize(apps.get(ctx.params.id), ctx.user) };
  });
  // suppression : administrateurs, ou le créateur si son compte en a le droit
  router.delete('/api/apps/:id', async (ctx) => {
    const app = apps.get(ctx.params.id);
    if (ctx.user.role !== 'admin' && !(app.ownerId === ctx.user.id && accountPerms(ctx.user).deleteOwn)) {
      throw new HttpError(403, 'Suppression réservée aux administrateurs (ou au créateur, si son compte en a le droit)');
    }
    const result = await apps.remove(ctx.params.id);
    appMetrics?.forget(ctx.params.id);
    return result;
  });

  // Ports attitrés d'un serveur de jeu (onglet Ports) : description et protocole ; ouverture dans la box
  // réglée par un administrateur (Paramètres → Gestion de PORT)
  router.get('/api/apps/:id/ports', (ctx) => {
    const app = apps.get(ctx.params.id);
    const routes = ports?.state?.routes || [];
    const statusOf = (key) => routes.find((r) => r.key === key)?.status || null;
    return {
      port: app.port,
      // port du jeu : ouvert sauf s'il est fermé (par l'utilisateur, ou de force par un administrateur)
      main: { port: app.port, open: !ports?.settings.skip.includes(app.id), blocked: Boolean(app.portBlocked), status: statusOf(`app:${app.id}`) },
      extraPorts: (app.extraPorts || []).map((x) => ({ ...x, blocked: Boolean(x.blocked), status: statusOf(`extra:${app.id}:${x.port}`) })),
      domain: app.domains?.[0] || '',
      range: ports?.range() || null,
      boxManaged: Boolean(ports?.settings.enabled),
    };
  });
  router.patch('/api/apps/:id/ports', async (ctx) => {
    const { ports: list } = await ctx.json();
    return apps.updateExtraPorts(ctx.params.id, list);
  });
  // ouvrir / fermer un port dans la box, sans administrateur (sauf port fermé de force par un administrateur)
  router.patch('/api/apps/:id/ports/open', async (ctx) => {
    const { port, open } = await ctx.json();
    apps.setPortOpen(ctx.params.id, Number(port), open === true);
    await ports?.sync().catch(() => {});
    return { ok: true };
  });

  // Disponibilité d'un nom de domaine (sélecteur de domaine) : déjà utilisé dans le panel, absent du compte
  // Cloudflare, enregistrement DNS existant ; kind=http : publié par le tunnel (HTTPS, un seul niveau de sous-domaine
  // couvert par le certificat gratuit)
  router.get('/api/domains/check', async (ctx) => {
    let name;
    try {
      [name] = normalizeDomains(ctx.query.get('name') || '');
    } catch (err) {
      return { status: 'invalid', message: err.message };
    }
    if (!name) return { status: 'invalid', message: 'Nom de domaine vide' };
    const appId = ctx.query.get('app') || null;
    const owner = domainOwner(store, name, appId, { exceptSftp: ctx.query.get('for') === 'sftp', exceptWebdav: ctx.query.get('for') === 'webdav' });
    if (owner && !(ctx.query.get('for') === 'panel' && owner.kind === 'panel')) {
      // le nom d'une application n'est donné qu'à ceux qui y ont accès
      const visible = owner.app ? apps.canAccess(ctx.user, owner.app) : ctx.user.role === 'admin';
      return { status: 'taken', message: `Déjà utilisé par ${visible ? owner.label : 'une autre application'}` };
    }
    const cf = await tunnel?.checkDomain(name).catch(() => null);
    if (cf && cf.status !== 'ok') return { status: cf.status, message: cf.message };
    if (ctx.query.get('kind') !== 'dns' && deepSubdomain(name, cf?.zone || undefined)) {
      return { status: 'deep', message: 'Deux niveaux de sous-domaine : le certificat HTTPS gratuit de Cloudflare ne couvre qu’un niveau (préférez un tiret, par exemple txadmin-rp au lieu de txadmin.rp)' };
    }
    return { status: 'ok', message: cf ? 'Disponible' : 'Disponible dans le panel' };
  });

  // NAS : place libre du disque où il sera créé (taille maximale à la création)
  router.get(
    '/api/nas/space',
    async () => {
      const base = apps.baseFor('nas') || config.appsDir;
      const s = await statfs(base).catch(() => null);
      return { free: s ? s.bavail * s.bsize : null, total: s ? s.blocks * s.bsize : null };
    },
    { admin: true },
  );

  // FiveM : disponible sur cette machine ? (FXServer n'existe que pour x86-64)
  router.get('/api/fivem', () => ({ supported: fivemSupported(), arch: process.arch, modes: FIVEM_MODES, builds: FIVEM_BUILDS }));
  // Bases de données : versions proposées pour cette machine (MongoDB : par série ; MySQL, MariaDB : séries LTS)
  router.get('/api/databases/versions', async (ctx) => {
    const engine = q(ctx, 'engine');
    return { engine, label: DB_LABELS[engine], series: await listSeries(engine), memory: Math.floor(os.totalmem() / 1048576) };
  });
  // Onglet Connexion d'une base : identifiants, bases existantes ; création d'une base (MySQL, MariaDB) ; nouveau mot de passe
  router.get('/api/apps/:id/database', (ctx) => apps.databaseInfo(ctx.params.id));
  router.post('/api/apps/:id/database/databases', async (ctx) => apps.createDatabase(ctx.params.id, (await ctx.json()).name));
  router.post('/api/apps/:id/database/password', (ctx) => apps.newDatabasePassword(ctx.params.id));

  router.get('/api/domains', async (ctx) => ({ domains: await rootDomains(ctx.user) }));

  // Serveurs Minecraft : versions disponibles et ressources de la machine (création, réglages)
  router.get('/api/minecraft/versions', async (ctx) => {
    const flavor = ctx.query.get('flavor') || 'paper';
    // liste des versions injoignable (Paper, Mojang, Forge) : la mémoire et les cœurs de la machine restent connus (limites
    // des champs), la liste propose seulement « Dernière version »
    let versions = [];
    let error = null;
    try {
      versions = await listVersions(flavor);
    } catch (err) {
      if (err.status === 400) throw err;
      error = err.message;
    }
    return { flavor, flavors: FLAVORS, versions: versions.map((v) => v.id), error, memory: machineMemory(), cores: machineCores() };
  });

  // Serveurs Minecraft : adresses utiles pour les joueurs (IP publique de la box, IP de la machine sur le réseau
  // local) et gestion du DNS (automatique si le panel est relié à un compte Cloudflare)
  // ?app=<id> : en plus, l'état de l'ouverture de son port sur la box (onglet « Gestion de PORT »)
  router.get('/api/minecraft/network', async (ctx) => {
    const appId = ctx.query.get('app');
    const portForward = appId && ports && apps.list(ctx.user).some((a) => a.id === appId) ? ports.routeFor(appId) : null;
    const lanIp =
      portForward?.lanIp ||
      Object.values(os.networkInterfaces())
        .flat()
        .find((i) => i && i.family === 'IPv4' && !i.internal)?.address ||
      null;
    const cf = store.data.settings.tunnel;
    let ip = null;
    try {
      ip = await publicIp();
    } catch {
      // pas d'accès à Internet : l'interface l'indique
    }
    return { publicIp: ip, lanIp, dnsAuto: Boolean(cf.mode === 'api' && cf.api?.apiToken && cf.api?.accountId), portForward };
  });

  // Historique processeur / mémoire de l'application (onglet Statistiques)
  router.get('/api/apps/:id/metrics', (ctx) => {
    const app = apps.get(ctx.params.id);
    const data = appMetrics.query(app.id, ctx.query.get('range') || '1h');
    if (!data) throw new HttpError(400, `Période inconnue (${RANGE_LIST})`);
    const rt = apps.rt(app.id);
    return {
      ...data,
      memTotal: Math.round(os.totalmem() / 1024 / 1024),
      cpus: os.cpus().length,
      runtime: { status: rt.status, startedAt: rt.child ? rt.startedAt : null, restarts: rt.crashCount, cpu: rt.cpu, memory: rt.memory },
    };
  });

  // NAS : place occupée, historique et disque (onglet Statistiques)
  router.get('/api/apps/:id/storage-stats', async (ctx) => {
    const app = apps.get(ctx.params.id);
    if (app.type !== 'nas') throw new HttpError(400, 'Statistiques de stockage : NAS seulement');
    return { ...(await nasStats.query(app, { live: ctx.query.get('live') === '1' })), quota: app.quota || null, now: Date.now() };
  });

  // dossier de l'application déplacé vers un autre disque (base : un des emplacements proposés, null : data/apps)
  router.post(
    '/api/apps/:id/move',
    async (ctx) => {
      const { base = null } = await ctx.json();
      if (base !== null) {
        const allowed = (await appLocations(config)).filter((l) => l.id !== 'default').map((l) => l.path);
        if (!allowed.includes(base)) throw new HttpError(400, 'Emplacement inconnu : préparez d’abord le disque (Stockage)');
      }
      return { app: await apps.move(ctx.params.id, base) };
    },
    { admin: true },
  );
  router.post('/api/apps/:id/start', (ctx) => apps.start(ctx.params.id));
  router.post('/api/apps/:id/stop', (ctx) => apps.stop(ctx.params.id));
  router.post('/api/apps/:id/restart', (ctx) => apps.restart(ctx.params.id));
  router.post('/api/apps/:id/kill', (ctx) => apps.kill(ctx.params.id));

  router.post('/api/apps/:id/tasks/cancel', (ctx) => apps.cancelTask(ctx.params.id));
  router.post('/api/apps/:id/tasks/:task', async (ctx) => {
    const { start } = await ctx.json();
    return apps.runTask(ctx.params.id, ctx.params.task, { start: Boolean(start) });
  });

  router.post('/api/apps/:id/stdin', async (ctx) => {
    const { text } = await ctx.json();
    if (typeof text !== 'string' || text.length > 10000) throw new HttpError(400, 'Commande invalide');
    apps.sendInput(ctx.params.id, text);
  });

  // --- Utilisateurs de l'application -----------------------------------------
  router.get('/api/apps/:id/members', (ctx) => apps.members(ctx.user, ctx.params.id));
  router.post('/api/apps/:id/members', async (ctx) => {
    const { userId } = await ctx.json();
    return apps.addMember(ctx.user, ctx.params.id, String(userId || ''));
  });
  router.delete('/api/apps/:id/members/:userId', (ctx) => apps.removeMember(ctx.user, ctx.params.id, ctx.params.userId));
  router.patch('/api/apps/:id/members/:userId', async (ctx) => apps.setMemberPerms(ctx.user, ctx.params.id, ctx.params.userId, (await ctx.json()).perms));

  router.post('/api/apps/:id/webhook', (ctx) => ({ webhookToken: apps.regenerateWebhook(ctx.params.id) }));

  router.post('/api/apps/:id/archive', async (ctx) => {
    const app = apps.get(ctx.params.id);
    const filename = path.basename(q(ctx, 'filename') || 'archive.zip');
    const tmp = path.join(config.tmpDir, `upload-${crypto.randomUUID()}`);
    await receiveToFile(ctx.req, tmp, config.limits.upload);
    try {
      await apps.importArchive(app.id, tmp, filename, { clean: q(ctx, 'clean') === '1' });
    } finally {
      await rm(tmp, { force: true });
    }
    if (q(ctx, 'deploy') === '1') apps.runTask(app.id, 'deploy', { start: q(ctx, 'start') === '1' });
    return apps.serialize(app, ctx.user);
  });

  // --- Journaux -----------------------------------------------------------
  router.get('/api/apps/:id/logs/stream', (ctx) => {
    streamLog(ctx.req, ctx.res, apps.logsFor(apps.get(ctx.params.id).id));
  });

  router.delete('/api/apps/:id/logs', (ctx) => {
    apps.logsFor(apps.get(ctx.params.id).id).clear();
  });

  router.get('/api/apps/:id/logs/download', async (ctx) => {
    const app = apps.get(ctx.params.id);
    const file = path.join(config.logsDir, `${app.id}.log`);
    if (!existsSync(file)) throw new HttpError(404, 'Aucun journal');
    // fichier téléchargé : texte brut, sans les codes de couleur (illisibles dans un éditeur de texte)
    const text = Buffer.from(stripAnsi(await readFile(file, 'utf8')));
    ctx.res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': text.length,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${app.id}.log`)}`,
      'Cache-Control': 'no-store',
    });
    ctx.res.end(text);
  });

  // --- Webhook de déploiement (GitHub, GitLab, Gitea…) --------------------
  router.post(
    '/hooks/deploy/:id/:token',
    async (ctx) => {
      const app = apps.checkWebhook(ctx.params.id, ctx.params.token);
      if (!app) {
        apps.noteRejectedWebhook(ctx.params.id);
        throw new HttpError(404, 'Webhook inconnu : adresse incorrecte. Recopiez l’adresse affichée dans l’onglet Déploiement de l’application (elle change quand on la régénère).');
      }
      // Gitea et Forgejo envoient aussi X-GitHub-Event : on les reconnaît d'abord
      const h = ctx.req.headers;
      const [provider, event] =
        [
          ['Forgejo', h['x-forgejo-event']],
          ['Gitea', h['x-gitea-event']],
          ['Gogs', h['x-gogs-event']],
          ['GitLab', h['x-gitlab-event']],
          ['GitHub', h['x-github-event']],
          ['Bitbucket', h['x-event-key']],
        ].find(([, value]) => value) || [null, null];

      let payload = null;
      const body = (await readBody(ctx.req, 5 * 1024 * 1024)).toString('utf8');
      try {
        const json = body.startsWith('payload=') ? decodeURIComponent(body.slice(8).replace(/\+/g, ' ')) : body;
        payload = JSON.parse(json);
      } catch {
        // corps vide ou non JSON : on déploie quand même
      }
      return apps.handleWebhook(app.id, { provider, event, payload });
    },
    { auth: false },
  );
}
