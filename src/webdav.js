import crypto from 'node:crypto';
import path from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, cp, lstat, mkdir, open, readdir, rename, rm, stat, statfs, unlink, utimes } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolveInside, statPath } from './apps/files.js';
import { HttpError, clientIp, readBody } from './http/util.js';
import { accountPerms } from './perms.js';

// Lecteur réseau (WebDAV, RFC 4918) : Windows (Ce PC → Connecter un lecteur réseau), macOS (Finder → Se connecter au
// serveur) et Linux (davs://) montent le dossier d'une application comme un disque, sans rien installer.
// Adresse : https://<domaine du panel>/dav/<application>/ ; /dav/ seul liste les applications du compte.
// Connexion : pseudo et mot de passe du compte du panel, en authentification Basic (Windows ne l'accepte qu'en HTTPS,
// fourni par le tunnel Cloudflare). Mêmes droits que le gestionnaire de fichiers : seuls les comptes qui ont accès à
// l'application entrent, ne voient que son dossier (liens symboliques qui en sortent refusés), et rien n'est servi tant
// que son disque est absent. Les verrous (LOCK) sont acceptés sans être imposés : Windows et Office en demandent un
// avant d'écrire.

export const DAV_PREFIX = '/dav';
const METHODS = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK';
const XML_LIMIT = 256 * 1024;
const AUTH_CACHE_TTL = 10 * 60 * 1000; // mot de passe vérifié (scrypt) une fois, pas à chaque requête
const AUTH_CACHE_MAX = 1000;
const LOGIN_LOG_EVERY = 6 * 3600 * 1000;
// fichier en cours d'envoi : écrit à côté puis renommé, jamais visible à moitié (et masqué dans les listes)
const PART_PREFIX = '.~astrapanel-';
const SUPPORTED_LOCK =
  '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry>' +
  '<D:lockentry><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const exists = (p) => lstat(p).then(() => true, () => false);

// Chemin demandé → { appId, rel } (segments décodés ; rien qui puisse remonter ou changer de dossier)
export function parseDavPath(pathname) {
  const rest = pathname.slice(DAV_PREFIX.length);
  const segs = rest
    .split('/')
    .filter(Boolean)
    .map((s) => {
      let v;
      try {
        v = decodeURIComponent(s);
      } catch {
        throw new HttpError(400, 'Chemin invalide');
      }
      if (!v || v === '.' || v === '..' || /[/\\\0]/.test(v)) throw new HttpError(400, 'Chemin invalide');
      return v;
    });
  return { appId: segs[0] || null, rel: segs.slice(1).join('/') };
}

function href(appId, rel = '', dir = false) {
  const segs = [appId, ...rel.split('/')].filter(Boolean).map(encodeURIComponent);
  return `${DAV_PREFIX}/${segs.join('/')}${dir && segs.length ? '/' : ''}`;
}

function etag(st) {
  return `"${st.ino.toString(16)}-${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
}

// Propriétés d'un fichier ou d'un dossier, dans une réponse PROPFIND
function responseXml(h, st, name, quota = null) {
  const dir = st.isDirectory();
  const props = [
    `<D:displayname>${esc(name)}</D:displayname>`,
    `<D:resourcetype>${dir ? '<D:collection/>' : ''}</D:resourcetype>`,
    `<D:creationdate>${new Date(st.birthtimeMs || st.ctimeMs).toISOString()}</D:creationdate>`,
    `<D:getlastmodified>${st.mtime.toUTCString()}</D:getlastmodified>`,
    `<D:getetag>${esc(etag(st))}</D:getetag>`,
    SUPPORTED_LOCK,
    '<D:lockdiscovery/>',
  ];
  if (!dir) props.push(`<D:getcontentlength>${st.size}</D:getcontentlength>`, '<D:getcontenttype>application/octet-stream</D:getcontenttype>');
  // espace libre du disque : affiché par Windows pour le lecteur
  if (dir && quota) props.push(`<D:quota-available-bytes>${quota.available}</D:quota-available-bytes>`, `<D:quota-used-bytes>${quota.used}</D:quota-used-bytes>`);
  return `<D:response><D:href>${esc(h)}</D:href><D:propstat><D:prop>${props.join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

const multistatus = (body, ns = '') => `<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"${ns}>${body}</D:multistatus>`;

// Infos d'un dossier sans stat (dossier racine /dav/ et applications dont le disque est absent)
const fakeDir = (mtime = Date.now()) => ({ isDirectory: () => true, ino: 0, size: 0, mtimeMs: mtime, birthtimeMs: mtime, ctimeMs: mtime, mtime: new Date(mtime) });

export class WebDavService {
  constructor({ store, auth, apps, audit = null, config = null }) {
    Object.assign(this, { store, auth, apps, audit, config });
    this.cache = new Map(); // identifiants vérifiés → { userId, hash, expires }
    this.pending = new Map(); // vérifications en cours (Windows envoie plusieurs requêtes en même temps)
    this.loginLog = new Map();
  }

  get settings() {
    return this.store.data.settings.webdav;
  }

  // Adresse et état, pour tous les comptes (fenêtre « Lecteur réseau » de chaque application). Adresses :
  //  - accès direct en HTTPS (si un domaine est réglé, voir webdav-direct.js) : chez soi (local.<domaine>, directement
  //    vers la machine) et depuis Internet (<domaine>, par la box), sans limite de taille ;
  //  - par le tunnel Cloudflare (domaine du panel) : partout, mais Cloudflare refuse les envois de plus de 100 Mo.
  status() {
    const domain = this.store.data.settings.panelDomain || '';
    const tunnel = this.store.data.settings.tunnel;
    const d = this.direct?.status() || null;
    return {
      enabled: this.settings.enabled,
      panelDomain: domain,
      tunnel: Boolean(tunnel?.enabled),
      url: domain ? `https://${domain}${DAV_PREFIX}/` : null,
      direct: d?.url || null,
      directLocal: d?.localUrl || null,
      // accès direct réglé mais pas encore prêt (certificat en cours de demande, erreur)
      directPending: Boolean(d?.domain && !d.url),
      internetLimit: 100 * 1000 * 1000,
    };
  }

  update(input) {
    if ('enabled' in input) this.store.data.settings.webdav = { ...this.settings, enabled: input.enabled === true };
    this.store.save();
    return this.status();
  }

  // Requêtes pour le lecteur réseau : /dav/…, plus la racine du site que Windows interroge (OPTIONS, PROPFIND)
  matches(req, pathname) {
    if (pathname === DAV_PREFIX || pathname.startsWith(`${DAV_PREFIX}/`)) return true;
    return pathname === '/' && this.settings.enabled && (req.method === 'OPTIONS' || req.method === 'PROPFIND');
  }

  // ---- Connexion : pseudo et mot de passe du compte du panel ----------------------------------------------
  async user(req, ip, appId) {
    const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(req.headers.authorization || '');
    if (!m) throw new HttpError(401, 'Identifiant et mot de passe du compte AstraPanel');
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    // Windows peut préfixer l'identifiant par un nom de machine (« machine\pseudo »)
    const username = (i < 0 ? decoded : decoded.slice(0, i)).split('\\').pop();
    const password = i < 0 ? '' : decoded.slice(i + 1);
    const key = crypto.createHmac('sha256', this.auth.secret).update(`${username}\n${password}`).digest('base64url');

    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) {
      const user = this.store.data.users.find((u) => u.id === hit.userId);
      // mot de passe changé ou compte supprimé depuis : vérifié à nouveau
      if (user && user.hash === hit.hash) return user;
    }
    this.cache.delete(key);

    let pending = this.pending.get(key);
    if (!pending) {
      pending = (async () => {
        this.auth.checkRateLimit(`dav:${ip}`); // 10 essais par adresse IP toutes les 15 minutes
        const user = await this.auth.login(username, password);
        if (!user) {
          this.audit?.record({ ip, category: 'compte', label: 'Échec de connexion au lecteur réseau', detail: `identifiant : ${username.slice(0, 80)}` });
          return null;
        }
        this.auth.resetRateLimit(`dav:${ip}`);
        if (this.cache.size >= AUTH_CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(key, { userId: user.id, hash: user.hash, expires: Date.now() + AUTH_CACHE_TTL });
        return user;
      })().finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    const user = await pending;
    if (!user) throw new HttpError(401, 'Identifiant ou mot de passe incorrect');
    // journal d'activité : une entrée par compte, adresse et application (pas à chaque requête de Windows)
    const app = appId ? this.apps.find(appId) : null;
    const logKey = `${user.id}|${ip}|${app?.id || ''}`;
    if (!(this.loginLog.get(logKey) > Date.now()) && (!appId || (app && this.apps.canAccess(user, app)))) {
      if (this.loginLog.size > 5000) this.loginLog.clear();
      this.loginLog.set(logKey, Date.now() + LOGIN_LOG_EVERY);
      this.audit?.record({ user, ip, category: 'fichiers', label: 'Connexion au lecteur réseau', app: app || null });
    }
    return user;
  }

  // Dossier de l'application et chemin réel demandé (404 si l'application n'est pas accessible à ce compte)
  async locate(user, appId, rel, opts = {}) {
    const app = this.apps.find(appId);
    if (!app || !this.apps.canAccess(user, app)) throw new HttpError(404, 'Application introuvable');
    if (!this.apps.can(user, app, 'files') || !accountPerms(user).remoteFiles) throw new HttpError(403, 'Votre compte n’a pas accès aux fichiers de cette application à distance');
    if (!this.apps.storageReady(app)) throw new HttpError(503, `Le disque de « ${app.name} » n’est pas branché : l’application est en pause jusqu’à son retour`);
    const { root, target } = await resolveInside(this.apps.dir(app), rel, opts);
    return { app, root, target, rel };
  }

  async handle(req, res, pathname) {
    // aucune page ni script de ce domaine ne doit s'exécuter depuis un fichier d'application
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (!this.settings.enabled) throw new HttpError(404, 'Lecteur réseau désactivé');
      if (req.method === 'OPTIONS') {
        res.writeHead(200, { DAV: '1, 2', 'MS-Author-Via': 'DAV', Allow: METHODS, 'Content-Length': 0 });
        return res.end();
      }
      if (pathname === '/') {
        // Windows interroge la racine du site avant le dossier demandé
        if (req.method !== 'PROPFIND') throw new HttpError(405, 'Méthode non autorisée');
        await readBody(req, XML_LIMIT);
        return this.sendXml(res, 207, multistatus(responseXml('/', fakeDir(), '')));
      }
      const { appId, rel } = parseDavPath(pathname);
      const user = await this.user(req, clientIp(req), appId);
      const method = req.method;
      if (method === 'PROPFIND') return await this.propfind(req, res, user, appId, rel);
      if (!appId) {
        // /dav/ : liste des applications, en lecture seule
        if (method === 'GET' || method === 'HEAD') return this.sendText(res, 200, 'Lecteur réseau AstraPanel : ajoutez l’identifiant d’une application à l’adresse.', method === 'HEAD');
        throw new HttpError(method === 'UNLOCK' || method === 'LOCK' || method === 'PROPPATCH' ? 403 : 405, 'Dossier en lecture seule');
      }
      switch (method) {
        case 'GET':
        case 'HEAD':
          return await this.get(req, res, user, appId, rel);
        case 'PUT':
          return await this.put(req, res, user, appId, rel);
        case 'DELETE':
          return await this.remove(res, user, appId, rel);
        case 'MKCOL':
          return await this.mkcol(req, res, user, appId, rel);
        case 'COPY':
        case 'MOVE':
          return await this.copyMove(req, res, user, appId, rel);
        case 'PROPPATCH':
          return await this.proppatch(req, res, user, appId, rel);
        case 'LOCK':
          return await this.lock(req, res, user, appId, rel);
        case 'UNLOCK':
          await this.locate(user, appId, rel);
          res.writeHead(204);
          return res.end();
        default:
          throw new HttpError(405, 'Méthode non autorisée');
      }
    } catch (err) {
      this.fail(res, err);
    }
  }

  fail(res, err) {
    // téléchargement ou envoi interrompu par le client : rien à répondre ni à signaler
    if (res.headersSent || ['ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ECONNABORTED'].includes(err?.code)) return res.destroy();
    let status = err instanceof HttpError ? err.status : 500;
    let message = err?.message || 'Erreur interne';
    if (!(err instanceof HttpError)) {
      const map = { ENOENT: [404, 'Introuvable'], ENOTDIR: [409, 'Dossier parent introuvable'], EACCES: [403, 'Permission refusée'], EPERM: [403, 'Permission refusée'], EEXIST: [405, 'Existe déjà'], ENOTEMPTY: [409, 'Dossier non vide'], EISDIR: [405, 'C’est un dossier'], ENOSPC: [507, 'Disque plein'], ENAMETOOLONG: [400, 'Nom trop long'] };
      if (map[err?.code]) [status, message] = map[err.code];
      else console.error('WebDAV :', err);
    } else if (status === 400 && /en dehors/i.test(message)) status = 403;
    const headers = {};
    if (status === 401) headers['WWW-Authenticate'] = 'Basic realm="AstraPanel", charset="UTF-8"';
    if (status === 405) headers.Allow = METHODS;
    this.sendText(res, status, message, false, headers);
  }

  sendText(res, status, text, head = false, headers = {}) {
    const body = Buffer.from(`${text}\n`);
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, ...headers });
    res.end(head ? undefined : body);
  }

  sendXml(res, status, xml, headers = {}) {
    const body = Buffer.from(xml);
    res.writeHead(status, { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Length': body.length, ...headers });
    res.end(body);
  }

  // ---- Lecture ---------------------------------------------------------------------------------------
  async propfind(req, res, user, appId, rel) {
    await readBody(req, XML_LIMIT); // propriétés demandées : toujours les mêmes renvoyées
    const depth = req.headers.depth === '0' ? 0 : 1;
    const out = [];
    if (!appId) {
      out.push(responseXml(`${DAV_PREFIX}/`, fakeDir(), 'AstraPanel'));
      if (depth) {
        for (const app of this.apps.apps.filter((a) => this.apps.can(user, a, 'files') && accountPerms(user).remoteFiles)) {
          const st = this.apps.storageReady(app) ? await stat(this.apps.dir(app)).catch(() => null) : null;
          out.push(responseXml(href(app.id, '', true), st || fakeDir(app.createdAt), app.id));
        }
      }
      return this.sendXml(res, 207, multistatus(out.join('')));
    }
    const { app, root, target } = await this.locate(user, appId, rel, { mustExist: true });
    const st = await stat(target);
    const disk = st.isDirectory() ? await statfs(root).catch(() => null) : null;
    const quota = disk ? { available: disk.bavail * disk.bsize, used: (disk.blocks - disk.bfree) * disk.bsize } : null;
    out.push(responseXml(href(appId, rel, st.isDirectory()), st, rel ? path.posix.basename(rel) : app.name, quota));
    if (depth && st.isDirectory()) {
      for (const name of await readdir(target)) {
        if (name.startsWith(PART_PREFIX)) continue;
        const full = path.join(target, name);
        const l = await lstat(full).catch(() => null);
        if (!l) continue;
        // lien symbolique : ce vers quoi il pointe (accès refusé ensuite s'il sort du dossier)
        const s = l.isSymbolicLink() ? (await stat(full).catch(() => l)) : l;
        if (!s.isDirectory() && !s.isFile()) continue;
        out.push(responseXml(href(appId, rel ? `${rel}/${name}` : name, s.isDirectory()), s, name));
      }
    }
    return this.sendXml(res, 207, multistatus(out.join('')));
  }

  async get(req, res, user, appId, rel) {
    const { target } = await this.locate(user, appId, rel, { mustExist: true });
    const st = await stat(target);
    const head = req.method === 'HEAD';
    if (st.isDirectory()) return this.sendText(res, 200, 'Dossier : connectez-le comme lecteur réseau.', head);
    if (!st.isFile()) throw new HttpError(403, 'Type de fichier non pris en charge');
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    if (range && (range[1] || range[2])) {
      if (range[1] === '') start = Math.max(0, st.size - Number(range[2]));
      else {
        start = Number(range[1]);
        if (range[2]) end = Math.min(Number(range[2]), st.size - 1);
      }
      if (start > end || start >= st.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      status = 206;
    }
    const headers = {
      // jamais affiché par le navigateur : un fichier d'application ne s'exécute pas sur le domaine du panel
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(target))}`,
      'Content-Length': st.size ? end - start + 1 : 0,
      'Last-Modified': st.mtime.toUTCString(),
      ETag: etag(st),
      'Accept-Ranges': 'bytes',
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(status, headers);
    if (head || !st.size) return res.end();
    await pipeline(createReadStream(target, { start, end }), res);
  }

  // ---- Écriture --------------------------------------------------------------------------------------
  async put(req, res, user, appId, rel) {
    if (!rel) throw new HttpError(405, 'C’est le dossier de l’application');
    const { app, target } = await this.locate(user, appId, rel);
    const parent = path.dirname(target);
    if (!(await stat(parent).catch(() => null))?.isDirectory()) throw new HttpError(409, 'Dossier parent introuvable');
    const before = await lstat(target).catch(() => null);
    if (before?.isDirectory()) throw new HttpError(405, 'C’est un dossier');
    // écrit à côté puis renommé : jamais de fichier à moitié écrit, et jamais à travers un lien symbolique
    const tmp = path.join(parent, `${PART_PREFIX}${crypto.randomBytes(6).toString('hex')}.part`);
    // NAS : taille maximale (taille annoncée, puis octets reçus) ; le fichier remplacé libère sa place
    const left = (await this.apps.quotaLeft(app)) + (before?.isFile() ? before.size : 0);
    const announced = Number(req.headers['content-length']);
    if (Number.isFinite(announced) && announced > left) throw this.apps.quotaError(app);
    let received = 0;
    const guard = new Transform({
      transform: (chunk, _enc, cb) => {
        received += chunk.length;
        cb(received > left ? this.apps.quotaError(app) : null, chunk);
      },
    });
    try {
      await pipeline(req, guard, createWriteStream(tmp, { flags: 'wx', mode: 0o644 }));
      if (before?.isFile()) await chmod(tmp, before.mode & 0o777).catch(() => {});
      await rename(tmp, target);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
    this.apps.noteUsage(app, received - (before?.isFile() ? before.size : 0));
    res.writeHead(before ? 204 : 201, before ? {} : { 'Content-Length': 0 });
    res.end();
  }

  async remove(res, user, appId, rel) {
    if (!rel) throw new HttpError(403, 'Le dossier de l’application ne peut pas être supprimé');
    const { target } = await this.locate(user, appId, rel, { mustExist: true, noFollowLast: true });
    await rm(target, { recursive: true }); // un lien symbolique est supprimé, pas ce vers quoi il pointe
    res.writeHead(204);
    res.end();
  }

  async mkcol(req, res, user, appId, rel) {
    if ((await readBody(req, XML_LIMIT)).length) throw new HttpError(415, 'Corps de requête non pris en charge');
    if (!rel) throw new HttpError(405, 'Existe déjà');
    const { target } = await this.locate(user, appId, rel);
    if (await exists(target)) throw new HttpError(405, 'Existe déjà');
    if (!(await stat(path.dirname(target)).catch(() => null))?.isDirectory()) throw new HttpError(409, 'Dossier parent introuvable');
    await mkdir(target, { mode: 0o755 });
    res.writeHead(201, { 'Content-Length': 0 });
    res.end();
  }

  async copyMove(req, res, user, appId, rel) {
    if (!rel) throw new HttpError(403, 'Le dossier de l’application ne peut pas être copié ou déplacé');
    let destPath;
    try {
      destPath = new URL(String(req.headers.destination || ''), 'http://localhost').pathname;
    } catch {
      throw new HttpError(400, 'Destination invalide');
    }
    if (!req.headers.destination || !destPath.startsWith(`${DAV_PREFIX}/`)) throw new HttpError(400, 'Destination invalide');
    const dest = parseDavPath(destPath);
    if (!dest.appId || !dest.rel) throw new HttpError(403, 'Destination non autorisée');
    const src = await this.locate(user, appId, rel, { mustExist: true, noFollowLast: true });
    const dst = await this.locate(user, dest.appId, dest.rel, { noFollowLast: true });
    if (dst.target === src.target) throw new HttpError(403, 'Source et destination identiques');
    if (dst.target.startsWith(src.target + path.sep)) throw new HttpError(409, 'Destination à l’intérieur de la source');
    // destination qui contient la source : la remplacer supprimerait aussi la source
    if (src.target.startsWith(dst.target + path.sep)) throw new HttpError(403, 'La destination contient la source');
    if (!(await stat(path.dirname(dst.target)).catch(() => null))?.isDirectory()) throw new HttpError(409, 'Dossier parent introuvable');
    const overwrite = String(req.headers.overwrite || 'T').toUpperCase() !== 'F';
    const existed = await exists(dst.target);
    if (existed && !overwrite) throw new HttpError(412, 'La destination existe déjà');
    // NAS : une copie (ou un déplacement depuis une autre application) doit tenir dans la place restante
    if (dst.app.quota && (req.method === 'COPY' || src.app.id !== dst.app.id)) {
      const size = (await statPath(src.root, path.relative(src.root, src.target)).catch(() => ({ size: 0 }))).size;
      await this.apps.assertQuota(dst.app, size);
    }
    if (existed) await rm(dst.target, { recursive: true });
    // liens symboliques copiés tels quels, jamais suivis (rien d'extérieur n'entre dans le dossier)
    const copy = () => cp(src.target, dst.target, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    if (req.method === 'MOVE') {
      try {
        await rename(src.target, dst.target);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await copy(); // autre disque
        await rm(src.target, { recursive: true });
      }
    } else if (req.headers.depth === '0' && (await lstat(src.target)).isDirectory()) await mkdir(dst.target);
    else await copy();
    res.writeHead(existed ? 204 : 201, existed ? {} : { 'Content-Length': 0 });
    res.end();
  }

  // Propriétés envoyées par Windows (dates, attributs) : acceptées ; la date de modification est appliquée
  async proppatch(req, res, user, appId, rel) {
    const body = (await readBody(req, XML_LIMIT)).toString('utf8');
    const { target } = await this.locate(user, appId, rel, { mustExist: true });
    const prefixes = new Map();
    let defaultNs = 'DAV:';
    for (const m of body.matchAll(/xmlns(?::([\w.-]+))?\s*=\s*"([^"]*)"/g)) {
      if (m[1]) prefixes.set(m[1], m[2]);
      else defaultNs = m[2];
    }
    const names = [];
    for (const block of body.matchAll(/<(?:[\w.-]+:)?prop\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?prop\s*>/g)) {
      let depth = 0;
      for (const t of block[1].matchAll(/<(\/)?([\w.-]+(?::[\w.-]+)?)\b[^>]*?(\/)?>/g)) {
        if (t[1]) depth--;
        else {
          if (depth === 0) names.push(t[2]);
          if (!t[3]) depth++;
        }
      }
    }
    const props = [];
    for (const name of names) {
      const [prefix, local] = name.includes(':') ? name.split(':') : [null, name];
      if (local === 'Win32LastModifiedTime') {
        const value = new RegExp(`<${escRe(name)}\\b[^>]*>([^<]*)</${escRe(name)}>`).exec(body)?.[1];
        const when = Date.parse(value || '');
        if (Number.isFinite(when)) await utimes(target, new Date(), new Date(when)).catch(() => {});
      }
      if (prefix && prefixes.has(prefix)) props.push(`<${name} xmlns:${prefix}="${esc(prefixes.get(prefix))}"/>`);
      else if (!prefix) props.push(`<${name} xmlns="${esc(defaultNs)}"/>`);
    }
    const xml = `<D:response><D:href>${esc(href(appId, rel))}</D:href><D:propstat><D:prop>${props.join('')}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    return this.sendXml(res, 207, multistatus(xml));
  }

  // Verrou demandé avant d'écrire : accordé (sans être imposé), et fichier vide créé s'il n'existe pas encore
  async lock(req, res, user, appId, rel) {
    const body = (await readBody(req, XML_LIMIT)).toString('utf8');
    const { target } = await this.locate(user, appId, rel, { noFollowLast: true });
    let created = false;
    if (rel && !(await exists(target))) {
      if (!(await stat(path.dirname(target)).catch(() => null))?.isDirectory()) throw new HttpError(409, 'Dossier parent introuvable');
      await (await open(target, 'wx', 0o644)).close();
      created = true;
    }
    const given = /<(opaquelocktoken:[^>\s]+)>/.exec(String(req.headers.if || ''))?.[1];
    const token = !body.trim() && given ? given : `opaquelocktoken:${crypto.randomUUID()}`;
    const scope = /<(?:[\w.-]+:)?shared\b/.test(body) ? 'shared' : 'exclusive';
    const ownerInner = /<(?:[\w.-]+:)?owner\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?owner\s*>/.exec(body)?.[1]?.trim() || '';
    const ownerHref = /<(?:[\w.-]+:)?href\b[^>]*>([^<]*)<\/(?:[\w.-]+:)?href\s*>/.exec(ownerInner)?.[1];
    const owner = ownerHref !== undefined ? `<D:owner><D:href>${ownerHref}</D:href></D:owner>` : ownerInner && !ownerInner.includes('<') ? `<D:owner>${ownerInner}</D:owner>` : '';
    const xml =
      '<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
      `<D:locktype><D:write/></D:locktype><D:lockscope><D:${scope}/></D:lockscope><D:depth>${req.headers.depth === '0' ? '0' : 'infinity'}</D:depth>${owner}` +
      `<D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${esc(token)}</D:href></D:locktoken><D:lockroot><D:href>${esc(href(appId, rel))}</D:href></D:lockroot>` +
      '</D:activelock></D:lockdiscovery></D:prop>';
    return this.sendXml(res, created ? 201 : 200, xml, { 'Lock-Token': `<${token}>` });
  }
}
