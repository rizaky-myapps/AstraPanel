// Bots écrits en Python (discord.py, nextcord…) : chaque application a son environnement virtuel (.venv) dans son
// dossier, où pip installe les dépendances de requirements.txt. Debian et Ubuntu interdisent « pip install » hors
// d'un environnement virtuel (PEP 668), et un .venv par application évite que deux bots se gênent.
import path from 'node:path';
import { accessSync, constants, existsSync } from 'node:fs';
import { HttpError } from '../http/util.js';
import { runCommand } from './process.js';

export const LANGS = ['node', 'python'];
export const VENV_DIR = '.venv';
export const PY_START = 'python3 main.py';
export const PY_INSTALL = 'pip install -r requirements.txt';
export const PY_MISSING = 'Installez-le depuis Paramètres → Shell : sudo apt install python3 python3-venv python3-pip';

// Langage d'une application : Python seulement pour un bot qui l'a choisi
export const isPython = (app) => app?.type === 'bot' && app.lang === 'python';

export function cleanLang(value) {
  if (value === undefined || value === null || value === '') return 'node';
  if (!LANGS.includes(value)) throw new HttpError(400, 'Langage inconnu : Node.js ou Python');
  return value;
}

// Programme trouvé dans le PATH donné (sans lancer de shell)
export function which(name, pathVar) {
  for (const dir of String(pathVar || '').split(':')) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // pas ici
    }
  }
  return null;
}

export const venvBin = (dir) => path.join(dir, VENV_DIR, 'bin');
export const hasVenv = (dir) => existsSync(path.join(venvBin(dir), 'python3')) && existsSync(path.join(dir, VENV_DIR, 'pyvenv.cfg'));

// Variables d'un bot Python : son .venv en tête du PATH (python3 et pip sont ceux de l'application), sortie non mise en
// mémoire tampon (les print() arrivent tout de suite dans la console du panel), textes en UTF-8
export function pythonEnv(dir, env) {
  const out = { PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1', ...env };
  out.PATH = `${venvBin(dir)}:${env.PATH || ''}`;
  if (hasVenv(dir)) out.VIRTUAL_ENV = path.join(dir, VENV_DIR);
  return out;
}

// Script lancé par la commande de démarrage (« python3 main.py », « python -u bot.py »…), pour vérifier qu'il existe
export function startScript(command) {
  const m = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*python(?:3(?:\.\d+)?)?\s+(?:-[A-Za-z]+\s+)*([^\s;&|<>]+\.py)(?:\s|$)/.exec(command || '');
  return m ? m[1] : null;
}

// Crée le .venv s'il manque (ou s'il est abîmé : Python mis à jour, dossier copié d'ailleurs…)
export async function ensureVenv(dir, env, options) {
  if (hasVenv(dir)) return false;
  const python = which('python3', env.PATH);
  if (!python) throw new Error(`Python 3 n’est pas installé sur la machine. ${PY_MISSING}`);
  options.log.system(`Création de l’environnement virtuel Python (${VENV_DIR})…`);
  const from = options.log.lines.length;
  try {
    await runCommand(python, ['-m', 'venv', '--clear', VENV_DIR], { ...options, cwd: dir, env, label: 'Environnement virtuel', timeout: 5 * 60 * 1000 });
  } catch (err) {
    const out = options.log.lines.slice(from).map((l) => l.m).join('\n');
    if (/ensurepip|python3(\.\d+)?-venv/i.test(out)) err.message = `${err.message} : le module venv de Python manque. ${PY_MISSING}`;
    throw err;
  }
  return true;
}
