import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, stat, statfs } from 'node:fs/promises';
import { HttpError } from '../http/util.js';
import { assertDomainsFree, domainOwner, guessZone, normalizeDomains, webHostFor } from '../domains.js';
import { LogBuffer, stripAnsi } from './logs.js';
import { REFUSED_ALREADY_RUNNING, REFUSED_FROM_APP } from '../instance.js';
import { FLAVORS, MC_DEFAULTS, MC_PORT, cleanMinecraft, machineCores, download, ensureJava, forgeLaunch, javaBin, launchCommand, resolveServer, serverReady, setServerPort, writeEula } from './minecraft.js';
import { FIVEM_DEFAULTS, FIVEM_PORT, FX_DIR, TXADMIN_PORT, cleanFivem, fivemLaunch, fivemSupported, installFivem, writeServerCfg } from './fivem.js';
import {
  DATA_DIR as DB_DATA_DIR,
  DB_ACCESS,
  DB_ADMIN_USER,
  DB_DEFAULTS,
  DB_LABELS,
  DB_PORTS,
  cleanDatabase,
  daemonBin,
  ensureMongoUsers,
  ensureServer,
  formatMariadbLog,
  formatMongoLog,
  formatMysqlLog,
  hasIpv6Loopback,
  initMysql,
  isDatabase,
  isSqlDb,
  mongoDatabases,
  mongoLaunch,
  mysqlCreateDatabase,
  mysqlDatabases,
  mysqlLaunch,
  mysqlReady,
  mysqlSocket,
  newPassword,
  privateDir,
  pruneRuntimes,
  resolveRelease,
  runtimeName,
  sqlInitText,
  writeInitSql,
  writeMyCnf,
} from './database.js';
import { APP_PERMS, accountPerms, fullAppPerms } from '../perms.js';
import { baseEnv, killGroup, pipeOutput, runCommand, runShell } from './process.js';
import { PY_INSTALL, PY_MISSING, PY_START, VENV_DIR, cleanLang, ensureVenv, hasVenv, isPython, pythonEnv, startScript, which } from './python.js';
import { listMounts } from '../storage.js';
import { ASTRA_DIR, dataMountRoots } from '../disks.js';

// Disques de données : un fichier repère, créé par le panel quand le disque est vraiment monté, prouve que le dossier
// des applications est bien sur le disque (et non sur le point de montage vide, sur la carte SD, disque débranché)
const DISK_MARKER = '.disque-astrapanel';
const STORAGE_CHECK_EVERY = 5000;
export const storageRoot = (base) => (base.endsWith(`/${ASTRA_DIR}/apps`) ? base.slice(0, -`/${ASTRA_DIR}/apps`.length) : path.dirname(base));
function isMountpoint(dir) {
  try {
    const a = statSync(dir);
    const b = statSync(path.dirname(dir));
    return a.dev !== b.dev || a.ino === b.ino;
  } catch {
    return false;
  }
}
import { CLK_TCK, sampleProcessGroups } from './stats.js';
import { addrInUsePort, listProcesses, portOwner } from '../ports.js';

export const TYPES = ['bot', 'node', 'static', 'minecraft', 'fivem', 'nas', 'mongodb', 'mysql', 'mariadb'];
// serveurs de jeux : port ouvert dans la box (pas de tunnel), domaine « DNS uniquement », 15 ports attitrés
export const GAME_TYPES = ['minecraft', 'fivem'];
export const isGame = (type) => GAME_TYPES.includes(type);
// application sans processus : un NAS n'est qu'un dossier (fichiers, SFTP, lecteur réseau)
export const hasProcess = (type) => type !== 'nas';
export const EXTRA_PORTS = 15;
const GB = 1024 ** 3;
const fmtGb = (bytes) => `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1).replace('.', ',')} Go`;
const EXTRA_PROTOS = ['tcp', 'udp', 'both'];
const SOURCES = ['empty', 'template', 'git', 'archive'];
const TASKS = { deploy: 'Déploiement', install: 'Installation des dépendances', build: 'Build' };
const STOP_TIMEOUT = 10000;
// base de données : SIGTERM (arrêt propre, données écrites sur le disque), SIGKILL seulement si elle traîne
const DB_STOP_TIMEOUT = 60000;
// Minecraft : commande « stop » (sauvegarde des mondes), puis signal d'arrêt si le serveur n'a pas fini à temps
const MC_STOP_TIMEOUT = 60000;
const MAX_RESTARTS = 10;
// Commande qui passe par npm / pnpm / yarn (« npm start », « NODE_OPTIONS=… npm run start »…), sans --prefix
const PACKAGE_MANAGER_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm|pnpm|yarn)(?:\s|$)/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const GIT_URL_RE = /^(https?:\/\/|ssh:\/\/|git@)\S+$/;

const TEMPLATES = {
  bot: { dir: 'discord-bot', startCommand: 'node index.js' },
  node: { dir: 'node-site', startCommand: 'node server.js' },
  static: { dir: 'static-site', startCommand: '' },
};

const needsPort = (type) => type === 'node' || type === 'static' || isGame(type) || isDatabase(type);
// domaines : les sites passent par le tunnel Cloudflare ; un serveur Minecraft a un domaine « DNS uniquement » vers
// l'adresse IP publique de la box (voir tunnel.js) ; un bot n'en a pas
const needsDomain = (type) => type === 'node' || type === 'static' || isGame(type);

function str(value, max, field) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new HttpError(400, `Champ invalide : ${field}`);
  const v = value.trim();
  if (v.length > max) throw new HttpError(400, `Champ trop long : ${field}`);
  return v;
}

function cleanEnv(env) {
  if (env == null) return {};
  if (typeof env !== 'object' || Array.isArray(env)) throw new HttpError(400, 'Variables d’environnement invalides');
  const entries = Object.entries(env);
  if (entries.length > 200) throw new HttpError(400, '200 variables maximum');
  const out = {};
  for (const [key, value] of entries) {
    if (!ENV_KEY_RE.test(key)) throw new HttpError(400, `Nom de variable invalide : ${key}`);
    if (typeof value !== 'string' || value.length > 20000) throw new HttpError(400, `Valeur invalide pour ${key}`);
    out[key] = value;
  }
  return out;
}

// Explication des erreurs de récupération Git les plus courantes (sortie de git → conseil en français)
export function gitHint(output, app) {
  const text = String(output || '');
  const https = /^https?:\/\//i.test(app?.git?.url || '');
  if (/could not read (Username|Password)|Authentication failed|terminal prompts disabled|Invalid username or password|Repository not found/i.test(text)) {
    return https
      ? 'dépôt privé (ou URL incorrecte) : ajoutez un jeton GitHub dans l’URL, https://<jeton>@github.com/moi/projet.git, ou utilisez une clé de déploiement SSH'
      : 'dépôt introuvable ou accès refusé : vérifiez l’URL et les droits de la clé de déploiement';
  }
  if (/Permission denied \(publickey\)|Host key verification failed|Could not read from remote repository/i.test(text)) {
    return 'accès SSH refusé : ajoutez la clé publique du panel dans GitHub (dépôt → Settings → Deploy keys)';
  }
  if (/couldn't find remote ref|Remote branch .* not found|invalid refspec/i.test(text)) {
    return `la branche « ${app?.git?.branch || 'par défaut'} » n’existe pas sur le dépôt : corrigez-la dans l’onglet Déploiement`;
  }
  if (/Could not resolve host|unable to access|Connection timed out|Network is unreachable/i.test(text)) {
    return 'dépôt injoignable : vérifiez la connexion Internet de la machine et l’URL du dépôt';
  }
  return null;
}

function cleanGit(git) {
  if (!git || !git.url) return null;
  const url = str(git.url, 1000, 'URL Git');
  const branch = str(git.branch, 200, 'branche');
  if (!GIT_URL_RE.test(url)) throw new HttpError(400, 'URL Git invalide (https://… ou git@…)');
  if (branch && (!BRANCH_RE.test(branch) || branch.startsWith('-') || branch.includes('..'))) {
    throw new HttpError(400, 'Nom de branche invalide');
  }
  return { url, branch };
}

function cleanRelDir(value) {
  const v = str(value, 300, 'dossier') || '.';
  const norm = path.posix.normalize(v.replace(/\\/g, '/')).replace(/^\/+/, '') || '.';
  if (norm === '..' || norm.startsWith('../')) throw new HttpError(400, 'Le dossier doit être dans celui de l’application');
  return norm;
}

function cleanPort(value) {
  if (value === null || value === '' || value === undefined) return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'Port invalide (1024 à 65535)');
  return port;
}

// Masque un éventuel jeton dans une URL du type https://jeton@github.com/...
export function maskUrl(url) {
  return String(url).replace(/^(https?:\/\/)[^@/]+@/, '$1***@');
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '0.0.0.0', () => server.close(() => resolve(true)));
  });
}

export class AppManager {
  constructor({ store, config, publish }) {
    this.store = store;
    // appelé quand les domaines ou les ports changent (tunnel Cloudflare)
    this.publish = publish || (async () => ({}));
    this.onPortsChange = () => {}; // gestion des ports de la box (serveurs de jeux)
    // disque d'une application absent : demande de remontage (voir routes/disks.js) ; points de montage de données
    this.onStorageMissing = () => {};
    this.dataMounts = async () => (await listMounts().catch(() => [])).map((m) => m.mount).filter((m) => dataMountRoots().some((r) => m.startsWith(r)));
    // ports joignables depuis Internet ([début, fin], IPv4 partagée) ou null : tous (voir nat/index.js)
    this.publicPortRange = () => null;
    // zone Cloudflare d'un nom d'hôte (sous-domaines web des ports) : renseignée par le tunnel
    this.zoneName = (hostname) => guessZone(hostname);
    this.usage = new Map(); // NAS : place utilisée { at, bytes } (mesurée avec du, ajustée à chaque écriture)
    this.config = config;
    this.runtime = new Map();
    this.logs = new Map();
    this.shuttingDown = false;
    this.statsTimer = setInterval(() => this.sampleStats().catch(() => {}), 3000);
    this.statsTimer.unref();
  }

  get apps() {
    return this.store.data.apps;
  }

  find(id) {
    return this.apps.find((a) => a.id === id);
  }

  get(id) {
    const app = this.find(id);
    if (!app) throw new HttpError(404, 'Application introuvable');
    return app;
  }

  // Dossier d'une application : dans son emplacement (app.base, un disque de données), sinon dans data/apps
  dir(app) {
    return path.join(app.base || this.config.appsDir, app.id);
  }

  // ---- Disque des applications : pause tant qu'il est absent ----------------------------------------------
  // Le dossier de l'application est-il disponible ? (toujours, dans data/apps ; sur un disque de données : seulement
  // s'il est monté, prouvé par son fichier repère)
  storageReady(app) {
    if (!app.base) return true;
    const root = storageRoot(app.base);
    const marker = path.join(root, ASTRA_DIR, DISK_MARKER);
    try {
      statSync(marker);
      return true;
    } catch {
      // pas de repère (disque débranché, ou monté avant que le panel ne le pose)
    }
    if (!isMountpoint(root)) return false;
    try {
      statSync(path.join(root, ASTRA_DIR));
    } catch {
      return false;
    }
    try {
      writeFileSync(marker, 'Disque de données AstraPanel : ne pas supprimer ce fichier.\n', { flag: 'wx' });
    } catch {
      // lecture seule : tant pis, le disque est monté
    }
    return true;
  }

  // Dossier de l'application retrouvé sur un autre disque monté (remonté ailleurs) : <montage>/astrapanel/apps/<id>
  async findAppFolder(app) {
    for (const mount of await this.dataMounts()) {
      const base = path.join(mount, ASTRA_DIR, 'apps');
      if (base === app.base || !existsSync(path.join(base, app.id))) continue;
      if (existsSync(path.join(mount, ASTRA_DIR, DISK_MARKER)) || isMountpoint(mount)) return base;
    }
    return null;
  }

  // Disque absent : application arrêtée et en pause (elle garde son état « démarrée » pour reprendre au retour)
  async pause(app) {
    const rt = this.rt(app.id);
    const root = storageRoot(app.base);
    if (!rt.paused) {
      rt.paused = { reason: 'disk', root };
      this.logsFor(app.id).system(`⏸ Disque absent (${root}) : application en pause. Elle reprendra toute seule dès que le disque sera rebranché et monté.`);
    }
    clearTimeout(rt.restartTimer);
    rt.restartTimer = null;
    if (rt.child) await this.terminate(app);
    rt.status = 'stopped';
    this.onStorageMissing(root);
  }

  // Vérifie le disque de chaque application (toutes les 5 secondes) : pause, dossier retrouvé, reprise
  async checkStorage() {
    if (this.checkingStorage) return;
    this.checkingStorage = true;
    try {
      for (const app of [...this.apps]) {
        if (!app.base || !this.find(app.id)) continue;
        const rt = this.rt(app.id);
        let ready = this.storageReady(app);
        if (!ready) {
          const found = await this.findAppFolder(app);
          if (found) {
            this.logsFor(app.id).system(`Dossier de l’application retrouvé dans ${found} (disque remonté ailleurs)`);
            app.base = found;
            this.store.save();
            ready = this.storageReady(app);
          }
        }
        if (!ready) await this.pause(app);
        else if (rt.paused) {
          rt.paused = null;
          this.logsFor(app.id).system('▶ Disque de retour : fin de la pause');
          if (app.desired === 'running' && !rt.child && !this.shuttingDown) this.launch(app).catch(() => {});
        }
      }
    } finally {
      this.checkingStorage = false;
    }
  }

  startStorageWatch() {
    clearInterval(this.storageTimer);
    this.storageTimer = setInterval(() => this.checkStorage().catch(() => {}), STORAGE_CHECK_EVERY);
    this.storageTimer.unref?.();
  }

  // Avant d'agir sur les fichiers d'une application (tâches, import, fichiers, SFTP) : son disque doit être là
  assertStorage(app) {
    if (this.storageReady(app)) return;
    throw new HttpError(409, `Le disque de « ${app.name} » n’est pas branché (${storageRoot(app.base)}) : l’application est en pause jusqu’à son retour`);
  }

  // Dossier d'une application, après vérification de son disque
  readyDir(app) {
    this.assertStorage(app);
    return this.dir(app);
  }

  // Emplacement choisi pour les nouvelles applications d'un type (Paramètres → Général), ou null : data/apps
  baseFor(type) {
    const group = type === 'bot' ? 'bots' : isGame(type) || isDatabase(type) ? 'servers' : type === 'nas' ? 'nas' : 'sites';
    return this.store.data.settings.appDirs?.[group] || null;
  }

  // Déplace le dossier d'une application vers un autre emplacement (null : data/apps). L'application est arrêtée
  // pendant la copie puis relancée si elle tournait ; suivi dans sa console. Retourne tout de suite.
  async move(id, base) {
    const app = this.get(id);
    const rt = this.rt(id);
    this.assertIdle(rt);
    this.assertStorage(app);
    const target = base || null;
    const from = this.dir(app);
    const to = path.join(target || this.config.appsDir, app.id);
    if (from === to) return this.serialize(app);
    try {
      await mkdir(path.dirname(to), { recursive: true });
    } catch (err) {
      throw new HttpError(500, `Emplacement inaccessible (${path.dirname(to)}) : ${err.code || err.message}`);
    }
    if (existsSync(to)) throw new HttpError(409, `Un dossier ${app.id} existe déjà dans ${path.dirname(to)}`);
    const wasRunning = Boolean(rt.child) || app.desired === 'running';
    const log = this.logsFor(id);
    rt.busy = 'move';
    (async () => {
      try {
        if (rt.child) {
          log.system('Arrêt pour le déplacement du dossier…');
          await this.terminate(app);
        }
        log.system(`Copie du dossier vers ${to}…`);
        await cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
        app.base = target || undefined;
        this.store.save();
        await rm(from, { recursive: true, force: true });
        log.system(`✔ Dossier déplacé : ${to}`);
      } catch (err) {
        log.system(`✖ Déplacement impossible : ${err.message}`);
        if (this.dir(app) !== to) await rm(to, { recursive: true, force: true }).catch(() => {});
      } finally {
        rt.busy = null;
        if (wasRunning && this.find(id) && app.desired === 'running') this.launch(app, { userAction: true }).catch(() => {});
      }
    })();
    return this.serialize(app);
  }

  rt(id) {
    let rt = this.runtime.get(id);
    if (!rt) {
      rt = {
        status: 'stopped',
        child: null,
        pid: null,
        startedAt: null,
        stopping: false,
        exitWaiters: [],
        restartTimer: null,
        crashCount: 0,
        lastExit: null,
        cpu: null,
        memory: null,
        prevTicks: null,
        busy: null,
        taskChild: null,
      };
      this.runtime.set(id, rt);
    }
    return rt;
  }

  logsFor(id) {
    let log = this.logs.get(id);
    if (!log) {
      log = new LogBuffer(path.join(this.config.logsDir, `${id}.log`), {
        maxLines: this.config.limits.logLines,
        maxFileBytes: this.config.limits.logFileBytes,
      });
      this.logs.set(id, log);
    }
    return log;
  }

  serialize(app, user = null) {
    const rt = this.rt(app.id);
    const { memberPerms, dbSecret, ...rest } = app;
    if (rest.db) rest.db = { series: rest.db.series, access: rest.db.access, cacheMb: rest.db.cacheMb };
    return {
      ...rest,
      dir: this.dir(app),
      // créateur : l'interface range les applications dans un dossier par compte
      owner: this.ownerView(app),
      // droits du compte qui demande (l'interface masque ce qu'il ne peut pas faire)
      ...(user ? { access: { perms: this.permsFor(user, app), manage: this.canManageMembers(user, app) } } : {}),
      runtime: {
        status: rt.status,
        pid: rt.pid,
        startedAt: rt.child ? rt.startedAt : null,
        restarts: rt.crashCount,
        lastExit: rt.lastExit,
        cpu: rt.cpu,
        memory: rt.memory,
        busy: rt.busy,
        paused: rt.paused || null,
        deployQueued: Boolean(rt.deployAfterTask),
        webhookRejectedAt: rt.webhookRejectedAt || null,
      },
    };
  }

  ownerView(app) {
    if (!app.ownerId) return null;
    const owner = this.store.data.users.find((u) => u.id === app.ownerId);
    return owner ? { id: owner.id, username: owner.username, avatar: owner.avatar?.v || null } : { id: app.ownerId, username: null, deleted: true };
  }

  // --- Accès ----------------------------------------------------------------
  // Un administrateur voit toutes les applis ; un utilisateur, celles qu'il a créées ou dont il est membre.
  canAccess(user, app) {
    return Boolean(user && app && (user.role === 'admin' || app.ownerId === user.id || app.members.includes(user.id)));
  }

  // Seuls les administrateurs gèrent la liste des utilisateurs d'une appli (le créateur ne peut pas y ajouter d'autres
  // comptes).
  canManageMembers(user, app) {
    return Boolean(user && app && user.role === 'admin');
  }

  // Droits d'un compte sur une application : tout pour un administrateur et le créateur ; pour un membre, ceux qu'un
  // administrateur lui a laissés (tous par défaut). Un NAS n'a ni console, ni démarrage, ni variables, ni déploiement.
  permsFor(user, app) {
    if (!this.canAccess(user, app)) return null;
    const full = user.role === 'admin' || app.ownerId === user.id;
    const perms = full ? fullAppPerms() : { ...fullAppPerms(), ...(app.memberPerms?.[user.id] || {}) };
    if (!hasProcess(app.type)) for (const key of ['console', 'control', 'env', 'deploy']) perms[key] = false;
    return perms;
  }

  can(user, app, perm) {
    return Boolean(this.permsFor(user, app)?.[perm]);
  }

  assertPerm(user, app, perm) {
    if (this.can(user, app, perm)) return;
    if (!hasProcess(app.type) && ['console', 'control', 'env', 'deploy'].includes(perm)) throw new HttpError(400, 'Un NAS n’a ni console, ni démarrage, ni variables, ni déploiement');
    throw new HttpError(403, `Vous n’avez pas le droit « ${APP_PERMS[perm]} » sur cette application : demandez-le à un administrateur`);
  }

  // Droits d'un membre, réglés par un administrateur (onglet Utilisateurs de l'application)
  setMemberPerms(user, id, userId, input) {
    const app = this.getFor(user, id);
    if (!this.canManageMembers(user, app)) throw new HttpError(403, 'Seuls les administrateurs gèrent les utilisateurs d’une application');
    if (!app.members.includes(userId)) throw new HttpError(404, 'Ce compte n’est pas membre de l’application');
    const current = { ...fullAppPerms(), ...(app.memberPerms?.[userId] || {}) };
    for (const key of Object.keys(APP_PERMS)) if (key in (input || {})) current[key] = input[key] === true;
    app.memberPerms = { ...(app.memberPerms || {}), [userId]: current };
    this.store.save();
    return this.members(user, id);
  }

  // Création permise ? Type autorisé pour ce compte, nombre d'applications et de serveurs, mémoire d'un serveur.
  // NAS : administrateurs seulement.
  assertCanCreate(user, type, input = {}) {
    if (!user || user.role === 'admin') return;
    if (type === 'nas') throw new HttpError(403, 'Seuls les administrateurs créent un NAS');
    const p = accountPerms(user);
    if (!p.createTypes.includes(type)) throw new HttpError(403, 'Votre compte n’a pas le droit de créer ce type d’application : demandez-le à un administrateur');
    const mine = this.apps.filter((a) => a.ownerId === user.id);
    if (p.maxApps && mine.length >= p.maxApps) throw new HttpError(403, `Limite atteinte : votre compte peut créer ${p.maxApps} application${p.maxApps > 1 ? 's' : ''} au maximum`);
    if (isGame(type) && p.maxServers && mine.filter((a) => isGame(a.type)).length >= p.maxServers) {
      throw new HttpError(403, `Limite atteinte : votre compte peut créer ${p.maxServers} serveur${p.maxServers > 1 ? 's' : ''} de jeu au maximum`);
    }
    this.assertRam(user, type === 'minecraft' ? input.mc?.ramMax : null);
    this.assertCores(user, type === 'minecraft' ? input.mc?.cores : undefined);
  }

  // Cœurs maximum d'un serveur Minecraft pour ce compte (0 : sans limite). « Tous » (0) n'est permis que si la limite
  // couvre tous les cœurs de la machine.
  coresLimit(user) {
    if (!user || user.role === 'admin') return 0;
    const max = accountPerms(user).maxServerCores;
    return max && max < machineCores() ? max : 0;
  }

  assertCores(user, cores) {
    if (cores === undefined || cores === null) return;
    const max = this.coresLimit(user);
    const n = Number(cores);
    if (max && (n === 0 || n > max)) throw new HttpError(403, `Cœurs limités à ${max} par serveur pour votre compte`);
  }

  // Cœurs réellement donnés au serveur : ceux choisis, dans la limite du compte de son créateur (limite posée après coup
  // comprise)
  effectiveCores(app) {
    const owner = this.store.data.users.find((u) => u.id === app.ownerId);
    const max = this.coresLimit(owner);
    const cores = app.mc?.cores || 0;
    return max && (cores === 0 || cores > max) ? max : cores;
  }

  // Mémoire maximale d'un serveur Minecraft pour ce compte (0 : sans limite)
  assertRam(user, ramMax) {
    if (!user || user.role === 'admin' || ramMax === undefined || ramMax === null) return;
    const max = accountPerms(user).maxServerRam;
    if (max && Number(ramMax) > max) throw new HttpError(403, `Mémoire limitée à ${max} Mo par serveur pour votre compte`);
  }

  // Appli accessible par cet utilisateur ; sinon 404 (on ne révèle pas son existence).
  getFor(user, id) {
    const app = this.find(id);
    if (!app || !this.canAccess(user, app)) throw new HttpError(404, 'Application introuvable');
    return app;
  }

  list(user) {
    return this.apps.filter((app) => !user || this.canAccess(user, app)).map((app) => this.serialize(app, user));
  }

  // Liste affichée dans l'onglet Utilisateurs : le créateur (figé) puis les membres ; les administrateurs n'y
  // figurent pas (ils voient toutes les applis), sauf s'ils ont créé l'appli.
  members(user, id) {
    const app = this.getFor(user, id);
    const users = this.store.data.users;
    const byId = (uid) => users.find((u) => u.id === uid);
    const owner = byId(app.ownerId);
    const view = (u) => ({ id: u.id, username: u.username, role: u.role, avatar: u.avatar?.v || null });
    const members = app.members.map(byId).filter((u) => u && u.role !== 'admin' && u.id !== app.ownerId);
    const canManage = this.canManageMembers(user, app);
    return {
      owner: owner ? view(owner) : app.ownerId ? { id: app.ownerId, username: null, deleted: true } : null,
      members: members.map((u) => ({ ...view(u), perms: this.permsFor(u, app) })),
      permLabels: APP_PERMS,
      canManage,
      // comptes qu'on peut ajouter : utilisateurs (non administrateurs) absents de la liste
      candidates: canManage
        ? users.filter((u) => u.role !== 'admin' && u.id !== app.ownerId && !app.members.includes(u.id)).map(view)
        : [],
    };
  }

  addMember(user, id, userId) {
    const app = this.getFor(user, id);
    if (!this.canManageMembers(user, app)) throw new HttpError(403, 'Seuls les administrateurs gèrent les utilisateurs d’une application');
    const target = this.store.data.users.find((u) => u.id === userId);
    if (!target) throw new HttpError(404, 'Utilisateur introuvable');
    if (target.role === 'admin') throw new HttpError(400, 'Les administrateurs ont déjà accès à toutes les applications');
    if (target.id === app.ownerId) throw new HttpError(400, 'Le créateur fait déjà partie de la liste');
    if (!app.members.includes(target.id)) {
      app.members.push(target.id);
      this.store.save();
      this.logsFor(app.id).system(`Accès donné à « ${target.username} » par « ${user.username} »`);
    }
    return this.members(user, id);
  }

  removeMember(user, id, userId) {
    const app = this.getFor(user, id);
    if (!this.canManageMembers(user, app)) throw new HttpError(403, 'Seuls les administrateurs gèrent les utilisateurs d’une application');
    if (userId === app.ownerId) throw new HttpError(400, 'Le créateur de l’application ne peut pas être retiré de la liste');
    if (app.members.includes(userId)) {
      app.members = app.members.filter((m) => m !== userId);
      if (app.memberPerms) delete app.memberPerms[userId];
      this.store.save();
      const target = this.store.data.users.find((u) => u.id === userId);
      this.logsFor(app.id).system(`Accès retiré à « ${target?.username || userId} » par « ${user.username} »`);
    }
    return this.members(user, id);
  }

  // Compte supprimé : il disparaît des listes (ses applis gardent leur créateur, affiché « compte supprimé »).
  forgetUser(userId) {
    let changed = false;
    for (const app of this.apps) {
      if (app.members.includes(userId)) {
        app.members = app.members.filter((m) => m !== userId);
        if (app.memberPerms) delete app.memberPerms[userId];
        changed = true;
      }
    }
    if (changed) this.store.save();
  }

  makeId(name) {
    const slug =
      name
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24) || 'app';
    let id;
    do id = `${slug}-${crypto.randomBytes(2).toString('hex')}`;
    while (this.find(id));
    return id;
  }

  // Ports déjà pris : ceux des applications (et les 15 ports attitrés des serveurs), le panel, le SFTP
  usedPorts(exceptId = null) {
    const used = new Set([this.config.port, this.store.data.settings.sftp?.port, this.store.data.settings.webdav?.domain ? this.store.data.settings.webdav.port : null].filter(Boolean));
    for (const a of this.apps) {
      if (a.id === exceptId) continue;
      if (a.port) used.add(a.port);
      for (const x of a.extraPorts || []) used.add(x.port);
    }
    for (const r of this.store.data.settings.ports?.rules || []) used.add(r.port);
    return used;
  }

  async allocatePort(exceptId = null) {
    const { start, end } = this.store.data.settings.portRange;
    const used = this.usedPorts(exceptId);
    for (let port = start; port <= end; port++) {
      if (!used.has(port) && (await isPortFree(port))) return port;
    }
    throw new HttpError(409, `Aucun port libre entre ${start} et ${end}`);
  }

  // Serveur de jeu : le port habituel du jeu (Minecraft 25565, FiveM 30120) s'il est libre, sinon le suivant. Si la
  // box n'ouvre qu'une plage de ports (IPv4 partagée), un port de cette plage, joignable depuis Internet.
  async allocateMinecraftPort(exceptId = null, usual = MC_PORT) {
    const used = this.usedPorts(exceptId);
    // le port de txAdmin (40120) n'est jamais donné au jeu
    used.add(TXADMIN_PORT);
    const range = this.publicPortRange();
    const start = range && (usual < range[0] || usual > range[1]) ? Math.max(range[0], 1024) : usual;
    const end = range ? range[1] : 65535;
    for (let port = start; port <= Math.min(end, start + 199); port++) {
      if (!used.has(port) && (await isPortFree(port))) return port;
    }
    if (range) throw new HttpError(409, `Aucun port libre entre ${range[0]} et ${range[1]} : indiquez-en un`);
    return this.allocatePort(exceptId);
  }

  // Base de données : son port habituel (MongoDB 27017, MySQL et MariaDB 3306) s'il est libre, sinon le suivant. Jamais ouvert dans
  // la box : la base n'est joignable que depuis la machine (ou le réseau local).
  async allocateDbPort(exceptId, usual) {
    const used = this.usedPorts(exceptId);
    used.add(TXADMIN_PORT);
    for (let port = usual; port <= Math.min(65535, usual + 199); port++) {
      if (!used.has(port) && (await isPortFree(port))) return port;
    }
    return this.allocatePort(exceptId);
  }

  // 15 ports attitrés d'un serveur de jeu (plugins, voix, RCON, txAdmin…) : de préférence juste après son port,
  // tous libres et dans la plage de la box. Ils ne sont ouverts dans la box que s'ils sont cochés (Gestion de PORT).
  async allocateExtraPorts(app) {
    const used = this.usedPorts(app.id);
    used.add(app.port);
    const range = this.publicPortRange();
    const lo = range ? Math.max(range[0], 1024) : 1024;
    const hi = range ? range[1] : 65535;
    const blockFree = async (first) => {
      for (let p = first; p < first + EXTRA_PORTS; p++) if (p < lo || p > hi || used.has(p) || p === FIVEM_PORT || !(await isPortFree(p))) return false;
      return true;
    };
    const starts = [app.port + 1];
    for (let p = Math.max(lo, app.port + 1); p + EXTRA_PORTS - 1 <= hi && starts.length < 400; p += EXTRA_PORTS) starts.push(p);
    for (let p = lo; p + EXTRA_PORTS - 1 <= hi && starts.length < 800; p += EXTRA_PORTS) starts.push(p);
    for (const first of starts) {
      if (await blockFree(first)) {
        const defaults = app.type === 'fivem' ? ['txAdmin (interface web)'] : [];
        // FiveM : txAdmin publié sur un sous-domaine web (txadmin-rp.mondomaine.fr) qui suit le domaine du serveur
        return Array.from({ length: EXTRA_PORTS }, (_, i) => ({ port: first + i, label: defaults[i] || '', proto: 'tcp', open: false, web: '', ...(app.type === 'fivem' && i === 0 ? { webAuto: true } : {}) }));
      }
    }
    throw new HttpError(409, `Pas de bloc de ${EXTRA_PORTS} ports libres${range ? ` entre ${range[0]} et ${range[1]}` : ''} pour ce serveur`);
  }

  // Sous-domaine web automatique (FiveM : txAdmin) : suit le domaine du serveur ; vide sans domaine, ou s'il est pris
  refreshAutoWeb(app) {
    for (const x of app.extraPorts || []) {
      if (!x.webAuto) continue;
      const domain = app.domains?.[0];
      const host = domain ? webHostFor('txadmin', domain, this.zoneName(domain)) : '';
      x.web = host && !domainOwner(this.store, host, app.id) && !app.domains.includes(host) ? host : '';
    }
  }

  // Description, protocole et sous-domaine web des ports attitrés (onglet Ports du serveur)
  async updateExtraPorts(id, list) {
    const app = this.get(id);
    if (!isGame(app.type) || !app.extraPorts) throw new HttpError(400, 'Seuls les serveurs de jeu ont des ports attitrés');
    if (!Array.isArray(list)) throw new HttpError(400, 'Liste de ports invalide');
    const before = JSON.stringify(app.extraPorts.map((x) => x.web || ''));
    const next = structuredClone(app.extraPorts);
    for (const item of list) {
      const x = next.find((e) => e.port === Number(item?.port));
      if (!x) throw new HttpError(400, `Le port ${item?.port} n’est pas attitré à ce serveur`);
      if ('label' in item) x.label = str(item.label, 60, 'description');
      if ('proto' in item) {
        if (!EXTRA_PROTOS.includes(item.proto)) throw new HttpError(400, 'Protocole inconnu (TCP, UDP ou les deux)');
        x.proto = item.proto;
      }
      // sous-domaine web : publié en HTTPS par le tunnel Cloudflare vers ce port (txAdmin, carte web…)
      if ('web' in item) {
        const [web = ''] = normalizeDomains(item.web || '');
        if (web.startsWith('*.')) throw new HttpError(400, 'Sous-domaine invalide');
        if (web) {
          const owner = domainOwner(this.store, web, app.id);
          if (owner) throw new HttpError(409, `Le domaine ${web} est déjà utilisé par ${owner.label}`);
          if (app.domains.includes(web)) throw new HttpError(409, `${web} est le domaine du jeu : choisissez un autre sous-domaine`);
          if (next.some((e) => e !== x && e.web === web)) throw new HttpError(409, `${web} est déjà donné à un autre port`);
        }
        if (web !== x.web) x.webAuto = false;
        x.web = web;
      }
    }
    app.extraPorts = next;
    this.store.save();
    this.onPortsChange();
    const routing = JSON.stringify(next.map((x) => x.web || '')) !== before ? await this.publish() : {};
    return { app: this.serialize(app), ...routing };
  }

  // Port du jeu ou port attitré : ouvert ou fermé dans la box par l'utilisateur, sauf s'il a été fermé de force par un
  // administrateur (Paramètres → Gestion de PORT), jusqu'à ce qu'un administrateur le rouvre.
  setPortOpen(id, port, open) {
    const app = this.get(id);
    if (!isGame(app.type)) throw new HttpError(400, 'Seuls les serveurs de jeu ont des ports à ouvrir');
    const s = this.store.data.settings.ports;
    if (Number(port) === app.port) {
      if (open && app.portBlocked) throw new HttpError(403, `Le port ${port} a été fermé par un administrateur : lui seul peut le rouvrir`);
      s.skip = open ? s.skip.filter((x) => x !== app.id) : [...new Set([...s.skip, app.id])];
    } else {
      const x = app.extraPorts?.find((e) => e.port === Number(port));
      if (!x) throw new HttpError(404, `Le port ${port} n’est pas attitré à « ${app.name} »`);
      if (open && x.blocked) throw new HttpError(403, `Le port ${port} a été fermé par un administrateur : lui seul peut le rouvrir`);
      x.open = open === true;
    }
    this.store.save();
    this.onPortsChange();
  }

  // Administrateur : ouvrir (et débloquer) ou fermer de force (bloqué pour l'utilisateur)
  adminSetPort(id, port, open) {
    const app = this.get(id);
    const s = this.store.data.settings.ports;
    if (Number(port) === app.port) {
      app.portBlocked = !open;
      s.skip = open ? s.skip.filter((x) => x !== app.id) : [...new Set([...s.skip, app.id])];
    } else {
      const x = app.extraPorts?.find((e) => e.port === Number(port));
      if (!x) throw new HttpError(404, `Le port ${port} n’est pas attitré à « ${app.name} »`);
      x.open = open === true;
      x.blocked = !open;
    }
    this.store.save();
  }

  // ---- NAS : taille maximale ----------------------------------------------------------------------------
  async cleanQuota(gb, base) {
    const n = Number(gb);
    if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'Taille maximale du NAS : un nombre entier de Go (1 au minimum)');
    const disk = await statfs(base).catch(() => null);
    const free = disk ? disk.bavail * disk.bsize : Infinity;
    if (n * GB > free) throw new HttpError(400, `Pas assez de place sur le disque : ${fmtGb(free)} libres`);
    return n * GB;
  }

  // Place utilisée par le dossier (du, gardée 30 s, ajustée à chaque écriture)
  async usedBytes(app, { fresh = false } = {}) {
    const hit = this.usage.get(app.id);
    if (hit && !fresh && Date.now() - hit.at < 30_000) return hit.bytes;
    const bytes = await new Promise((resolve) => {
      execFile('du', ['-s', '-B1', this.dir(app)], { timeout: 120_000 }, (err, stdout) => resolve(err ? hit?.bytes || 0 : Number(String(stdout).split(/\s+/)[0]) || 0));
    });
    this.usage.set(app.id, { at: Date.now(), bytes });
    return bytes;
  }

  noteUsage(app, delta) {
    const hit = this.usage.get(app.id);
    if (hit) hit.bytes = Math.max(0, hit.bytes + delta);
  }

  // Place encore libre dans un NAS (Infinity sans taille maximale)
  async quotaLeft(app) {
    if (!app?.quota) return Infinity;
    return Math.max(0, app.quota - (await this.usedBytes(app)));
  }

  quotaError(app) {
    return new HttpError(507, `Espace du NAS plein : ${fmtGb(app.quota)} au maximum`);
  }

  // Écriture de « bytes » octets permise ?
  async assertQuota(app, bytes) {
    if (!app?.quota) return;
    if (bytes > (await this.quotaLeft(app))) throw this.quotaError(app);
  }

  // Serveurs créés avant les ports attitrés : leurs 15 ports sont réservés au démarrage du panel
  async ensureExtraPorts() {
    for (const app of this.apps) {
      // FiveM créé en 1.6.0 : txAdmin (premier port attitré) passe sur un sous-domaine web automatique
      if (app.type === 'fivem' && app.extraPorts?.[0] && app.extraPorts[0].web === undefined) {
        app.extraPorts[0].webAuto = true;
        this.refreshAutoWeb(app);
        this.store.save();
      }
      if (!isGame(app.type) || !app.port || app.extraPorts?.length) continue;
      try {
        app.extraPorts = await this.allocateExtraPorts(app);
        this.store.save();
      } catch {
        // aucun bloc libre : nouvel essai au prochain démarrage
      }
    }
  }

  get runtimeDir() {
    return path.join(this.config.dataDir, 'runtime');
  }

  // Valide et applique les champs modifiables sur `app` (appelé sur une copie lors d'une mise à jour).
  applyFields(app, input) {
    if ('name' in input) {
      app.name = str(input.name, 60, 'nom');
      if (!app.name) throw new HttpError(400, 'Le nom est obligatoire');
    }
    for (const key of ['startCommand', 'installCommand', 'buildCommand']) {
      if (key in input) app[key] = str(input[key], 1000, key);
    }
    // bot : Node.js (par défaut) ou Python
    if ('lang' in input && app.type === 'bot') app.lang = cleanLang(input.lang);
    if ((app.type === 'bot' || app.type === 'node') && !app.startCommand) throw new HttpError(400, 'La commande de démarrage est obligatoire');
    if ('mc' in input && app.type === 'minecraft') app.mc = cleanMinecraft(input.mc || {}, app.mc);
    if ('fivem' in input && app.type === 'fivem') app.fivem = cleanFivem(input.fivem || {}, app.fivem);
    if (input.db && isDatabase(app.type)) app.db = cleanDatabase(input.db, app.db);
    if ('staticDir' in input) app.staticDir = cleanRelDir(input.staticDir);
    if ('spa' in input) app.spa = Boolean(input.spa);
    if ('autoRestart' in input) app.autoRestart = Boolean(input.autoRestart);
    if ('startOnBoot' in input) app.startOnBoot = Boolean(input.startOnBoot);
    if ('env' in input) app.env = cleanEnv(input.env);
    if ('git' in input) app.git = cleanGit(input.git);
    if ('domains' in input) {
      const domains = normalizeDomains(input.domains);
      if (domains.length && !needsDomain(app.type)) throw new HttpError(400, isDatabase(app.type) ? 'Une base de données ne se publie pas sur un domaine : elle reste sur la machine ou le réseau local' : app.type === 'nas' ? 'Un NAS ne peut pas avoir de domaine' : 'Un bot ne peut pas avoir de domaine');
      assertDomainsFree(this.store, domains, app.id);
      app.domains = domains;
    }
    if ('port' in input && needsPort(app.type)) {
      const port = cleanPort(input.port);
      if (port === this.config.port) throw new HttpError(409, `Le port ${port} est celui du panel AstraPanel lui-même : choisissez-en un autre`);
      // txAdmin refuse que le jeu prenne son propre port web
      if (app.type === 'fivem' && port === TXADMIN_PORT) throw new HttpError(400, `Le port ${TXADMIN_PORT} est réservé à l’interface de txAdmin : choisissez-en un autre pour le jeu`);
      // serveur de jeux : un nouveau port doit être joignable depuis Internet (IPv4 partagée : plage de la box)
      const range = isGame(app.type) && port && port !== app.port ? this.publicPortRange() : null;
      if (range && (port < range[0] || port > range[1])) {
        throw new HttpError(400, `Le port ${port} n’est pas joignable depuis Internet : votre box (IPv4 partagée) n’ouvre que les ports ${range[0]} à ${range[1]}`);
      }
      const other = port && this.apps.find((a) => a.id !== app.id && (a.port === port || a.extraPorts?.some((x) => x.port === port)));
      if (other) throw new HttpError(409, `Le port ${port} est déjà utilisé par « ${other.name} »`);
      if (port && app.extraPorts?.some((x) => x.port === port)) throw new HttpError(409, `Le port ${port} est un des ports attitrés de ce serveur`);
      app.port = port;
    }
  }

  async create(input, user = null) {
    const { type } = input;
    if (!TYPES.includes(type)) throw new HttpError(400, 'Type d’application invalide');
    this.assertCanCreate(user, type, input);
    const source = input.source || 'empty';
    if (!SOURCES.includes(source)) throw new HttpError(400, 'Source invalide');
    const name = str(input.name, 60, 'nom');
    if (!name) throw new HttpError(400, 'Le nom est obligatoire');

    const mc = type === 'minecraft';
    const game = isGame(type);
    const nas = type === 'nas';
    const database = isDatabase(type);
    if ((game || nas || database) && source !== 'empty') throw new HttpError(400, game ? 'Un serveur de jeu se crée sans code source : le panel télécharge le serveur' : database ? 'Une base de données se crée vide : le panel télécharge le serveur' : 'Un NAS se crée vide');
    if (type === 'fivem' && !fivemSupported()) throw new HttpError(400, 'FiveM ne fonctionne que sur un processeur x86-64 (PC) : FXServer n’existe pas pour ARM (Raspberry Pi)');
    const python = type === 'bot' && cleanLang(input.lang) === 'python';
    if (python && source === 'template') throw new HttpError(400, 'Pas de modèle pour un bot Python : créez-le vide, puis ajoutez votre code');
    const app = {
      id: this.makeId(name),
      name,
      type,
      startCommand: source === 'template' ? TEMPLATES[type].startCommand : python ? PY_START : type === 'static' || game || nas || database ? '' : 'npm start',
      installCommand: game || nas || database ? '' : python ? PY_INSTALL : 'npm install',
      buildCommand: '',
      staticDir: '.',
      spa: false,
      port: null,
      domains: [],
      env: {},
      autoRestart: !nas,
      startOnBoot: !nas,
      git: null,
      desired: 'stopped',
      ownerId: user?.id ?? null, // créateur : toujours dans la liste des utilisateurs de l'appli
      members: [],
      webhookToken: crypto.randomBytes(24).toString('base64url'),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (mc) app.mc = { ...MC_DEFAULTS };
    if (type === 'fivem') app.fivem = { ...FIVEM_DEFAULTS };
    if (database) {
      // version choisie une fois pour toutes ; mot de passe d'admin (affiché) et secret interne du panel (jamais)
      app.db = { ...cleanDatabase(input.db || {}, DB_DEFAULTS, { creating: true }), password: newPassword() };
      app.dbSecret = newPassword();
    }
    this.applyFields(app, { ...input, db: undefined });
    if (source === 'git' && !app.git) throw new HttpError(400, 'L’URL du dépôt Git est obligatoire');
    if (mc && !app.mc.eula) throw new HttpError(400, 'Acceptez le CLUF de Minecraft pour créer un serveur');
    // cœurs non choisis (« Tous ») et compte limité : la limite du compte
    if (mc && input.mc?.cores === undefined) app.mc.cores = this.effectiveCores({ ...app, ownerId: user?.id ?? null });
    if (type === 'fivem' && app.fivem.mode === 'direct' && !app.fivem.licenseKey) throw new HttpError(400, 'Clé de licence obligatoire sans txAdmin : créez-la sur portal.cfx.re (Server Registration Keys)');
    // compte obligé d'utiliser un nom de domaine (Paramètres → Utilisateurs → Permissions)
    if (user && user.role !== 'admin' && accountPerms(user).requireDomain && needsDomain(type) && !app.domains.length) {
      throw new HttpError(400, 'Votre compte doit utiliser un nom de domaine : ajoutez-en un');
    }
    if (needsPort(type) && !app.port) app.port = game ? await this.allocateMinecraftPort(null, type === 'fivem' ? FIVEM_PORT : MC_PORT) : database ? await this.allocateDbPort(null, DB_PORTS[type]) : await this.allocatePort();
    if (game) {
      app.extraPorts = await this.allocateExtraPorts(app);
      this.refreshAutoWeb(app);
    }
    // NAS : taille maximale, fixée une fois pour toutes (dans la place libre du disque)
    if (nas) app.quota = await this.cleanQuota(input.quotaGb, this.baseFor('nas') || this.config.appsDir);
    // emplacement choisi pour ce type d'application (un disque de données), sinon data/apps
    const base = this.baseFor(type);
    if (base) {
      // disque choisi pour ce type débranché : pas de dossier créé à sa place (sur la carte SD)
      if (!this.storageReady({ base })) throw new HttpError(409, `Le disque choisi pour ce type d’application n’est pas branché (${storageRoot(base)}) : rebranchez-le, ou choisissez un autre emplacement (Paramètres → Général)`);
      app.base = base;
    }

    try {
      await mkdir(this.dir(app), { recursive: true });
    } catch (err) {
      throw new HttpError(500, `Impossible de créer le dossier de l’application dans ${path.dirname(this.dir(app))} (${err.code || err.message}) : vérifiez le disque choisi dans Paramètres → Général`);
    }
    if (source === 'template') {
      await cp(path.join(this.config.templatesDir, TEMPLATES[type].dir), this.dir(app), { recursive: true });
    }
    this.apps.push(app);
    this.store.save();
    this.logsFor(app.id).system(`Application « ${app.name} » créée`);

    const routing = app.domains.length ? await this.publish() : {};
    if (game) this.onPortsChange();
    if (source === 'git' || source === 'template') this.runTask(app.id, 'deploy', { start: Boolean(input.start) });
    // serveur de jeu, base de données : téléchargement du serveur (et de Java), puis démarrage (suivi dans la console)
    if (game || database) this.runTask(app.id, 'deploy', { start: input.start !== false });
    return { app: this.serialize(app, user), ...routing };
  }

  async update(id, input) {
    const app = this.get(id);
    const copy = structuredClone(app);
    this.applyFields(copy, input);
    if (needsPort(copy.type) && !copy.port) {
      copy.port = isGame(copy.type) ? await this.allocateMinecraftPort(copy.id, copy.type === 'fivem' ? FIVEM_PORT : MC_PORT) : isDatabase(copy.type) ? await this.allocateDbPort(copy.id, DB_PORTS[copy.type]) : await this.allocatePort(copy.id);
    }
    const dbChanged = isDatabase(copy.type) && JSON.stringify([app.port, app.db?.access, app.db?.cacheMb]) !== JSON.stringify([copy.port, copy.db?.access, copy.db?.cacheMb]);
    if (JSON.stringify(app.domains) !== JSON.stringify(copy.domains)) this.refreshAutoWeb(copy);
    const webOf = (a) => (a.extraPorts || []).map((x) => x.web || '');
    const routingChanged = JSON.stringify([app.domains, app.port, webOf(app)]) !== JSON.stringify([copy.domains, copy.port, webOf(copy)]);
    const serverChanged =
      (copy.type === 'minecraft' && (copy.mc.flavor !== app.mc?.flavor || copy.mc.version !== app.mc?.version)) ||
      (copy.type === 'fivem' && (copy.fivem.build !== app.fivem?.build || copy.fivem.mode !== app.fivem?.mode));
    if (copy.type === 'fivem' && copy.fivem.mode === 'direct' && !copy.fivem.licenseKey) throw new HttpError(400, 'Clé de licence obligatoire sans txAdmin : créez-la sur portal.cfx.re (Server Registration Keys)');
    Object.assign(app, copy, { updatedAt: Date.now() });
    this.store.save();
    const routing = routingChanged ? await this.publish() : {};
    if (routingChanged && isGame(copy.type)) this.onPortsChange();
    // autre version ou autre type de serveur : téléchargé tout de suite (redémarré s'il tournait)
    if (serverChanged && !this.rt(id).busy) this.runTask(id, 'deploy');
    // base de données : port, accès ou mémoire changés, appliqués en la redémarrant si elle tournait
    if (dbChanged && this.rt(id).child && !this.rt(id).busy) {
      this.logsFor(id).system('Réglages modifiés : redémarrage de la base');
      this.restart(id).catch(() => {});
    }
    return { app: this.serialize(app), ...routing };
  }

  async remove(id) {
    const app = this.get(id);
    const rt = this.rt(id);
    app.desired = 'stopped';
    clearTimeout(rt.restartTimer);
    if (rt.taskChild) killGroup(rt.taskChild.pid, 'SIGKILL');
    if (rt.child) await this.terminate(app);
    this.store.data.apps = this.apps.filter((a) => a.id !== id);
    this.store.save();
    this.logs.get(id)?.close();
    this.logs.delete(id);
    this.runtime.delete(id);
    const logFile = path.join(this.config.logsDir, `${id}.log`);
    await Promise.all([rm(logFile, { force: true }), rm(`${logFile}.1`, { force: true })]);
    await rm(this.dir(app), { recursive: true, force: true });
    if (isDatabase(app.type)) {
      await rm(path.join(this.config.dataDir, 'databases', app.id), { recursive: true, force: true });
      await this.pruneDbRuntimes();
    }
    if (isGame(app.type)) this.onPortsChange();
    return app.domains?.length ? this.publish() : {};
  }

  appEnv(app, extra = {}) {
    const userEnv = app.env || {};
    const env = {
      ...baseEnv(),
      npm_config_update_notifier: 'false',
      // couleurs : sans terminal, la plupart des outils n'en mettent pas ; on les force (chalk, Node, npm…) pour que
      // la console du panel affiche les couleurs choisies par l'application (sauf si elle règle elle-même
      // FORCE_COLOR ou NO_COLOR dans ses variables)
      ...('FORCE_COLOR' in userEnv || 'NO_COLOR' in userEnv ? {} : { FORCE_COLOR: '3' }),
      COLORTERM: 'truecolor',
      ...extra,
      ...app.env,
      ASTRA_APP_ID: app.id,
      ASTRA_APP_NAME: app.name,
      // serveur de jeu : ses 15 ports attitrés (plugins, voix, RCON…)
      ...(app.extraPorts?.length ? { ASTRA_EXTRA_PORTS: app.extraPorts.map((x) => x.port).join(',') } : {}),
    };
    if (app.port) env.PORT = String(app.port);
    // bot Python : python3 et pip de son environnement virtuel (.venv)
    return isPython(app) ? pythonEnv(this.dir(app), env) : env;
  }

  // --- Ports -----------------------------------------------------------------
  // Qui occupe ce port ? Une appli du panel, un ancien processus d'une appli resté en marche, ou autre chose.
  async describePort(port) {
    if (port === this.config.port) return { text: `le panel AstraPanel lui-même (port ${port})` };
    const owner = await portOwner(port);
    if (!owner) return { text: 'un autre programme' };
    if (!owner.pid) return { text: 'un programme d’un autre compte du système (par exemple un service installé à part)' };
    if (owner.pid === process.pid) return { text: 'le panel AstraPanel lui-même' };
    const cmd = owner.command.length > 100 ? `${owner.command.slice(0, 99)}…` : owner.command || '?';
    const running = this.apps.find((a) => {
      const pid = this.runtime.get(a.id)?.pid;
      return pid && (pid === owner.pid || pid === owner.pgid);
    });
    if (running) return { text: `l'application « ${running.name} » (PID ${owner.pid} : ${cmd})`, app: running.id };
    // processus lancé depuis le dossier d'une appli mais qui n'est plus suivi par le panel (orphelin)
    const inside = (dir) => {
      const rel = owner.cwd ? path.relative(dir, owner.cwd) : '..';
      return !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const leftover = this.apps.find((a) => inside(this.dir(a)));
    if (leftover) {
      return {
        text: `un ancien processus de l'application « ${leftover.name} » resté en marche (PID ${owner.pid} : ${cmd})`,
        leftoverOf: leftover.id,
        pid: owner.pid,
        pgid: owner.pgid,
      };
    }
    return { text: `un autre programme (PID ${owner.pid} : ${cmd})` };
  }

  // Arrête un ancien processus orphelin d'une appli (et son groupe), en attendant sa fin.
  async killLeftover({ pid, pgid }) {
    const group = pgid && pgid !== process.pid ? pgid : null;
    const signal = (sig) => (group ? killGroup(group, sig) : (() => { try { process.kill(pid, sig); return true; } catch { return false; } })());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    signal('SIGTERM');
    for (let i = 0; i < 50 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    if (alive()) signal('SIGKILL');
    for (let i = 0; i < 20 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
  }

  // --- Processus restés en arrière-plan ----------------------------------------
  // Le code d'AstraPanel ne peut pas tourner comme application du panel (un panel dans le panel) : il garde des
  // processus en arrière-plan que le panel ne suit pas, et se dispute les ports avec lui.
  // « npm start » (ou pnpm, yarn) sans package.json dans le dossier de l'application : npm remonterait les dossiers
  // parents jusqu'au package.json du panel et lancerait… le panel. On refuse avant de lancer quoi que ce soit.
  packageManagerWithoutPackage(app, command) {
    if (!command || !PACKAGE_MANAGER_RE.test(command) || /\s--prefix[\s=]/.test(command)) return false;
    return !existsSync(path.join(this.dir(app), 'package.json'));
  }

  isAstraPanelCode(app) {
    if (app.type === 'static' || isGame(app.type) || app.type === 'nas' || isDatabase(app.type)) return false;
    const dir = this.dir(app);
    const isPanel = (base) => {
      try {
        if (JSON.parse(readFileSync(path.join(base, 'package.json'), 'utf8')).name === 'astrapanel') return true;
      } catch {
        // pas de package.json lisible
      }
      return existsSync(path.join(base, 'src', 'apps', 'manager.js')) && existsSync(path.join(base, 'src', 'server.js'));
    };
    if (isPanel(dir)) return true;
    // dépôt cloné dans un sous-dossier (« cd AstraPanel && npm start »)
    try {
      return readdirSync(dir, { withFileTypes: true }).some((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && isPanel(path.join(dir, e.name)));
    } catch {
      return false;
    }
  }

  // Processus lancés depuis le dossier de l'appli mais que le panel ne suit pas (restés en arrière-plan : ancienne
  // instance, programme qui se détache, lancement à la main…). Les tâches en cours du panel sont exclues.
  async strays(app) {
    const dir = this.dir(app) + path.sep;
    const tracked = new Set();
    for (const rt of this.runtime.values()) {
      if (rt.pid) tracked.add(rt.pid);
      if (rt.taskChild?.pid) tracked.add(rt.taskChild.pid);
    }
    return (await listProcesses()).filter(
      (p) => p.pid !== process.pid && p.ppid !== process.pid && !tracked.has(p.pgid) && !tracked.has(p.pid) && `${p.cwd}${path.sep}`.startsWith(dir),
    );
  }

  // Arrête ces processus : ce que le panel affiche (arrêté, planté) correspond alors à ce qui tourne vraiment.
  async reapStrays(app) {
    const strays = await this.strays(app);
    if (!strays.length) return 0;
    const log = this.logsFor(app.id);
    for (const p of strays.slice(0, 5)) log.system(`Processus resté en arrière-plan arrêté (PID ${p.pid} : ${p.command.slice(0, 100) || '?'})`);
    if (strays.length > 5) log.system(`… et ${strays.length - 5} autre(s)`);
    // tout le groupe si son chef est lui-même un processus égaré, sinon ce processus seul
    const strayPids = new Set(strays.map((p) => p.pid));
    await Promise.all(strays.map((p) => this.killLeftover({ pid: p.pid, pgid: strayPids.has(p.pgid) ? p.pgid : null })));
    return strays.length;
  }

  // Démarre l'appli après avoir vérifié que son port est libre. Un ancien processus de la même appli resté en marche
  // est arrêté ; sinon l'appli n'est pas lancée et la console explique qui occupe le port.
  async launch(app, { userAction = false } = {}) {
    const rt = this.rt(app.id);
    if (rt.child) return;
    if (!hasProcess(app.type)) {
      if (app.desired !== 'stopped') {
        app.desired = 'stopped';
        this.store.save();
      }
      if (userAction) throw new HttpError(400, 'Un NAS ne se démarre pas : ses fichiers sont toujours disponibles');
      return;
    }
    // disque de l'application absent : pause (démarrage dès son retour), jamais de dossier recréé sur la carte SD
    if (!this.storageReady(app)) {
      const found = await this.findAppFolder(app);
      if (found) {
        this.logsFor(app.id).system(`Dossier de l’application retrouvé dans ${found} (disque remonté ailleurs)`);
        app.base = found;
        this.store.save();
      } else {
        await this.pause(app);
        if (userAction) throw new HttpError(409, `Le disque de « ${app.name} » n’est pas branché (${storageRoot(app.base)}) : elle démarrera dès qu’il sera remonté`);
        return;
      }
    }
    rt.paused = null;
    const refuse = (message, advice) => {
      this.logsFor(app.id).system(`✖ ${message}. ${advice}`);
      app.desired = 'stopped';
      this.store.save();
      rt.status = 'stopped';
      if (userAction) {
        const err = new HttpError(409, message);
        err.logged = true;
        throw err;
      }
    };
    if (this.isAstraPanelCode(app)) {
      return refuse(
        'Cette application contient AstraPanel lui-même : un panel ne peut pas être lancé comme application du panel',
        'Supprimez-la ; pour mettre le panel à jour, utilisez Paramètres → Mises à jour.',
      );
    }
    if (app.type === 'minecraft') {
      const java = app.mcInstalled?.java && javaBin(this.runtimeDir, app.mcInstalled.java);
      if (!java || !existsSync(java) || !serverReady(this.dir(app), app.mcInstalled)) {
        return refuse('Le serveur Minecraft n’est pas encore installé', 'Cliquez sur « Déployer maintenant » dans l’onglet Déploiement : le panel télécharge Java et le serveur.');
      }
      await setServerPort(this.dir(app), app.port).catch(() => {});
    }
    if (app.type === 'fivem') {
      if (!fivemSupported()) return refuse('FiveM ne fonctionne que sur un processeur x86-64 (PC)', 'FXServer n’existe pas pour ARM (Raspberry Pi).');
      if (!app.fivemInstalled || !existsSync(path.join(this.dir(app), FX_DIR, 'run.sh'))) {
        return refuse('Le serveur FiveM n’est pas encore installé', 'Cliquez sur « Déployer maintenant » dans l’onglet Déploiement : le panel télécharge FXServer.');
      }
      if (app.fivem.mode === 'direct') await writeServerCfg(this.dir(app), app.port, app.fivem).catch(() => {});
    }
    if (isDatabase(app.type)) {
      const label = DB_LABELS[app.type];
      const installed = app.dbInstalled;
      if (!installed || !existsSync(daemonBin(this.runtimeDir, installed)) || (isSqlDb(app.type) && !mysqlReady(path.join(this.dir(app), DB_DATA_DIR)))) {
        return refuse(`${label} n’est pas encore installé`, 'Cliquez sur « Déployer maintenant » dans l’onglet Déploiement : le panel télécharge le serveur.');
      }
      try {
        await this.prepareDb(app);
      } catch (err) {
        return refuse(`Impossible de préparer ${label} : ${err.message}`, 'Vérifiez le disque de la base, puis redémarrez-la.');
      }
    }
    if (isPython(app)) {
      const dir = this.dir(app);
      if (/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:python|pip)/.test(app.startCommand) && !hasVenv(dir) && !which('python3', baseEnv().PATH)) {
        return refuse('Python 3 n’est pas installé sur la machine', PY_MISSING);
      }
      const script = startScript(app.startCommand);
      if (script && !existsSync(path.resolve(dir, script))) {
        return refuse(
          `${script} introuvable dans le dossier de l’application`,
          'Ajoutez votre code (onglet Fichiers, ou dépôt Git / archive dans l’onglet Déploiement), ou changez la commande de démarrage dans l’onglet Paramètres (par exemple python3 bot.py).',
        );
      }
      // dépendances jamais installées : le bot s'arrêterait sur « ModuleNotFoundError »
      if (app.installCommand && existsSync(path.join(dir, 'requirements.txt')) && !hasVenv(dir)) {
        this.logsFor(app.id).system(`⚠ requirements.txt présent mais dépendances pas encore installées (pas de ${VENV_DIR}) : lancez « Installer les dépendances » dans l’onglet Déploiement`);
      }
    }
    if (app.type !== 'static' && this.packageManagerWithoutPackage(app, app.startCommand)) {
      return refuse(
        `Pas de package.json dans le dossier de l’application : « ${app.startCommand} » ne peut pas fonctionner`,
        'Ajoutez votre code (onglet Fichiers, ou dépôt Git / archive dans l’onglet Déploiement), ou changez la commande de démarrage dans l’onglet Paramètres (par exemple node index.js).',
      );
    }
    await this.reapStrays(app);
    if (rt.child) return;
    if (app.port && needsPort(app.type) && !(await isPortFree(app.port))) {
      const log = this.logsFor(app.id);
      let who = await this.describePort(app.port);
      if (who.leftoverOf === app.id) {
        log.system(`Une ancienne instance de l’application occupe encore le port ${app.port} (PID ${who.pid}) : arrêt…`);
        await this.killLeftover(who);
        who = (await isPortFree(app.port)) ? null : await this.describePort(app.port);
      }
      if (who) {
        const message = `Le port ${app.port} est déjà utilisé par ${who.text}`;
        log.system(`✖ ${message} : l’application ne peut pas démarrer. Choisissez un autre port (onglet Paramètres) ou arrêtez ce programme.`);
        rt.status = 'crashed';
        if (userAction) {
          const err = new HttpError(409, message);
          err.logged = true; // déjà expliqué dans la console
          throw err;
        }
        return;
      }
    }
    if (!rt.child && app.desired === 'running' && this.find(app.id)) this.spawnApp(app);
  }

  // Après un plantage « EADDRINUSE » : qui occupe le port, et le code écoute-t-il bien sur PORT ?
  async explainAddrInUse(app, port) {
    const log = this.logsFor(app.id);
    const who = await this.describePort(port);
    log.system(`Le port ${port} est déjà utilisé par ${who.text}.`);
    if (app.port && port !== app.port) {
      log.system(`Votre code écoute sur le port ${port}, alors que le panel lui a attribué le port ${app.port} (variable PORT) : utilisez process.env.PORT dans votre code.`);
    } else if (!app.port) {
      log.system('Un bot n’a pas de port attribué : si votre code ouvre un serveur web, créez plutôt un « Site Node.js ».');
    }
  }

  spawnApp(app) {
    const rt = this.rt(app.id);
    if (rt.child) return;
    const log = this.logsFor(app.id);
    const cwd = this.dir(app);
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true });
    const env = this.appEnv(app, { NODE_ENV: 'production' });

    let command;
    let args;
    let display;
    let spawnCwd = cwd;
    if (app.type === 'minecraft') {
      // cœurs : dans la limite du compte du créateur (Paramètres → Utilisateurs → Permissions)
      const n = this.effectiveCores(app);
      if (n !== (app.mc.cores || 0)) log.system(`Cœurs limités à ${n} par serveur pour le compte du créateur`);
      ({ command, args } = launchCommand(javaBin(this.runtimeDir, app.mcInstalled.java), { ...app.mc, cores: n }, { flavor: app.mcInstalled.flavor, launch: app.mcInstalled.launch }));
      const cores = n ? `${n} cœur${n > 1 ? 's' : ''}` : 'tous les cœurs';
      const label = app.mcInstalled.flavor === 'forge' ? `Forge ${app.mcInstalled.build} (Minecraft ${app.mcInstalled.version})` : `${FLAVORS[app.mcInstalled.flavor].label} ${app.mcInstalled.version}`;
      display = `${label} (Java ${app.mcInstalled.java}, ${app.mc.ramMin}–${app.mc.ramMax} Mo, ${cores})`;
    } else if (app.type === 'fivem') {
      const txPort = app.extraPorts?.[0]?.port || TXADMIN_PORT;
      const fx = fivemLaunch(cwd, app.fivem, app.port, txPort);
      ({ command, args } = fx);
      spawnCwd = fx.cwd;
      Object.assign(env, fx.env);
      display = `FXServer ${app.fivemInstalled.build}${app.fivem.mode === 'txadmin' ? ` avec txAdmin (interface web : port ${txPort})` : ' (server.cfg)'}`;
    } else if (isDatabase(app.type)) {
      const db = this.dbLaunch(app);
      ({ command, args } = db);
      Object.assign(env, db.env);
      display = `${DB_LABELS[app.type]} ${app.dbInstalled.version} (${DB_ACCESS[app.db.access].toLowerCase()}, cache ${app.db.cacheMb} Mo)`;
      rt.dbHome = app.dbInstalled.home;
    } else if (app.type === 'static') {
      env.STATIC_ROOT = path.resolve(cwd, app.staticDir || '.');
      env.STATIC_SPA = app.spa ? '1' : '0';
      command = process.execPath;
      args = [this.config.staticServer];
      display = `serveur statique (dossier « ${app.staticDir} »)`;
    } else {
      command = '/bin/sh';
      args = ['-c', app.startCommand];
      display = app.startCommand;
    }
    log.system(`▶ Démarrage : ${display}${app.port ? ` — port ${app.port}` : ''}`);

    let child;
    try {
      // detached : l'app a son propre groupe de processus, qu'on peut arrêter en entier.
      child = spawn(command, args, { cwd: spawnCwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      log.system(`✖ Impossible de démarrer : ${err.message}`);
      rt.status = 'crashed';
      return;
    }
    Object.assign(rt, {
      child,
      pid: child.pid,
      status: 'running',
      startedAt: Date.now(),
      stopping: false,
      cpu: null,
      memory: null,
      prevTicks: null,
    });
    child.stdin.on('error', () => {});
    pipeOutput(child, log, { mongodb: formatMongoLog, mysql: formatMysqlLog, mariadb: formatMariadbLog }[app.type] || null);
    // MongoDB : comptes préparés dès qu'il accepte les connexions ; version précédente du programme supprimée
    if (app.type === 'mongodb') this.mongoAccounts(app, child);
    if (isDatabase(app.type)) this.pruneDbRuntimes().catch(() => {});
    let exited = false;
    const onExit = (code, signal) => {
      if (exited) return;
      exited = true;
      this.handleExit(app.id, child, code, signal);
    };
    child.on('exit', onExit);
    child.on('error', (err) => {
      log.system(`✖ Erreur : ${err.message}`);
      onExit(null, null);
    });
  }

  handleExit(id, child, code, signal) {
    const rt = this.runtime.get(id);
    if (!rt || rt.child !== child) return;
    killGroup(child.pid, 'SIGKILL'); // processus orphelins éventuels du groupe
    const log = this.logsFor(id);
    const uptime = Date.now() - rt.startedAt;
    Object.assign(rt, { child: null, pid: null, cpu: null, memory: null, lastExit: { code, signal, at: Date.now() } });
    const waiters = rt.exitWaiters.splice(0);
    const how = signal ? `signal ${signal}` : `code ${code}`;

    const stopped = this.find(id);
    if (rt.stopping || this.shuttingDown) {
      rt.stopping = false;
      rt.status = 'stopped';
      log.system(`■ Arrêté (${how})`);
      if (stopped && !this.shuttingDown) this.reapStrays(stopped).catch(() => {});
      waiters.forEach((fn) => fn());
      return;
    }

    waiters.forEach((fn) => fn());
    log.system(`✖ Le processus s’est arrêté de façon inattendue (${how})`);
    rt.status = 'crashed';
    const output = stripAnsi(log.lines.filter((l) => l.t >= rt.startedAt - 1000).map((l) => l.m).join('\n'));
    const crashed = this.find(id);
    if (crashed && (output.includes(REFUSED_FROM_APP) || output.includes(REFUSED_ALREADY_RUNNING))) {
      // la commande de démarrage lance AstraPanel lui-même : on n'insiste pas (ni relance, ni démarrage automatique)
      crashed.desired = 'stopped';
      this.store.save();
      log.system('✖ La commande de démarrage de cette application lance AstraPanel lui-même : l’application est arrêtée et ne sera pas relancée. Changez sa commande de démarrage (onglet Paramètres) ou ajoutez son code.');
      return;
    }
    const busyPort = addrInUsePort(output);
    if (busyPort && crashed) this.explainAddrInUse(crashed, busyPort).catch(() => {});
    // commande qui lance le vrai programme en arrière-plan puis se termine : le panel ne peut pas le surveiller
    if (crashed) {
      this.reapStrays(crashed)
        .then((n) => {
          if (n) log.system('Votre commande de démarrage a lancé un programme en arrière-plan puis s’est terminée : le panel ne peut pas le surveiller. Lancez le serveur directement (par exemple node server.js), sans « & », pm2 ni nohup.');
        })
        .catch(() => {});
    }
    if (uptime > 60000) rt.crashCount = 0;
    rt.crashCount += 1;

    const app = this.find(id);
    if (!app?.autoRestart || app.desired !== 'running') return;
    if (rt.crashCount > MAX_RESTARTS) {
      log.system(`Trop de plantages d’affilée : redémarrage automatique suspendu. Corrigez l’erreur puis cliquez sur « Démarrer ».`);
      return;
    }
    const delay = Math.min(30000, 1000 * 2 ** (rt.crashCount - 1));
    rt.status = 'restarting';
    log.system(`↻ Redémarrage automatique dans ${delay / 1000} s (tentative ${rt.crashCount}/${MAX_RESTARTS})`);
    rt.restartTimer = setTimeout(() => {
      rt.restartTimer = null;
      const current = this.find(id);
      if (current?.desired === 'running' && !this.shuttingDown) this.launch(current).catch(() => {});
    }, delay);
  }

  // SIGTERM au groupe de processus, puis SIGKILL si l'app ne s'arrête pas à temps.
  terminate(app) {
    const rt = this.rt(app.id);
    const { child } = rt;
    if (!child) return Promise.resolve();
    rt.stopping = true;
    rt.status = 'stopping';
    // serveur de jeu : commande d'arrêt sur sa console (Minecraft sauvegarde les mondes), signal seulement s'il traîne
    const stopCommand = app.type === 'minecraft' ? 'stop' : app.type === 'fivem' && app.fivem?.mode === 'direct' ? 'quit' : null;
    const graceful = Boolean(stopCommand) && child.stdin?.writable;
    const slow = isDatabase(app.type);
    return new Promise((resolve) => {
      const term = () => {
        if (!killGroup(child.pid, 'SIGTERM')) child.kill('SIGTERM');
      };
      const termTimer = graceful ? setTimeout(term, MC_STOP_TIMEOUT) : null;
      const timer = setTimeout(
        () => {
          this.logsFor(app.id).system('Arrêt forcé (SIGKILL) : le processus ne répondait pas');
          killGroup(child.pid, 'SIGKILL');
        },
        graceful ? MC_STOP_TIMEOUT + STOP_TIMEOUT : slow ? DB_STOP_TIMEOUT : STOP_TIMEOUT,
      );
      rt.exitWaiters.push(() => {
        clearTimeout(timer);
        clearTimeout(termTimer);
        resolve();
      });
      if (graceful) {
        this.logsFor(app.id).system(stopCommand === 'stop' ? 'Arrêt du serveur (commande « stop » : sauvegarde des mondes)…' : `Arrêt du serveur (commande « ${stopCommand} »)…`);
        child.stdin.write(`${stopCommand}\n`);
      } else {
        if (slow) this.logsFor(app.id).system('Arrêt de la base (écriture des données sur le disque)…');
        term();
      }
    });
  }

  assertIdle(rt) {
    if (rt.busy) throw new HttpError(409, 'Une tâche est en cours pour cette application, patientez');
  }

  async start(id) {
    const app = this.get(id);
    const rt = this.rt(id);
    this.assertIdle(rt);
    app.desired = 'running';
    this.store.save();
    rt.crashCount = 0;
    clearTimeout(rt.restartTimer);
    rt.restartTimer = null;
    await this.launch(app, { userAction: true });
    return this.serialize(app);
  }

  async stop(id) {
    const app = this.get(id);
    const rt = this.rt(id);
    app.desired = 'stopped';
    this.store.save();
    clearTimeout(rt.restartTimer);
    rt.restartTimer = null;
    if (rt.child) await this.terminate(app);
    else rt.status = 'stopped';
    return this.serialize(app);
  }

  async restart(id) {
    const app = this.get(id);
    const rt = this.rt(id);
    this.assertIdle(rt);
    app.desired = 'running';
    this.store.save();
    clearTimeout(rt.restartTimer);
    rt.restartTimer = null;
    rt.crashCount = 0;
    if (rt.child) {
      this.logsFor(id).system('↻ Redémarrage…');
      await this.terminate(app);
    }
    // « Arrêter » a pu être demandé pendant l'arrêt : on ne relance pas dans ce cas.
    if (app.desired === 'running' && this.find(id)) await this.launch(app, { userAction: true });
    return this.serialize(app);
  }

  kill(id) {
    const app = this.get(id);
    const rt = this.rt(id);
    app.desired = 'stopped';
    this.store.save();
    clearTimeout(rt.restartTimer);
    rt.restartTimer = null;
    if (rt.child) {
      rt.stopping = true;
      this.logsFor(id).system('Arrêt forcé demandé (SIGKILL)');
      killGroup(rt.child.pid, 'SIGKILL');
    } else {
      rt.status = 'stopped';
    }
    return this.serialize(app);
  }

  sendInput(id, text) {
    if (isDatabase(this.get(id).type)) throw new HttpError(400, 'Une base de données ne lit pas la console : utilisez les informations de l’onglet Connexion');
    const rt = this.rt(id);
    if (!rt.child?.stdin?.writable) throw new HttpError(409, 'L’application n’est pas en cours d’exécution');
    this.logsFor(id).system(`> ${text}`);
    rt.child.stdin.write(`${text}\n`);
  }

  regenerateWebhook(id) {
    const app = this.get(id);
    app.webhookToken = crypto.randomBytes(24).toString('base64url');
    this.store.save();
    return app.webhookToken;
  }

  checkWebhook(id, token) {
    const app = this.find(id);
    if (!app?.webhookToken || typeof token !== 'string') return null;
    const a = Buffer.from(token);
    const b = Buffer.from(app.webhookToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? app : null;
  }

  // Appel avec une mauvaise adresse (ancienne adresse après « nouvelle adresse », copie incomplète…) : signalé dans
  // l'onglet Déploiement, sans rien écrire dans la console (n'importe qui peut appeler cette adresse).
  noteRejectedWebhook(id) {
    if (this.find(id)) this.rt(id).webhookRejectedAt = Date.now();
  }

  // Les 10 derniers appels reçus, affichés dans l'onglet Déploiement.
  noteWebhook(app, entry) {
    const saved = { at: Date.now(), ...entry };
    app.webhookLog = [saved, ...(app.webhookLog || [])].slice(0, 10);
    this.store.save();
    return saved;
  }

  // Résultat du déploiement lancé par un appel, ajouté à sa ligne de l'historique
  webhookOutcome(entry) {
    return (err) => {
      entry.outcome = err ? 'failed' : 'ok';
      if (err) entry.error = String(err.message || err).split('\n')[0].slice(0, 200);
      entry.doneAt = Date.now();
      this.store.save();
    };
  }

  /**
   * Appel du webhook de déploiement (adresse déjà vérifiée). `provider` : GitHub, GitLab, Gitea… (d'après les
   * en-têtes) ; `event` : type d'événement ; `payload` : corps JSON. Chaque appel est noté et expliqué dans la
   * console : on voit tout de suite si un push a été ignoré, et pourquoi.
   */
  handleWebhook(id, { provider = null, event = null, payload = null } = {}) {
    const app = this.get(id);
    const rt = this.rt(id);
    const log = this.logsFor(id);
    const from = provider || 'Le dépôt';
    const note = (kind, detail, extra = {}) => this.noteWebhook(app, { kind, provider, event, detail, ...extra }).detail;
    const p = payload && typeof payload === 'object' ? payload : {};

    // Test de l'adresse envoyé à la création du webhook (GitHub : « ping »)
    if (event === 'ping' || (p.zen && p.hook_id)) {
      log.system(`🔗 Webhook relié : ${from} joint bien le panel`);
      return { ok: true, message: note('ping', `${from} joint bien le panel (test de l'adresse)`) };
    }
    if (event && !/push/i.test(event)) {
      return { ok: true, skipped: note('ignored', `Événement « ${event} » ignoré : seuls les push déclenchent un déploiement`) };
    }

    const ref = typeof p.ref === 'string' ? p.ref : null;
    const branch = ref?.startsWith('refs/heads/') ? ref.slice(11) : null;
    const sha = p.after || p.checkout_sha || p.head_commit?.id || null;
    const commits = Array.isArray(p.commits) ? p.commits : [];
    const commit = p.head_commit || commits.find((c) => c?.id === sha) || commits.at(-1) || null;
    const info = {
      branch,
      commit: typeof sha === 'string' && !/^0+$/.test(sha) ? sha.slice(0, 7) : null,
      message: typeof commit?.message === 'string' ? commit.message.split('\n')[0].slice(0, 120) : null,
      author: p.pusher?.name || p.sender?.login || p.user_username || p.user_name || null,
    };

    if (ref?.startsWith('refs/tags/')) {
      return { ok: true, skipped: note('ignored', `Tag ${ref.slice(10)} ignoré : seuls les push sur une branche déclenchent un déploiement`, info) };
    }
    if (p.deleted === true) {
      return { ok: true, skipped: note('ignored', `Suppression de la branche ${branch || ref} ignorée`, info) };
    }
    if (!app.git) {
      const detail = note('error', 'Cette application n’est liée à aucun dépôt Git : renseignez-le dans l’onglet Déploiement', info);
      log.system(`✖ Webhook : ${detail}`);
      throw new HttpError(400, detail);
    }
    // branche suivie : celle réglée dans le panel, sinon la branche par défaut du dépôt (indiquée dans l'appel)
    const tracked = app.git.branch || p.repository?.default_branch || p.project?.default_branch || null;
    if (branch && tracked && branch !== tracked) {
      const detail = note('ignored', `Push sur la branche ${branch} ignoré : la branche suivie est ${tracked}${app.git.branch ? '' : ' (branche par défaut du dépôt)'}`, info);
      log.system(`Webhook : ${detail}`);
      return { ok: true, skipped: detail };
    }

    const what = [
      branch ? `Push sur ${branch}` : 'Appel',
      info.commit ? `${info.commit}${info.message ? ` « ${info.message} »` : ''}` : '',
      info.author ? `par ${info.author}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    // une tâche est en cours (autre déploiement, installation…) : le déploiement suivra, pour ne perdre aucun push
    if (rt.busy) {
      // plusieurs push pendant la tâche : un seul déploiement suivra (il récupère le dernier commit)
      if (rt.deployAfterTask) rt.deployAfterTask.outcome = 'merged'; // compris dans le déploiement qui suivra
      const entry = this.noteWebhook(app, { kind: 'queued', provider, event, detail: `${what} : déploiement en attente de la tâche en cours`, ...info });
      rt.deployAfterTask = entry;
      log.system(`Webhook (${from}) : ${entry.detail}`);
      return { ok: true, queued: true, message: entry.detail };
    }
    log.system(`Déploiement déclenché par webhook (${from}) : ${what}`);
    const entry = this.noteWebhook(app, { kind: 'deploy', provider, event, detail: `${what} : déploiement lancé`, ...info });
    this.runTask(id, 'deploy', { onDone: this.webhookOutcome(entry) });
    return { ok: true, started: true };
  }

  // Fin d'une tâche : lance le déploiement demandé par un webhook pendant qu'elle tournait.
  runQueuedDeploy(id) {
    const rt = this.rt(id);
    if (!rt.deployAfterTask || rt.busy || !this.find(id)) return;
    const entry = rt.deployAfterTask;
    rt.deployAfterTask = null;
    const done = this.webhookOutcome(entry);
    const log = this.logsFor(id);
    log.system('Déploiement en attente (webhook) : lancement');
    try {
      this.runTask(id, 'deploy', { onDone: done });
    } catch (err) {
      log.system(`✖ ${err.message}`);
      done?.(err);
    }
  }

  // Tâches longues (déploiement, npm install, build) : lancées en arrière-plan, sortie dans la console.
  runTask(id, task, { start = false, onDone = null } = {}) {
    const app = this.get(id);
    const rt = this.rt(id);
    if (!TASKS[task]) throw new HttpError(400, 'Tâche inconnue');
    if (!hasProcess(app.type)) throw new HttpError(400, 'Un NAS n’a pas de déploiement');
    if ((isGame(app.type) || isDatabase(app.type)) && task !== 'deploy') throw new HttpError(400, 'Serveur : utilisez « Déployer maintenant » (téléchargement du serveur)');
    this.assertIdle(rt);
    this.assertStorage(app);
    rt.busy = task;
    const log = this.logsFor(id);
    const label = TASKS[task];
    const begin = Date.now();
    log.system(`━━━ ${label} ━━━`);

    (async () => {
      try {
        if (app.type === 'minecraft') await this.mcInstall(app, log);
        else if (app.type === 'fivem') await this.fivemInstall(app, log);
        else if (isDatabase(app.type)) await this.dbInstall(app, log);
        else {
          if (task === 'deploy' && app.git) await this.gitSync(app, log);
          if (task === 'deploy' || task === 'install') await this.install(app, log, task === 'install');
          if (task === 'deploy' || task === 'build') await this.build(app, log, task === 'build');
        }
        log.system(`✔ ${label} terminé en ${((Date.now() - begin) / 1000).toFixed(1)} s`);
        onDone?.(null);
        if (task === 'deploy' && this.find(id) && (start || rt.child || app.desired === 'running')) {
          rt.busy = null;
          await this.restart(id);
        }
      } catch (err) {
        if (this.find(id) && !err.logged) log.system(`✖ ${err.message}`);
        onDone?.(err);
      } finally {
        rt.busy = null;
        rt.taskChild = null;
        rt.taskAbort = null;
        setImmediate(() => this.runQueuedDeploy(id));
      }
    })();
    return this.serialize(app);
  }

  cancelTask(id) {
    const rt = this.rt(id);
    if (!rt.busy) throw new HttpError(409, 'Aucune tâche en cours');
    if (rt.taskChild) killGroup(rt.taskChild.pid, 'SIGKILL');
    rt.taskAbort?.abort(); // téléchargement en cours (serveur Minecraft, Java)
    this.logsFor(id).system('Annulation demandée');
  }

  taskOptions(app, log, label, env) {
    const rt = this.rt(app.id);
    return {
      cwd: this.dir(app),
      env,
      log,
      label,
      onSpawn: (child) => {
        rt.taskChild = child;
      },
    };
  }

  async gitSync(app, log) {
    const cwd = this.dir(app);
    await mkdir(cwd, { recursive: true });
    const env = {
      ...baseEnv(),
      GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
    };
    const git = (args, label) => runCommand('git', args, { ...this.taskOptions(app, log, label, env), timeout: 10 * 60 * 1000 });

    // init + fetch + reset fonctionne même si le dossier contient déjà des fichiers (.env, node_modules…)
    if (!existsSync(path.join(cwd, '.git'))) {
      await git(['-c', 'init.defaultBranch=main', 'init', '-q'], 'git init');
      await git(['remote', 'add', 'origin', app.git.url], 'git remote');
    } else {
      await git(['remote', 'set-url', 'origin', app.git.url], 'git remote');
    }
    log.system(`Récupération de ${maskUrl(app.git.url)}${app.git.branch ? ` (branche ${app.git.branch})` : ''}…`);
    const from = log.lines.length;
    try {
      await git(['fetch', '-q', '--depth', '1', 'origin', app.git.branch || 'HEAD'], 'git fetch');
    } catch (err) {
      // cause la plus probable, d'après les messages de git
      const hint = gitHint(stripAnsi(log.lines.slice(from).map((l) => l.m).join('\n')), app);
      if (hint) err.message = `${err.message} : ${hint}`;
      throw err;
    }
    await git(['reset', '-q', '--hard', 'FETCH_HEAD'], 'git reset');
    await git(['log', '-1', '--format=Commit %h : %s (%an, %cr)'], 'git log');
  }

  // Serveur Minecraft : Java (la version demandée par Minecraft), le serveur (Paper ou Vanilla), le CLUF et le port
  async mcInstall(app, log) {
    const rt = this.rt(app.id);
    const abort = new AbortController();
    rt.taskAbort = abort;
    const { signal } = abort;
    const dir = this.dir(app);
    await mkdir(dir, { recursive: true });
    const mc = app.mc || { ...MC_DEFAULTS };
    log.system(`Recherche de ${FLAVORS[mc.flavor].label} ${mc.version === 'latest' ? '(dernière version)' : mc.version}…`);
    const server = await resolveServer(mc.flavor, mc.version, signal);
    const java = await ensureJava(this.runtimeDir, server.java, { log, signal });
    let launch = null;
    if (server.installer) {
      // Forge : installateur officiel lancé une fois ; il télécharge Minecraft et les bibliothèques de Forge
      if (app.mcInstalled?.url === server.url && serverReady(dir, app.mcInstalled)) {
        log.system(`${server.label} déjà installé`);
        launch = app.mcInstalled.launch;
      } else {
        const installer = path.join(dir, 'forge-installer.jar');
        log.system(`Téléchargement de l’installateur de ${server.label}…`);
        await download(server.url, installer, { log, label: `Installateur ${server.label}`, sha1: server.sha1, signal });
        log.system('Installation du serveur Forge (Minecraft et bibliothèques de Forge : quelques minutes)…');
        try {
          await runCommand(java.bin, ['-jar', 'forge-installer.jar', '--installServer'], { ...this.taskOptions(app, log, 'Installation de Forge', baseEnv()), timeout: 30 * 60 * 1000 });
        } finally {
          await rm(installer, { force: true });
        }
        launch = forgeLaunch(dir, server.version, server.build);
        if (!launch) throw new Error('installation de Forge incomplète : fichiers de lancement introuvables');
        await mkdir(path.join(dir, 'mods'), { recursive: true });
      }
    } else {
      const jar = path.join(dir, 'server.jar');
      if (app.mcInstalled?.url === server.url && existsSync(jar)) log.system(`${server.label} déjà installé`);
      else {
        log.system(`Téléchargement de ${server.label}…`);
        await download(server.url, jar, { log, label: server.label, sha256: server.sha256, sha1: server.sha1, signal });
      }
    }
    await writeEula(dir, mc.eula);
    await setServerPort(dir, app.port);
    const current = this.find(app.id);
    if (!current) return;
    current.mcInstalled = { flavor: mc.flavor, version: server.version, build: server.build, url: server.url, java: java.major, launch, at: Date.now() };
    this.store.save();
    log.system(`✔ ${server.label} prêt (Java ${java.major}) — port ${app.port}`);
  }

  // Serveur FiveM : FXServer (et, sans txAdmin, les ressources de base et server.cfg)
  async fivemInstall(app, log) {
    const rt = this.rt(app.id);
    const abort = new AbortController();
    rt.taskAbort = abort;
    const dir = this.dir(app);
    await mkdir(dir, { recursive: true });
    const f = app.fivem || { ...FIVEM_DEFAULTS };
    const installed = await installFivem(dir, f, app.port, {
      log,
      signal: abort.signal,
      installed: app.fivemInstalled,
      onSpawn: (child) => {
        rt.taskChild = child;
      },
    });
    const current = this.find(app.id);
    if (!current) return;
    current.fivemInstalled = installed;
    this.store.save();
    log.system(`✔ FXServer ${installed.build} prêt — port ${app.port}${f.mode === 'txadmin' ? ` ; txAdmin : port ${app.extraPorts?.[0]?.port || TXADMIN_PORT}, code d’accès affiché dans la console au premier démarrage` : ''}`);
  }

  // ---- Bases de données (MongoDB, MySQL, MariaDB) ----------------------------------------------------------
  dbPrivDir(app) {
    return path.join(this.config.dataDir, 'databases', app.id);
  }

  // Programme de la série choisie (dernière version de cette série : mises à jour sans changement de format), puis,
  // pour MySQL et MariaDB, le dossier de données créé une fois
  async dbInstall(app, log) {
    const rt = this.rt(app.id);
    const abort = new AbortController();
    rt.taskAbort = abort;
    const dir = this.dir(app);
    await mkdir(path.join(dir, DB_DATA_DIR), { recursive: true });
    const label = DB_LABELS[app.type];
    log.system(`Recherche de ${label} ${app.db.series === 'latest' ? '(dernière version)' : app.db.series}…`);
    const release = await resolveRelease(app.type, app.db.series, abort.signal);
    const onSpawn = (child) => {
      rt.taskChild = child;
    };
    const installed = await ensureServer(this.runtimeDir, app.type, release, { log, signal: abort.signal, onSpawn });
    if (isSqlDb(app.type)) {
      // une base en marche garde ses fichiers : pas de nouvelle initialisation
      await initMysql(this.runtimeDir, installed, path.join(dir, DB_DATA_DIR), { log, onSpawn });
      await writeMyCnf(dir, app.type);
    }
    const current = this.find(app.id);
    if (!current) return;
    if (current.dbInstalled && current.dbInstalled.version !== installed.version) log.system(`Mise à jour : ${label} ${current.dbInstalled.version} → ${installed.version}`);
    current.db = { ...current.db, series: installed.series };
    current.dbInstalled = { ...installed, at: Date.now() };
    this.store.save();
    log.system(`✔ ${label} ${installed.version} prêt — port ${app.port}`);
  }

  // anciennes versions du programme que plus aucune base n'utilise (ni n'exécute encore)
  async pruneDbRuntimes() {
    const used = new Set(this.apps.filter((a) => isDatabase(a.type) && a.dbInstalled).map((a) => runtimeName(a.dbInstalled.engine, a.dbInstalled.version)));
    for (const rt of this.runtime.values()) if (rt.child && rt.dbHome) used.add(rt.dbHome);
    await pruneRuntimes(this.runtimeDir, used);
  }

  // Avant chaque démarrage : dossier privé, my.cnf, fichier d'initialisation (MySQL, MariaDB), IPv6 local disponible
  async prepareDb(app) {
    const priv = await privateDir(this.config.dataDir, app.id);
    this.rt(app.id).ipv6 = await hasIpv6Loopback();
    if (isSqlDb(app.type)) {
      await writeMyCnf(this.dir(app), app.type);
      await writeInitSql(priv, sqlInitText(app.type, { rootPassword: app.dbSecret, adminPassword: app.db.password }));
    }
    return priv;
  }

  dbLaunch(app) {
    const opts = { runtimeDir: this.runtimeDir, installed: app.dbInstalled, dir: this.dir(app), port: app.port, db: app.db, ipv6: Boolean(this.rt(app.id).ipv6) };
    if (app.type === 'mongodb') return mongoLaunch(opts);
    const privDir = this.dbPrivDir(app);
    return mysqlLaunch({ ...opts, privDir, socket: mysqlSocket(privDir, app.id) });
  }

  // MongoDB démarré : compte interne du panel et compte « admin » (mot de passe du panel)
  async mongoAccounts(app, child) {
    const log = this.logsFor(app.id);
    const rt = this.rt(app.id);
    try {
      const result = await ensureMongoUsers({
        port: app.port,
        internalPassword: app.dbSecret,
        adminPassword: app.db.password,
        alive: () => rt.child === child && !rt.stopping,
        log,
      });
      if (result === 'created') log.system(`✔ Compte « ${DB_ADMIN_USER} » créé : identifiants dans l’onglet Connexion`);
      else if (result === 'updated') log.system(`✔ Mot de passe du compte « ${DB_ADMIN_USER} » mis à jour`);
      else if (result === 'ok') log.system(`✔ Base prête (compte « ${DB_ADMIN_USER} »)`);
    } catch (err) {
      if (rt.child === child) log.system(`✖ Comptes de la base : ${err.message}`);
    }
  }

  // Onglet Connexion : adresse, compte, mot de passe et bases existantes (si la base tourne)
  async databaseInfo(id) {
    const app = this.get(id);
    if (!isDatabase(app.type)) throw new HttpError(400, 'Cette application n’est pas une base de données');
    const rt = this.rt(id);
    const info = {
      engine: app.type,
      version: app.dbInstalled?.version || null,
      port: app.port,
      access: app.db.access,
      user: DB_ADMIN_USER,
      password: app.db.password,
      // accès « réseau local » : adresse de la machine sur le réseau (première IPv4 hors boucle locale)
      lanIp: app.db.access === 'lan' ? Object.values(os.networkInterfaces()).flat().find((a) => a && !a.internal && a.family === 'IPv4')?.address || null : null,
      running: rt.status === 'running' && Boolean(rt.child),
      databases: null,
      error: null,
    };
    if (info.running) {
      try {
        info.databases = await this.listDatabases(app);
      } catch (err) {
        // juste démarrée : elle n'accepte pas encore les connexions
        if (Date.now() - rt.startedAt < 30_000) info.starting = true;
        else info.error = err.message;
      }
    }
    return info;
  }

  listDatabases(app) {
    if (app.type === 'mongodb') return mongoDatabases({ port: app.port, internalPassword: app.dbSecret });
    const privDir = this.dbPrivDir(app);
    return mysqlDatabases({ runtimeDir: this.runtimeDir, installed: app.dbInstalled, privDir, socket: mysqlSocket(privDir, app.id), rootPassword: app.dbSecret });
  }

  // Nouvelle base MySQL / MariaDB (MongoDB : une base se crée d'elle-même à la première écriture)
  async createDatabase(id, name) {
    const app = this.get(id);
    if (!isSqlDb(app.type)) throw new HttpError(400, 'Seules MySQL et MariaDB ont besoin de créer leurs bases : MongoDB les crée à la première écriture');
    if (!this.rt(id).child) throw new HttpError(409, 'Démarrez la base d’abord');
    const privDir = this.dbPrivDir(app);
    try {
      await mysqlCreateDatabase({ runtimeDir: this.runtimeDir, installed: app.dbInstalled, privDir, socket: mysqlSocket(privDir, app.id), rootPassword: app.dbSecret }, String(name || '').trim());
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, err.message.includes('database exists') ? `La base « ${name} » existe déjà` : err.message);
    }
    this.logsFor(id).system(`Base « ${name} » créée`);
    return this.databaseInfo(id);
  }

  // Nouveau mot de passe pour « admin » : appliqué tout de suite (redémarrage pour MySQL / MariaDB, compte modifié pour
  // MongoDB)
  async newDatabasePassword(id) {
    const app = this.get(id);
    if (!isDatabase(app.type)) throw new HttpError(400, 'Cette application n’est pas une base de données');
    app.db = { ...app.db, password: newPassword() };
    this.store.save();
    const rt = this.rt(id);
    const log = this.logsFor(id);
    log.system(`Nouveau mot de passe pour « ${DB_ADMIN_USER} » : pensez à le changer dans les applications qui utilisent la base`);
    if (rt.child && !rt.busy) {
      if (app.type === 'mongodb') {
        await ensureMongoUsers({ port: app.port, internalPassword: app.dbSecret, adminPassword: app.db.password, timeout: 10_000 }).catch((err) => log.system(`✖ ${err.message}`));
      } else {
        await this.restart(id);
      }
    }
    return this.databaseInfo(id);
  }

  async install(app, log, explicit) {
    if (!app.installCommand) {
      if (explicit) log.system('Aucune commande d’installation configurée');
      return;
    }
    if (isPython(app)) return this.pyInstall(app, log);
    if (!existsSync(path.join(this.dir(app), 'package.json'))) {
      log.system('Pas de package.json : installation des dépendances ignorée');
      return;
    }
    log.system(`$ ${app.installCommand}`);
    const env = this.appEnv(app, { npm_config_fund: 'false', npm_config_audit: 'false' });
    await runShell(app.installCommand, this.taskOptions(app, log, 'Installation', env));
  }

  // Bot Python : environnement virtuel (.venv) créé au besoin, puis la commande d'installation (pip de ce .venv)
  async pyInstall(app, log) {
    const dir = this.dir(app);
    if (/requirements\.txt/.test(app.installCommand) && !existsSync(path.join(dir, 'requirements.txt'))) {
      log.system('Pas de requirements.txt : installation des dépendances ignorée');
      return;
    }
    await ensureVenv(dir, baseEnv(), this.taskOptions(app, log, 'Environnement virtuel', baseEnv()));
    log.system(`$ ${app.installCommand}`);
    await runShell(app.installCommand, this.taskOptions(app, log, 'Installation', this.appEnv(app)));
  }

  async build(app, log, explicit) {
    if (!app.buildCommand) {
      if (explicit) log.system('Aucune commande de build configurée');
      return;
    }
    if (this.packageManagerWithoutPackage(app, app.buildCommand)) {
      log.system(`Pas de package.json : build « ${app.buildCommand} » ignoré`);
      return;
    }
    log.system(`$ ${app.buildCommand}`);
    await runShell(app.buildCommand, this.taskOptions(app, log, 'Build', this.appEnv(app)));
  }

  async importArchive(id, archive, filename, { clean = false } = {}) {
    const app = this.get(id);
    // fichiers d'une base : écrits par son serveur seulement (une copie par-dessus les abîmerait)
    if (isDatabase(app.type)) throw new HttpError(400, 'Une base de données ne s’importe pas par archive : utilisez ses propres outils (mongorestore, import SQL)');
    const rt = this.rt(id);
    this.assertIdle(rt);
    this.assertStorage(app);
    const lower = filename.toLowerCase();
    let command;
    let args;
    const out = await mkdtemp(path.join(this.config.tmpDir, 'extract-'));
    if (lower.endsWith('.zip')) {
      command = 'unzip';
      args = ['-q', '-o', archive, '-d', out];
    } else if (/\.(tar|tar\.gz|tgz|tar\.xz|tar\.bz2)$/.test(lower)) {
      command = 'tar';
      args = ['-xf', archive, '-C', out, '--no-same-owner'];
    } else {
      await rm(out, { recursive: true, force: true });
      throw new HttpError(400, 'Format non supporté (.zip, .tar, .tar.gz, .tgz)');
    }

    rt.busy = 'archive';
    const log = this.logsFor(id);
    try {
      log.system(`Extraction de ${filename}…`);
      await runCommand(command, args, { cwd: out, env: baseEnv(), log, label: 'Extraction', timeout: 10 * 60 * 1000 });
      await rm(path.join(out, '__MACOSX'), { recursive: true, force: true });
      // Une archive qui contient un seul dossier (cas des ZIP GitHub) : on prend son contenu.
      let src = out;
      const entries = await readdir(out);
      if (entries.length === 1 && (await stat(path.join(out, entries[0]))).isDirectory()) src = path.join(out, entries[0]);
      const dest = this.dir(app);
      await mkdir(dest, { recursive: true });
      if (clean) {
        for (const name of await readdir(dest)) await rm(path.join(dest, name), { recursive: true, force: true });
      }
      await cp(src, dest, { recursive: true, force: true, verbatimSymlinks: true });
      log.system('✔ Archive importée');
    } catch (err) {
      log.system(`✖ ${err.message}`);
      throw err;
    } finally {
      rt.busy = null;
      await rm(out, { recursive: true, force: true });
      setImmediate(() => this.runQueuedDeploy(id));
    }
  }

  async sampleStats() {
    const running = [...this.runtime.values()].filter((rt) => rt.child?.pid);
    if (!running.length) return;
    const groups = await sampleProcessGroups(new Set(running.map((rt) => rt.child.pid)));
    if (!groups) return;
    const now = Date.now();
    for (const rt of running) {
      const pid = rt.child?.pid;
      const sample = pid && groups.get(pid);
      if (!sample) continue;
      rt.memory = sample.rss;
      if (rt.prevTicks?.pid === pid) {
        const dt = (now - rt.prevTicks.at) / 1000;
        rt.cpu = dt > 0 ? Math.max(0, ((sample.ticks - rt.prevTicks.ticks) / CLK_TCK / dt) * 100) : rt.cpu;
      }
      rt.prevTicks = { pid, ticks: sample.ticks, at: now };
    }
  }

  // Au démarrage du panel : relance les apps qui tournaient avant (en les espaçant un peu).
  /**
   * Lancement des applications au démarrage du panel.
   * - démarrage de la machine : on lance les apps dont l'option « Démarrer avec la machine » est active ;
   * - simple redémarrage du panel (mise à jour…) : on remet chaque app dans l'état où elle était.
   */
  async bootstrap({ systemBoot = false } = {}) {
    await this.ensureExtraPorts();
    for (const app of this.apps) {
      if (this.shuttingDown) return;
      const start = systemBoot ? app.startOnBoot !== false : app.desired === 'running';
      const wanted = start ? 'running' : 'stopped';
      if (app.desired !== wanted) {
        app.desired = wanted;
        this.store.save();
      }
      if (!start) {
        await this.reapStrays(app).catch(() => {});
        continue;
      }
      this.logsFor(app.id).system(systemBoot ? 'Démarrage automatique avec la machine' : 'Démarrage automatique avec le panel');
      await this.launch(app).catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    clearInterval(this.statsTimer);
    clearInterval(this.storageTimer);
    for (const rt of this.runtime.values()) {
      clearTimeout(rt.restartTimer);
      if (rt.taskChild) killGroup(rt.taskChild.pid, 'SIGTERM');
    }
    await Promise.all(this.apps.filter((app) => this.rt(app.id).child).map((app) => this.terminate(app)));
    for (const log of this.logs.values()) log.close();
  }
}
