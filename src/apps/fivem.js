import path from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { HttpError } from '../http/util.js';
import { download } from './minecraft.js';
import { baseEnv, runCommand } from './process.js';

// Serveurs FiveM (GTA V multijoueur) : FXServer, le serveur officiel de Cfx.re, téléchargé par le panel.
// Deux façons de le gérer :
//  - « txadmin » (recommandé) : l'interface web txAdmin, fournie avec FXServer, installe et gère le serveur
//    (recettes ESX / QBCore…, joueurs, redémarrages) ; le panel lui donne son port web et le port du jeu ;
//  - « direct » : FXServer lancé avec server.cfg, préparé par le panel (ressources de base de Cfx.re, clé de licence).
// FXServer n'existe que pour les processeurs x86-64 : pas de FiveM sur Raspberry Pi (ARM).

export const FIVEM_PORT = 30120;
export const TXADMIN_PORT = 40120;
const HEADERS = { 'User-Agent': 'AstraPanel (https://github.com/rizaky-myapps/AstraPanel)' };
const api = () => ({
  versions: process.env.ASTRA_FIVEM_API || 'https://changelogs-live.fivem.net/api/changelog/versions/linux/server',
  serverData: process.env.ASTRA_FIVEM_DATA || 'https://github.com/citizenfx/cfx-server-data/archive/refs/heads/master.tar.gz',
});

export const FIVEM_MODES = {
  txadmin: { label: 'txAdmin', hint: 'recommandé : interface web pour installer et gérer le serveur' },
  direct: { label: 'server.cfg', hint: 'FXServer seul, configuré par fichier' },
};
export const FIVEM_BUILDS = { recommended: 'Recommandée', latest: 'Dernière' };
export const FIVEM_DEFAULTS = { mode: 'txadmin', build: 'recommended', licenseKey: '', hostname: '', maxClients: 48 };
const KEY_RE = /^[A-Za-z0-9_-]{8,200}$/;

// Dossiers dans celui de l'application
export const FX_DIR = 'server'; // FXServer (alpine/, run.sh)
export const DATA_DIR = 'server-data'; // mode direct : server.cfg et resources/
export const TXDATA_DIR = 'txData'; // mode txAdmin : réglages et serveurs de txAdmin

export const fivemSupported = () => process.platform === 'linux' && process.arch === 'x64';

export function cleanFivem(input = {}, current = FIVEM_DEFAULTS) {
  const f = { ...FIVEM_DEFAULTS, ...current };
  if ('mode' in input) {
    if (!FIVEM_MODES[input.mode]) throw new HttpError(400, 'Mode FiveM inconnu (txadmin ou direct)');
    f.mode = input.mode;
  }
  if ('build' in input) {
    if (!FIVEM_BUILDS[input.build]) throw new HttpError(400, 'Version de FXServer inconnue (recommended ou latest)');
    f.build = input.build;
  }
  if ('licenseKey' in input) {
    const key = String(input.licenseKey || '').trim();
    if (key && !KEY_RE.test(key)) throw new HttpError(400, 'Clé de licence invalide : elle commence par cfxk_ (portal.cfx.re)');
    f.licenseKey = key;
  }
  if ('hostname' in input) {
    const name = String(input.hostname || '').trim();
    if (name.length > 100 || /["\n\r\\]/.test(name)) throw new HttpError(400, 'Nom du serveur invalide (100 caractères, sans guillemets)');
    f.hostname = name;
  }
  if ('maxClients' in input) {
    const n = Number(input.maxClients);
    if (!Number.isInteger(n) || n < 1 || n > 2048) throw new HttpError(400, 'Nombre de joueurs invalide (1 à 2048)');
    f.maxClients = n;
  }
  return f;
}

// FXServer à télécharger : { build, url, txadmin }
export async function resolveArtifact(build = 'recommended', signal) {
  const res = await fetch(api().versions, { headers: HEADERS, signal: signal || AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`liste des versions de FXServer indisponible (${res.status})`);
  const data = await res.json();
  const url = data[`${build}_download`];
  if (!url || !/^https:\/\//.test(url)) throw new Error('aucun FXServer à télécharger pour Linux');
  return { build: String(data[build] || ''), url, txadmin: data[`${build}_txadmin`] || null };
}

// Lignes de server.cfg tenues par le panel (port, licence, nom, joueurs) ; le reste du fichier est gardé tel quel
const MANAGED = /^\s*(endpoint_add_tcp|endpoint_add_udp|sv_licenseKey|sv_maxclients|sv_hostname)\b.*$/gim;
export async function writeServerCfg(dir, port, f) {
  const file = path.join(dir, DATA_DIR, 'server.cfg');
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    text = [
      '# server.cfg préparé par AstraPanel (modifiable dans Fichiers ; les lignes du haut sont tenues par le panel)',
      '',
      'ensure mapmanager',
      'ensure chat',
      'ensure spawnmanager',
      'ensure sessionmanager',
      'ensure basic-gamemode',
      'ensure hardcap',
      '',
      'sv_scriptHookAllowed 0',
      'sets tags "default"',
      'sets locale "fr-FR"',
      '',
    ].join('\n');
  }
  const managed = [
    `endpoint_add_tcp "0.0.0.0:${port}"`,
    `endpoint_add_udp "0.0.0.0:${port}"`,
    `sv_hostname "${f.hostname || 'Serveur FiveM'}"`,
    `sv_maxclients ${f.maxClients}`,
    ...(f.licenseKey ? [`sv_licenseKey "${f.licenseKey}"`] : []),
  ];
  text = `${managed.join('\n')}\n${text.replace(MANAGED, '').replace(/^\n+/, '')}`;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

// Téléchargement et extraction de FXServer (et des ressources de base pour le mode direct)
export async function installFivem(dir, f, port, { log, signal, onSpawn, installed = null } = {}) {
  if (!fivemSupported()) throw new Error('FiveM ne fonctionne que sur un processeur x86-64 (PC) : FXServer n’existe pas pour ARM (Raspberry Pi)');
  const artifact = await resolveArtifact(f.build, signal);
  const fx = path.join(dir, FX_DIR);
  const run = path.join(fx, 'run.sh');
  if (installed?.url === artifact.url && existsSync(run)) log?.system(`FXServer ${artifact.build} déjà installé`);
  else {
    const archive = path.join(dir, 'fx.tar.xz');
    log?.system(`Téléchargement de FXServer ${artifact.build}${artifact.txadmin ? ` (txAdmin ${artifact.txadmin})` : ''}…`);
    await download(artifact.url, archive, { log, label: `FXServer ${artifact.build}`, signal });
    log?.system('Extraction…');
    await rm(fx, { recursive: true, force: true });
    await mkdir(fx, { recursive: true });
    try {
      await runCommand('tar', ['-xJf', archive, '-C', fx], { cwd: dir, env: baseEnv(), log, label: 'Extraction', timeout: 10 * 60_000, onSpawn });
    } finally {
      await rm(archive, { force: true });
    }
    if (!existsSync(run)) throw new Error('archive FXServer inattendue (run.sh absent)');
  }
  if (f.mode === 'direct') {
    const resources = path.join(dir, DATA_DIR, 'resources');
    if (!existsSync(resources)) {
      const archive = path.join(dir, 'server-data.tar.gz');
      log?.system('Téléchargement des ressources de base (cfx-server-data)…');
      await download(api().serverData, archive, { log, label: 'Ressources de base', signal });
      await mkdir(path.join(dir, DATA_DIR), { recursive: true });
      try {
        await runCommand('tar', ['-xzf', archive, '-C', path.join(dir, DATA_DIR), '--strip-components=1'], { cwd: dir, env: baseEnv(), log, label: 'Extraction', timeout: 10 * 60_000, onSpawn });
      } finally {
        await rm(archive, { force: true });
      }
    }
    await writeServerCfg(dir, port, f);
    if (!f.licenseKey) log?.system('⚠ Clé de licence manquante : ajoutez-la dans l’onglet Paramètres (portal.cfx.re → Server Registration Keys)');
  } else {
    await mkdir(path.join(dir, TXDATA_DIR), { recursive: true });
  }
  return { build: artifact.build, url: artifact.url, txadmin: artifact.txadmin, at: Date.now() };
}

// Commande de lancement. txAdmin : ports imposés par le panel (jeu et interface web), données dans txData.
export function fivemLaunch(dir, f, port, txAdminPort) {
  const run = path.join(dir, FX_DIR, 'run.sh');
  if (f.mode === 'direct') {
    return { command: '/bin/bash', args: [run, '+exec', 'server.cfg'], cwd: path.join(dir, DATA_DIR), env: {} };
  }
  return {
    command: '/bin/bash',
    args: [run],
    cwd: dir,
    env: {
      TXHOST_DATA_PATH: path.join(dir, TXDATA_DIR),
      TXHOST_TXA_PORT: String(txAdminPort),
      TXHOST_FXS_PORT: String(port),
      TXHOST_MAX_SLOTS: String(f.maxClients),
      TXHOST_PROVIDER_NAME: 'AstraPanel',
      ...(f.licenseKey ? { TXHOST_DEFAULT_CFXKEY: f.licenseKey } : {}),
    },
  };
}
