import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { HttpError } from '../http/util.js';
import { download } from './minecraft.js';
import { baseEnv, runCommand } from './process.js';
import { MongoWire, isAuthError } from './mongo-wire.js';

// Bases de données : MongoDB (sites, bots), MySQL et MariaDB (serveurs FiveM : oxmysql, txAdmin). Chaque base est une
// application du panel avec son propre serveur, son port et son dossier de données ; le programme (mongod, mysqld,
// mariadbd) est téléchargé une fois par version dans data/runtime (binaires officiels, sans droits root) et partagé.
// Comptes : « admin » pour les applications (mot de passe affiché dans l'onglet Connexion) et un compte interne du
// panel, jamais affiché (MongoDB : « astrapanel », MySQL et MariaDB : « root » par le socket local).

const execFileAsync = promisify(execFile);
export const DB_TYPES = ['mongodb', 'mysql', 'mariadb'];
export const isDatabase = (type) => DB_TYPES.includes(type);
// MySQL et MariaDB : même famille (SQL, port 3306, client mysql, mêmes chaînes de connexion)
export const isSqlDb = (type) => type === 'mysql' || type === 'mariadb';
export const DB_LABELS = { mongodb: 'MongoDB', mysql: 'MySQL', mariadb: 'MariaDB' };
export const DB_PORTS = { mongodb: 27017, mysql: 3306, mariadb: 3306 };
export const DB_ACCESS = { local: 'Cette machine', lan: 'Réseau local' };
export const DB_ADMIN_USER = 'admin';
export const MONGO_INTERNAL_USER = 'astrapanel';
export const DB_DEFAULTS = { series: 'latest', access: 'local', cacheMb: 256 };
export const DATA_DIR = 'data';
export const CACHE_MIN = 128;
const HEADERS = { 'User-Agent': 'AstraPanel (https://github.com/rizaky-myapps/AstraPanel)' };
const SQL_SCHEMAS = ['mysql', 'information_schema', 'performance_schema', 'sys'];
const SYSTEM_SCHEMAS = { mongodb: ['admin', 'config', 'local'], mysql: SQL_SCHEMAS, mariadb: SQL_SCHEMAS };
// Sources faites pour les programmes (le site dev.mysql.com les refuse) : liste des versions de MongoDB ; dépôt apt
// officiel de MySQL (séries LTS et dernière version de chacune) et son CDN (archives « Linux - Generic » et leur MD5) ;
// API de téléchargement de MariaDB (versions, archives, empreintes)
const api = () => ({
  mongodb: process.env.ASTRA_MONGODB_VERSIONS || 'https://downloads.mongodb.org/current.json',
  mysqlRepo: (process.env.ASTRA_MYSQL_REPO || 'https://repo.mysql.com/apt/debian/dists/trixie').replace(/\/$/, ''),
  mysqlCdn: (process.env.ASTRA_MYSQL_CDN || 'https://cdn.mysql.com/Downloads').replace(/\/$/, ''),
  mariadb: (process.env.ASTRA_MARIADB_API || 'https://downloads.mariadb.org/rest-api/mariadb').replace(/\/$/, ''),
});

// Mot de passe aléatoire sans caractère à échapper (URL de connexion, SQL)
export const newPassword = () => crypto.randomBytes(18).toString('base64url');

export function cleanDatabase(input = {}, current = DB_DEFAULTS, { creating = false } = {}) {
  const db = { ...DB_DEFAULTS, ...current };
  if (creating && 'series' in input) {
    const s = String(input.series || 'latest').trim();
    if (s !== 'latest' && !/^\d{1,3}\.\d{1,3}$/.test(s)) throw new HttpError(400, 'Version de la base invalide');
    db.series = s;
  }
  if ('access' in input) {
    if (!DB_ACCESS[input.access]) throw new HttpError(400, 'Accès inconnu (local ou lan)');
    db.access = input.access;
  }
  if ('cacheMb' in input) {
    const n = Number(input.cacheMb);
    const max = Math.floor(os.totalmem() / 1048576);
    if (!Number.isInteger(n) || n < CACHE_MIN || n > max) throw new HttpError(400, `Mémoire cache invalide : ${CACHE_MIN} Mo à ${max} Mo (mémoire de la machine)`);
    db.cacheMb = n;
  }
  return db;
}

// ---- Machine : système, processeur -------------------------------------------------------------------------
const ARCH = { x64: 'x86_64', arm64: 'aarch64' }[process.arch] || null;

function osRelease() {
  try {
    const text = readFileSync(process.env.ASTRA_OS_RELEASE || '/etc/os-release', 'utf8');
    return Object.fromEntries(text.split('\n').map((l) => /^([A-Z_]+)=(.*)$/.exec(l.trim())).filter(Boolean).map((m) => [m[1], m[2].replace(/^"|"$/g, '')]));
  } catch {
    return {};
  }
}

// Cibles MongoDB possibles pour ce système, de la plus proche à la plus large (binaires compilés par distribution)
export function mongoTargets(info = osRelease()) {
  const ids = [info.ID, ...(info.ID_LIKE || '').split(/\s+/)].filter(Boolean).map((s) => s.toLowerCase());
  const [major = 0, minor = 0] = String(info.VERSION_ID || '').split('.').map(Number);
  const ubuntu = [2604, 2404, 2204, 2004, 1804];
  const below = (n) => ubuntu.filter((u) => u <= n).map((u) => `ubuntu${u}`);
  if (ids[0] === 'ubuntu') return below(major * 100 + minor);
  if (ids.includes('debian') || ids.includes('raspbian')) {
    const debian = [`debian${major}`, ...[13, 12, 11, 10].filter((d) => d < major).map((d) => `debian${d}`)];
    // MongoDB n'a pas de version Debian pour ARM : la version Ubuntu de même époque (bibliothèque C proche)
    const twin = { 13: 2404, 12: 2204, 11: 2004, 10: 1804 }[major] || (major > 13 ? 2404 : 2004);
    return [...debian, ...below(twin)];
  }
  if (ids.some((i) => ['rhel', 'centos', 'rocky', 'almalinux', 'ol', 'fedora'].includes(i))) {
    const m = ids.includes('fedora') ? (major >= 40 ? 10 : 9) : major;
    return [`rhel${m}${minor}`, `rhel${m}3`, `rhel${m}0`, `rhel${m}`, `rhel${m - 1}0`, `rhel${m - 1}`];
  }
  if (ids.includes('amzn')) return major >= 2023 ? ['amazon2023'] : ['amazon2'];
  return below(2204);
}

function cpuFeatures() {
  try {
    const text = readFileSync(process.env.ASTRA_CPUINFO || '/proc/cpuinfo', 'utf8');
    return new Set((/^(?:flags|Features)\s*:\s*(.*)$/m.exec(text)?.[1] || '').split(/\s+/));
  } catch {
    return new Set();
  }
}

// MongoDB 5 et plus : AVX (x86-64) ou ARMv8.2 (Raspberry Pi 5 ; pas le Pi 4)
export function mongoCpuOk(major, features = cpuFeatures()) {
  if (major < 5) return true;
  if (ARCH === 'x86_64') return features.has('avx');
  if (ARCH === 'aarch64') return features.has('atomics');
  return false;
}

const glibc = () => process.report?.getReport?.().header?.glibcVersionRuntime || null;
const versionCmp = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
};

// ---- Versions disponibles ----------------------------------------------------------------------------------
const cache = new Map(); // moteur -> { at, data }
const CACHE_FOR = 3600_000;

async function fetchText(url, signal) {
  const res = await fetch(url, { headers: HEADERS, signal: signal || AbortSignal.timeout(20_000) });
  if (!res.ok) throw Object.assign(new Error(`${new URL(url).host} a répondu ${res.status}`), { status: res.status });
  return res.text();
}

// MongoDB : une version par série (9.0, 8.0…), téléchargeable pour ce système et ce processeur
async function mongoReleases(signal) {
  const data = JSON.parse(await fetchText(api().mongodb, signal));
  const targets = mongoTargets();
  const features = cpuFeatures();
  const out = [];
  for (const v of data.versions || []) {
    if (!v.production_release || !/^\d+\.\d+\.\d+$/.test(v.version)) continue;
    const series = v.version.split('.').slice(0, 2).join('.');
    if (!mongoCpuOk(Number(series.split('.')[0]), features)) continue;
    const downloads = (v.downloads || []).filter((d) => d.arch === ARCH && d.edition === 'targeted' && d.archive?.url);
    const file = targets.map((t) => downloads.find((d) => d.target === t)).find(Boolean);
    if (!file || out.some((r) => r.series === series)) continue;
    out.push({ series, version: v.version, url: file.archive.url, sha256: file.archive.sha256 || null, target: file.target });
  }
  return out.sort((a, b) => versionCmp(b.version, a.version));
}

// MySQL : séries LTS (8.4, 9.7…) du dépôt apt officiel (composants « mysql-X.Y-lts »), avec la dernière version de
// chacune (paquet du serveur). Les archives « Linux - Generic » sortent en même temps que les paquets.
async function mysqlSeries(signal) {
  const { mysqlRepo } = api();
  const release = await fetchText(`${mysqlRepo}/Release`, signal);
  const components = /^Components:(.*)$/m.exec(release)?.[1] || '';
  const series = [...new Set([...components.matchAll(/(?:^|\s)mysql-(\d+\.\d+)-lts(?=\s|$)/g)].map((m) => m[1]))];
  const out = await Promise.all(
    series.map(async (s) => {
      const version = mysqlPackageVersion(await fetchText(`${mysqlRepo}/mysql-${s}-lts/binary-amd64/Packages`, signal));
      return version?.startsWith(`${s}.`) ? { series: s, version } : null;
    }),
  );
  return out.filter(Boolean).sort((a, b) => versionCmp(b.series, a.series));
}

// Version du serveur dans un index « Packages » du dépôt apt (« Version: 8.4.13.1-1debian13 » → 8.4.13.1)
export function mysqlPackageVersion(text) {
  const versions = String(text)
    .split(/\n\s*\n/)
    .filter((p) => /^Package: mysql-community-server-core$/m.test(p))
    .map((p) => /^Version: (?:\d+:)?(\d+(?:\.\d+)+)-/m.exec(p)?.[1])
    .filter(Boolean);
  return versions.sort(versionCmp).pop() || null;
}

// Archives « Linux - Generic » possibles pour cette version, de la préférée à la plus large : version minimale (sans
// débogage) puis complète ; glibc 2.28 puis 2.17 (systèmes plus anciens)
export function mysqlArchiveNames(version, arch = ARCH, libc = glibc()) {
  const out = [];
  for (const g of ['2.28', '2.17']) {
    if (libc && versionCmp(libc, g) < 0) continue;
    for (const minimal of [true, false]) out.push(`mysql-${version}-linux-glibc${g}-${arch}${minimal ? '-minimal' : ''}.tar.xz`);
  }
  return out;
}

// MariaDB : séries LTS (11.4, 11.8, 12.3…) de l'API officielle, avec l'archive Linux de leur dernière version pour ce
// processeur (MariaDB n'en publie que pour les PC x86-64)
async function mariadbReleases(signal) {
  const base = api().mariadb;
  const majors = JSON.parse(await fetchText(`${base}/`, signal)).major_releases || [];
  const lts = majors.filter((m) => m.release_status === 'Stable' && /long term/i.test(m.release_support_type || '') && /^\d+\.\d+$/.test(m.release_id));
  const out = await Promise.all(lts.map(async (m) => mariadbArchive(m.release_id, JSON.parse(await fetchText(`${base}/${m.release_id}/latest/`, signal)))));
  return out.filter(Boolean).sort((a, b) => versionCmp(b.version, a.version));
}

// Archive d'une version (réponse de …/<série>/latest/) : sans systemd si elle existe, sinon « linux-systemd »
export function mariadbArchive(series, data, arch = ARCH) {
  for (const [version, release] of Object.entries(data?.releases || {})) {
    if (!/^\d+\.\d+\.\d+$/.test(version) || !version.startsWith(`${series}.`)) continue;
    const files = (release.files || []).filter((f) => f.os === 'Linux' && f.cpu === arch && f.file_download_url);
    const named = (kind) => files.find((f) => f.file_name === `mariadb-${version}-linux-${kind}${arch}.tar.gz`);
    const f = named('') || named('systemd-');
    if (!f) continue;
    // lien de l'API en http : la même adresse en https (redirige vers un miroir)
    const url = f.file_download_url.replace(/^http:\/\/downloads\.mariadb\.org\//, 'https://downloads.mariadb.org/');
    return { series, version, url, sha256: f.checksum?.sha256sum || null, file: f.file_name };
  }
  return null;
}

export async function listSeries(engine) {
  if (!isDatabase(engine)) throw new HttpError(400, 'Base de données inconnue');
  const hit = cache.get(engine);
  if (hit && Date.now() - hit.at < CACHE_FOR) return hit.data;
  let data;
  try {
    if (engine === 'mysql') data = await mysqlSeries();
    else data = (engine === 'mongodb' ? await mongoReleases() : await mariadbReleases()).map(({ series, version }) => ({ series, version }));
  } catch (err) {
    // 503 et non 502 : Cloudflare (tunnel) remplace les réponses 502 par sa propre page, sans le message
    throw new HttpError(503, `Liste des versions de ${DB_LABELS[engine]} indisponible : ${err.message}`);
  }
  if (!data.length) {
    let why = '';
    if (engine === 'mongodb' && !mongoCpuOk(5)) why = ' : MongoDB 5 et plus demande un processeur avec AVX (PC) ou ARMv8.2 (Raspberry Pi 5)';
    if (engine === 'mariadb' && ARCH !== 'x86_64') why = ' : MariaDB ne publie ses archives Linux que pour les PC (x86-64) ; choisissez MySQL';
    throw new HttpError(400, `Aucune version de ${DB_LABELS[engine]} pour cette machine${why}`);
  }
  cache.set(engine, { at: Date.now(), data });
  return data;
}

// Fichier à télécharger pour une série : { series, version, url, sha256 | md5, file, label }
export async function resolveRelease(engine, series = 'latest', signal) {
  if (!ARCH) throw new Error(`processeur ${process.arch} non pris en charge (x86-64 ou ARM 64 bits)`);
  if (engine === 'mongodb') {
    const releases = await mongoReleases(signal);
    const r = series === 'latest' ? releases[0] : releases.find((x) => x.series === series);
    if (!r) throw new Error(series === 'latest' ? 'aucune version de MongoDB pour cette machine' : `MongoDB ${series} n’existe pas pour cette machine`);
    return { ...r, file: path.basename(new URL(r.url).pathname), label: `MongoDB ${r.version}` };
  }
  if (engine === 'mariadb') {
    const releases = await mariadbReleases(signal);
    const r = series === 'latest' ? releases[0] : releases.find((x) => x.series === series);
    if (!r) {
      if (ARCH !== 'x86_64') throw new Error('MariaDB ne publie ses archives Linux que pour les PC (x86-64)');
      throw new Error(series === 'latest' ? 'aucune version LTS de MariaDB trouvée' : `MariaDB ${series} n’est plus proposée (versions LTS : ${releases.map((x) => x.series).join(', ') || 'aucune'})`);
    }
    return { ...r, label: `MariaDB ${r.version}` };
  }
  const list = await mysqlSeries(signal);
  const r = series === 'latest' ? list[0] : list.find((x) => x.series === series);
  if (!r) throw new Error(series === 'latest' ? 'aucune version LTS de MySQL trouvée' : `MySQL ${series} n’est plus proposé (versions LTS : ${list.map((x) => x.series).join(', ') || 'aucune'})`);
  // première archive publiée pour ce processeur et ce système : son fichier .md5 existe sur le CDN
  for (const file of mysqlArchiveNames(r.version)) {
    const url = `${api().mysqlCdn}/MySQL-${r.series}/${file}`;
    let text;
    try {
      text = await fetchText(`${url}.md5`, signal);
    } catch (err) {
      if (err.status === 404 || err.status === 403) continue;
      throw err;
    }
    const m = /^([0-9a-f]{32})\s+\*?(\S+)/im.exec(text);
    if (m && m[2] === file) return { series: r.series, version: r.version, url, md5: m[1].toLowerCase(), file, label: `MySQL ${r.version}` };
  }
  throw new Error(`pas d’archive de MySQL ${r.version} pour ce système (processeur ${ARCH}${glibc() ? `, glibc ${glibc()}` : ''})`);
}

// ---- Programme partagé (data/runtime/<moteur>-<version>) -----------------------------------------------------
export const runtimeName = (engine, version) => `${engine}-${version}`;
export const daemonName = (engine) => ({ mongodb: 'mongod', mysql: 'mysqld', mariadb: 'mariadbd' })[engine];
export const daemonBin = (runtimeDir, installed) => path.join(runtimeDir, installed.home, 'bin', daemonName(installed.engine));
// client en ligne de commande, pour les requêtes du panel (MySQL, MariaDB)
const clientName = (engine) => (engine === 'mariadb' ? 'mariadb' : 'mysql');
export const clientBin = (runtimeDir, installed) => path.join(runtimeDir, installed.home, 'bin', clientName(installed.engine));
export const libsDir = (runtimeDir) => path.join(runtimeDir, 'libs');
// bibliothèques récupérées par le panel (libaio…) : avant celles du système
export const dbEnv = (runtimeDir, extra = {}) => ({ ...baseEnv(), LD_LIBRARY_PATH: libsDir(runtimeDir), ...extra });

const installing = new Map();
export function ensureServer(runtimeDir, engine, release, opts = {}) {
  const name = runtimeName(engine, release.version);
  if (!installing.has(name)) {
    installing.set(
      name,
      installServer(runtimeDir, engine, release, opts).finally(() => installing.delete(name)),
    );
  } else opts.log?.system(`${release.label} : installation déjà en cours pour une autre base, attente…`);
  return installing.get(name);
}

async function installServer(runtimeDir, engine, release, { log, signal, onSpawn } = {}) {
  const name = runtimeName(engine, release.version);
  const home = path.join(runtimeDir, name);
  const bin = path.join(home, 'bin', daemonName(engine));
  if (existsSync(bin)) log?.system(`${release.label} déjà installé`);
  else {
    await mkdir(runtimeDir, { recursive: true });
    const archive = path.join(runtimeDir, release.file);
    log?.system(`Téléchargement de ${release.label}…`);
    await download(release.url, archive, { log, label: release.label, sha256: release.sha256 || null, md5: release.md5 || null, signal });
    log?.system('Extraction…');
    const tmp = `${home}.tmp`;
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });
    // MongoDB : seulement mongod ; MySQL et MariaDB : sans la documentation, les en-têtes, les tests ni les versions de
    // débogage (MariaDB : ni le moteur RocksDB, 250 Mo)
    const skip = ['--exclude=*/docs', '--exclude=*/man', '--exclude=*/include'];
    const args = {
      mongodb: ['-xzf', archive, '-C', tmp, '--strip-components=1', '--wildcards', '*/bin/mongod'],
      mysql: ['-xJf', archive, '-C', tmp, '--strip-components=1', '--exclude=*/mysql-test*', ...skip, '--exclude=*/bin/mysqld-debug', '--exclude=*/lib/plugin/debug'],
      mariadb: ['-xzf', archive, '-C', tmp, '--strip-components=1', '--exclude=*/mariadb-test*', '--exclude=*/sql-bench', ...skip, '--exclude=*/lib/plugin/ha_rocksdb.so'],
    }[engine];
    try {
      await runCommand('tar', args, { cwd: runtimeDir, env: baseEnv(), log, label: 'Extraction', timeout: 20 * 60_000, onSpawn });
      if (!existsSync(path.join(tmp, 'bin', daemonName(engine)))) throw new Error(`archive inattendue (${daemonName(engine)} absent)`);
      await rm(home, { recursive: true, force: true });
      await rename(tmp, home);
    } finally {
      await rm(archive, { force: true });
      await rm(tmp, { recursive: true, force: true });
    }
  }
  const bins = [bin, ...(isSqlDb(engine) ? [path.join(home, 'bin', clientName(engine))] : [])];
  await ensureLibs(runtimeDir, bins, { log, onSpawn });
  return { engine, series: release.series, version: release.version, home: name };
}

// Bibliothèques système manquantes (ldd) que le panel sait récupérer sans droits root : le paquet Debian / Ubuntu est
// téléchargé (apt-get download) puis extrait (dpkg-deb -x) dans data/runtime/libs. Ubuntu 24.04 a renommé libaio.
const LIB_PACKAGES = {
  'libaio.so.1': [['libaio1t64', 'libaio.so.1t64'], ['libaio1', 'libaio.so.1']],
  'libnuma.so.1': [['libnuma1', 'libnuma.so.1']],
  'libtinfo.so.6': [['libtinfo6', 'libtinfo.so.6']],
  'libncurses.so.6': [['libncurses6', 'libncurses.so.6']],
};
const LIB_HINTS = { 'libsystemd.so.0': 'libsystemd0', 'libcurl.so.4': 'libcurl4', 'libssl.so.3': 'libssl3', 'libcrypto.so.3': 'libssl3', 'libssl.so.1.1': 'libssl1.1', 'libcrypto.so.1.1': 'libssl1.1' };

export async function missingLibs(bin, env) {
  try {
    const { stdout } = await execFileAsync('ldd', [bin], { env, timeout: 20_000 });
    return [...stdout.matchAll(/^\s*(\S+)\s+=>\s+not found/gm)].map((m) => m[1]);
  } catch (err) {
    // ldd absent ou binaire illisible : le démarrage dira ce qui manque
    return [...String(err.stdout || '').matchAll(/^\s*(\S+)\s+=>\s+not found/gm)].map((m) => m[1]);
  }
}

function findFile(dir, name) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.name === name && !entry.isDirectory()) return p;
    if (entry.isDirectory()) {
      const found = findFile(p, name);
      if (found) return found;
    }
  }
  return null;
}

async function fetchLib(runtimeDir, soname, { log, onSpawn }) {
  const dir = libsDir(runtimeDir);
  await mkdir(dir, { recursive: true });
  for (const [pkg, file] of LIB_PACKAGES[soname] || []) {
    const tmp = await mkdtemp(path.join(runtimeDir, '.lib-'));
    try {
      // sortie d'apt tue (téléchargement, avertissements), sauf ses erreurs
      const opts = { cwd: tmp, env: baseEnv(), log, label: `Paquet ${pkg}`, timeout: 5 * 60_000, onSpawn, transform: (l) => (/^(E|Err):/.test(l) ? l : null) };
      await runCommand('apt-get', ['download', '-q', pkg], opts);
      const deb = (await readdir(tmp)).find((f) => f.endsWith('.deb'));
      if (!deb) continue;
      await runCommand('dpkg-deb', ['-x', deb, 'x'], opts);
      const found = findFile(path.join(tmp, 'x'), file);
      if (!found) continue;
      await copyFile(await realpath(found), path.join(dir, soname));
      log?.system(`✔ Bibliothèque ${soname} récupérée (paquet ${pkg})`);
      return true;
    } catch {
      // paquet introuvable sous ce nom : le suivant
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  return false;
}

export async function ensureLibs(runtimeDir, bins, { log, onSpawn } = {}) {
  const env = dbEnv(runtimeDir);
  let missing = [...new Set((await Promise.all(bins.map((b) => missingLibs(b, env)))).flat())];
  if (!missing.length) return;
  for (const soname of missing) if (LIB_PACKAGES[soname]) await fetchLib(runtimeDir, soname, { log, onSpawn });
  missing = [...new Set((await Promise.all(bins.map((b) => missingLibs(b, env)))).flat())];
  if (!missing.length) return;
  const pkgs = [...new Set(missing.map((s) => LIB_HINTS[s] || LIB_PACKAGES[s]?.[0]?.[0] || s.replace(/\.so.*$/, '')))];
  throw new Error(`bibliothèque${missing.length > 1 ? 's' : ''} manquante${missing.length > 1 ? 's' : ''} : ${missing.join(', ')}. Installez-la${missing.length > 1 ? 's' : ''} depuis le Shell (Paramètres → Shell) : sudo apt install ${pkgs.join(' ')}`);
}

// Versions du programme qu'aucune base n'utilise plus : supprimées (place disque)
export async function pruneRuntimes(runtimeDir, used) {
  if (installing.size) return; // téléchargement en cours : sa version n'est encore notée nulle part
  let entries = [];
  try {
    entries = await readdir(runtimeDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (/^(mongodb|mysql|mariadb)-\d[\d.]*$/.test(name) && !used.has(name)) await rm(path.join(runtimeDir, name), { recursive: true, force: true }).catch(() => {});
  }
}

// ---- MySQL et MariaDB : dossier de données, réglages, comptes --------------------------------------------------
const MYSQL_PRIVS = 'SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, REFERENCES, INDEX, ALTER, CREATE TEMPORARY TABLES, LOCK TABLES, EXECUTE, CREATE VIEW, SHOW VIEW, CREATE ROUTINE, ALTER ROUTINE, EVENT, TRIGGER';
const sqlString = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const asRoot = () => (process.getuid?.() === 0 ? ['--user=root'] : []);

export const mysqlReady = (dataDir) => existsSync(path.join(dataDir, 'mysql.ibd')) || existsSync(path.join(dataDir, 'mysql'));

// Création du dossier de données (une fois) : root sans mot de passe, fixé au premier démarrage (fichier d'initialisation).
// MySQL : mysqld --initialize-insecure ; MariaDB : son script mariadb-install-db (sans base « test »).
export async function initMysql(runtimeDir, installed, dataDir, { log, onSpawn } = {}) {
  if (mysqlReady(dataDir)) return false;
  const label = DB_LABELS[installed.engine];
  if (existsSync(dataDir) && readdirSync(dataDir).length) throw new Error(`le dossier ${DATA_DIR} de la base n’est pas vide mais ne contient pas de base ${label} : videz-le (onglet Fichiers) puis redéployez`);
  await mkdir(dataDir, { recursive: true });
  log?.system(`Création des fichiers de la base ${label}…`);
  const home = path.join(runtimeDir, installed.home);
  const opts = { cwd: path.dirname(dataDir), env: dbEnv(runtimeDir), log, label: `Initialisation de ${label}`, timeout: 10 * 60_000, onSpawn };
  if (installed.engine === 'mariadb') {
    const args = ['--no-defaults', `--basedir=${home}`, `--datadir=${dataDir}`, '--auth-root-authentication-method=normal', '--skip-test-db', '--skip-name-resolve', ...asRoot()];
    // le script raconte la suite (mot de passe de root, démarrage à la main…) : seules ses erreurs sont gardées
    await runCommand(path.join(home, 'scripts', 'mariadb-install-db'), args, { ...opts, transform: (l) => (/\b(error|fatal|cannot|can't|couldn't|failed)\b/i.test(l) ? formatMariadbLog(l) : null) });
  } else {
    await runCommand(daemonBin(runtimeDir, installed), ['--no-defaults', '--initialize-insecure', `--basedir=${home}`, `--datadir=${dataDir}`, ...asRoot()], { ...opts, transform: formatMysqlLog });
  }
  return true;
}

// Journaux de mysqld rendus lisibles : sans l'horodatage (la console a le sien), le numéro de fil ni le code du message ;
// avertissements attendus ici tus (root sans mot de passe à l'initialisation : fixé au premier démarrage ; certificat
// TLS auto-signé créé par MySQL ; fichier pid dans un dossier temporaire partagé)
const MYSQL_HIDDEN = new Set(['MY-010453', 'MY-010068', 'MY-011810']);
export function formatMysqlLog(line) {
  const m = /^\d{4}-\d\d-\d\dT[\d:.]+Z \d+ \[(System|Warning|ERROR|Note)\] \[(MY-\d+)\] \[[^\]]*\] (.*)$/.exec(line);
  if (!m) return line;
  const [, level, code, text] = m;
  if (MYSQL_HIDDEN.has(code)) return null;
  const msg = text.replace(/\/\S*\/bin\/mysqld\b/g, 'mysqld');
  return level === 'Warning' ? `⚠ ${msg}` : level === 'ERROR' ? `✖ ${msg}` : msg;
}

// Journaux de mariadbd : sans l'horodatage ni le numéro de fil ; des notes (très nombreuses : InnoDB…), seules les
// étapes utiles sont gardées ; avertissements attendus tus (limite de fichiers ouverts du système ; au premier démarrage,
// comptes root « nom de la machine » de l'installation, supprimés juste après par le fichier d'initialisation)
const MARIADB_STEPS = [
  [/^Starting MariaDB (\d+(?:\.\d+)*)/, (m) => `Démarrage de MariaDB ${m[1]}`],
  [/: ready for connections\.$/, () => 'Prêt : en attente de connexions'],
  [/\bNormal shutdown$/, () => 'Signal d’arrêt reçu'],
  [/: Shutdown complete$/, () => 'Arrêt terminé'],
];
const MARIADB_HIDDEN = [/^Could not increase number of max_open_files/, /^Changed limits: /, /^'(user|proxies_priv)' entry '[^']*root@[^']*' ignored in --skip-name-resolve mode\.$/];
export function formatMariadbLog(line) {
  if (/^Version: '[^']*'\s+socket: /.test(line)) return null; // redit « prêt » avec le chemin du socket
  const m = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \d+ \[(Note|Warning|ERROR)\] (.*)$/.exec(line);
  if (!m) return line;
  const [, level, text] = m;
  const msg = text.replace(/\/\S*\/bin\/mariadbd\b/g, 'mariadbd');
  if (level === 'Note') {
    for (const [re, out] of MARIADB_STEPS) {
      const hit = re.exec(msg);
      if (hit) return out(hit);
    }
    return null;
  }
  if (MARIADB_HIDDEN.some((re) => re.test(msg))) return null;
  return level === 'Warning' ? `⚠ ${msg}` : `✖ ${msg}`;
}

// Exécuté à chaque démarrage (--init-file) : le panel garde la main sur root et sur le mot de passe d'admin. admin a
// tous les droits sur les données, sauf les bases système mysql et sys (sinon il pourrait se donner les droits de root).
export function mysqlInitSql({ rootPassword, adminPassword, adminUser = DB_ADMIN_USER }) {
  const admin = `${sqlString(adminUser)}@'%'`;
  return [
    `ALTER USER 'root'@'localhost' IDENTIFIED BY ${sqlString(rootPassword)};`,
    `CREATE USER IF NOT EXISTS ${admin} IDENTIFIED BY ${sqlString(adminPassword)};`,
    `ALTER USER ${admin} IDENTIFIED BY ${sqlString(adminPassword)};`,
    `GRANT ${MYSQL_PRIVS}, SHOW DATABASES ON *.* TO ${admin} WITH GRANT OPTION;`,
    `REVOKE ${MYSQL_PRIVS} ON mysql.* FROM ${admin};`,
    `REVOKE ${MYSQL_PRIVS} ON sys.* FROM ${admin};`,
    '',
  ].join('\n');
}

// MariaDB : pas de « partial revokes ». admin reçoit tous les droits sur les bases par le motif « % », et une ligne au
// nom exact pour mysql et sys (presque aucun droit) : MariaDB retient la ligne la plus précise, pas la somme des deux.
// Les comptes root sans mot de passe créés par l'installation (127.0.0.1, ::1, nom de la machine) sont supprimés.
export function mariadbInitSql({ rootPassword, adminPassword, adminUser = DB_ADMIN_USER }) {
  const admin = `${sqlString(adminUser)}@'%'`;
  return [
    `ALTER USER 'root'@'localhost' IDENTIFIED BY ${sqlString(rootPassword)};`,
    "BEGIN NOT ATOMIC FOR u IN (SELECT user, host FROM mysql.global_priv WHERE (user = 'root' AND host <> 'localhost') OR user = '') DO EXECUTE IMMEDIATE CONCAT('DROP USER ', QUOTE(u.user), '@', QUOTE(u.host)); END FOR; END;",
    `CREATE USER IF NOT EXISTS ${admin} IDENTIFIED BY ${sqlString(adminPassword)};`,
    `ALTER USER ${admin} IDENTIFIED BY ${sqlString(adminPassword)};`,
    `REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${admin};`,
    `GRANT ALL PRIVILEGES ON \`%\`.* TO ${admin};`,
    `GRANT SHOW VIEW ON \`mysql\`.* TO ${admin};`,
    `GRANT SHOW VIEW ON \`sys\`.* TO ${admin};`,
    '',
  ].join('\n');
}

export const sqlInitText = (engine, opts) => (engine === 'mariadb' ? mariadbInitSql(opts) : mysqlInitSql(opts));

const myCnf = (label) => `# Réglages de ${label} pour cette base, lus au démarrage (modifiables).
# Le port, l'adresse d'écoute, les dossiers et la mémoire cache sont réglés par le panel (onglet Paramètres)
# et passent avant ce fichier.
[mysqld]
character-set-server = utf8mb4
max_connections = 200
`;

export async function writeMyCnf(dir, engine = 'mysql') {
  const file = path.join(dir, 'my.cnf');
  if (!existsSync(file)) await writeFile(file, myCnf(DB_LABELS[engine]));
  return file;
}

// Adresses d'écoute : la machine seule (IPv4 et IPv6 si disponible : « localhost » vaut ::1 pour Node.js), ou toutes
let ipv6Loopback = null;
export function hasIpv6Loopback() {
  if (ipv6Loopback !== null) return Promise.resolve(ipv6Loopback);
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve((ipv6Loopback = false)));
    server.listen(0, '::1', () => server.close(() => resolve((ipv6Loopback = true))));
  });
}

// Socket local de MySQL / MariaDB : chemin limité à ~107 caractères
export function mysqlSocket(privDir, id) {
  const p = path.join(privDir, 'mysqld.sock');
  return p.length < 100 ? p : path.join(os.tmpdir(), `astrapanel-${id}.sock`);
}

export function mysqlLaunch({ runtimeDir, installed, dir, privDir, socket, port, db, ipv6 }) {
  const home = path.join(runtimeDir, installed.home);
  const bind = db.access === 'lan' ? '*' : ipv6 ? '127.0.0.1,::1' : '127.0.0.1';
  return {
    command: daemonBin(runtimeDir, installed),
    args: [
      `--defaults-file=${path.join(dir, 'my.cnf')}`,
      `--basedir=${home}`,
      `--datadir=${path.join(dir, DATA_DIR)}`,
      `--port=${port}`,
      `--bind-address=${bind}`,
      `--socket=${socket}`,
      `--pid-file=${path.join(privDir, 'mysqld.pid')}`,
      `--init-file=${path.join(privDir, 'init.sql')}`,
      // MySQL seulement : protocole X (port 33060) coupé ; retraits de droits sur mysql.* et sys.* (compte admin)
      ...(installed.engine === 'mariadb' ? [] : ['--mysqlx=OFF', '--partial-revokes=ON']),
      '--skip-name-resolve=ON',
      `--secure-file-priv=${path.join(privDir, 'fichiers')}`,
      `--innodb-buffer-pool-size=${db.cacheMb}M`,
      ...asRoot(),
    ],
    env: dbEnv(runtimeDir),
  };
}

// Requête SQL en root par le socket local (client mysql / mariadb fourni avec le serveur) : lignes de colonnes
export async function mysqlQuery({ runtimeDir, installed, privDir, socket, rootPassword, sql }) {
  const cnf = path.join(privDir, 'client.cnf');
  await writeFile(cnf, `[client]\nuser=root\npassword="${rootPassword}"\nsocket=${socket}\n`, { mode: 0o600 });
  try {
    const { stdout } = await execFileAsync(clientBin(runtimeDir, installed), [`--defaults-file=${cnf}`, '--batch', '--skip-column-names', '--raw', '-e', sql], { env: dbEnv(runtimeDir), timeout: 20_000 });
    return stdout.split('\n').filter(Boolean).map((l) => l.split('\t'));
  } catch (err) {
    // le client de MariaDB répète la requête fautive avant l'erreur : seule la ligne « ERROR … » compte
    const text = String(err.stderr || err.message).replace(/^(mysql|mariadb): \[Warning\].*\n?/gm, '').trim();
    const msg = text.split('\n').findLast((l) => /^ERROR \d+/.test(l)) || text;
    throw new Error(msg.replace(/^ERROR \d+ \([^)]*\)( at line \d+)?: /, '') || `${DB_LABELS[installed.engine] || 'MySQL'} ne répond pas`);
  } finally {
    await rm(cnf, { force: true });
  }
}

export async function mysqlDatabases(opts) {
  // MySQL garde la taille des tables en cache (24 h par défaut) : relue ici ; MariaDB n'a pas ce réglage
  const fresh = opts.installed.engine === 'mariadb' ? '' : 'SET SESSION information_schema_stats_expiry = 0; ';
  const sql = `${fresh}SELECT s.schema_name, COALESCE(SUM(t.data_length + t.index_length), 0) FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name GROUP BY s.schema_name ORDER BY s.schema_name`;
  return (await mysqlQuery({ ...opts, sql })).filter(([name]) => !SQL_SCHEMAS.includes(name)).map(([name, size]) => ({ name, size: Number(size) || 0 }));
}

export const DB_NAME_RE = /^[A-Za-z0-9_]{1,64}$/;
export async function mysqlCreateDatabase(opts, name) {
  if (!DB_NAME_RE.test(name) || SQL_SCHEMAS.includes(name.toLowerCase())) throw new HttpError(400, 'Nom de base invalide : lettres, chiffres et _ (64 caractères au plus)');
  await mysqlQuery({ ...opts, sql: `CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4` });
}

// ---- MongoDB ---------------------------------------------------------------------------------------------------
export function mongoLaunch({ runtimeDir, installed, dir, port, db, ipv6 }) {
  const bind = db.access === 'lan' ? ['--bind_ip_all', ...(ipv6 ? ['--ipv6'] : [])] : ['--bind_ip', ipv6 ? '127.0.0.1,::1' : '127.0.0.1', ...(ipv6 ? ['--ipv6'] : [])];
  return {
    command: daemonBin(runtimeDir, installed),
    args: [
      '--dbpath',
      path.join(dir, DATA_DIR),
      '--port',
      String(port),
      ...bind,
      '--auth',
      '--nounixsocket',
      '--wiredTigerCacheSizeGB',
      String(Math.max(0.25, Math.round((db.cacheMb / 1024) * 100) / 100)),
    ],
    // conseillé par MongoDB 8 (allocateur mémoire) sur les systèmes récents
    env: dbEnv(runtimeDir, { GLIBC_TUNABLES: 'glibc.pthread.rseq=0' }),
  };
}

// Journaux de mongod (une ligne JSON par message) rendus lisibles dans la console : erreurs et avertissements utiles,
// et quelques étapes (prêt, arrêt) ; le reste (connexions, détails internes) est tu.
const MONGO_STEPS = {
  23015: (a) => `Écoute sur ${a.address || '?'}`,
  23016: (a) => `Prêt : en attente de connexions (port ${a.port})`,
  23377: () => 'Signal d’arrêt reçu',
  4784930: () => 'Arrêt du stockage (écriture des données sur le disque)…',
  8423404: () => 'Arrêt terminé',
  // le compte interne du panel n'existe pas encore au premier démarrage : refus attendu, tu
  5286307: (a) => (a.user === MONGO_INTERNAL_USER ? null : `⚠ Connexion refusée (${a.client || '?'}${a.user ? `, compte « ${a.user} »` : ''}) : mot de passe ou compte incorrect`),
};
// avertissements sans intérêt ici (réglages du système suggérés, paramètres internes renommés)
const MONGO_HIDDEN = new Set([9068900, 8640302, 8718500, 23803, 636300, 22138]);
export function formatMongoLog(line) {
  if (!line.startsWith('{"t":')) return line;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    return line;
  }
  const a = entry.attr && typeof entry.attr === 'object' ? entry.attr : {};
  if (MONGO_STEPS[entry.id]) return MONGO_STEPS[entry.id](a);
  if (MONGO_HIDDEN.has(entry.id) || !['W', 'E', 'F'].includes(entry.s)) return null;
  let detail = '';
  if (a.error) detail = ` : ${typeof a.error === 'object' ? a.error.errmsg || a.error.codeName || JSON.stringify(a.error) : a.error}`;
  else if (Object.keys(a).length) {
    const text = JSON.stringify(a);
    detail = ` ${text.length > 300 ? `${text.slice(0, 299)}…` : text}`;
  }
  return `${entry.s === 'W' ? '⚠' : '✖'} ${entry.msg}${detail}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Attend que mongod accepte les connexions, puis prépare les comptes : le compte interne du panel (créé au premier
// démarrage grâce à l'exception « localhost » de MongoDB : aucun compte encore) et « admin », dont le mot de passe suit
// celui du panel. Retourne 'created' | 'updated' | 'ok'.
export async function ensureMongoUsers({ port, internalPassword, adminPassword, adminUser = DB_ADMIN_USER, alive = () => true, timeout = 90_000, log }) {
  const deadline = Date.now() + timeout;
  let wire;
  for (;;) {
    if (!alive()) return null;
    try {
      wire = await new MongoWire({ port, timeout: 5000 }).connect();
      break;
    } catch {
      if (Date.now() > deadline) throw new Error(`MongoDB ne répond pas sur le port ${port}`);
      await sleep(500);
    }
  }
  try {
    try {
      await wire.auth(MONGO_INTERNAL_USER, internalPassword);
    } catch (err) {
      if (!isAuthError(err)) throw err;
      try {
        await wire.command('admin', { createUser: MONGO_INTERNAL_USER, pwd: internalPassword, roles: [{ role: 'root', db: 'admin' }] });
      } catch {
        throw new Error(`le panel n’a plus accès à cette base (compte « ${MONGO_INTERNAL_USER} » modifié ou supprimé)`);
      }
      log?.system(`Compte interne du panel (« ${MONGO_INTERNAL_USER} ») créé`);
      await wire.auth(MONGO_INTERNAL_USER, internalPassword);
    }
    const info = await wire.command('admin', { usersInfo: { user: adminUser, db: 'admin' } });
    if (!info.users?.length) {
      await wire.command('admin', { createUser: adminUser, pwd: adminPassword, roles: [{ role: 'root', db: 'admin' }] });
      return 'created';
    }
    const check = await new MongoWire({ port, timeout: 5000 }).connect();
    try {
      await check.auth(adminUser, adminPassword);
      return 'ok';
    } catch (err) {
      if (!isAuthError(err)) throw err;
    } finally {
      check.close();
    }
    await wire.command('admin', { updateUser: adminUser, pwd: adminPassword });
    return 'updated';
  } finally {
    wire.close();
  }
}

export async function mongoDatabases({ port, internalPassword }) {
  const wire = await new MongoWire({ port, timeout: 10_000 }).connect();
  try {
    await wire.auth(MONGO_INTERNAL_USER, internalPassword);
    const r = await wire.command('admin', { listDatabases: 1 });
    return (r.databases || [])
      .filter((d) => !SYSTEM_SCHEMAS.mongodb.includes(d.name))
      .map((d) => ({ name: d.name, size: Number(d.sizeOnDisk) || 0 }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    wire.close();
  }
}

// Dossier privé de la base (hors de ses fichiers) : fichier d'initialisation, socket, identifiants du client
export async function privateDir(dataDir, id) {
  const dir = path.join(dataDir, 'databases', id);
  await mkdir(path.join(dir, 'fichiers'), { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  return dir;
}

export async function writeInitSql(privDir, text) {
  const file = path.join(privDir, 'init.sql');
  await writeFile(file, text, { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
  return file;
}
