import { HttpError } from './http/util.js';

// Permissions des comptes (Paramètres → Utilisateurs) et des membres d'une application (onglet Utilisateurs).
// Un administrateur a toujours tout ; le créateur d'une application a tous les droits sur elle.

// ---- Droits sur une application (membres) ---------------------------------------------------------------
export const APP_PERMS = {
  console: 'Voir la console',
  control: 'Démarrer et arrêter',
  files: 'Gérer les fichiers',
  env: 'Gérer les variables',
  deploy: 'Déployer',
  settings: 'Modifier les paramètres',
  stats: 'Voir les statistiques',
};
export const fullAppPerms = () => Object.fromEntries(Object.keys(APP_PERMS).map((k) => [k, true]));

// Droit demandé par une route d'application (méthode + motif). PATCH /api/apps/:id dépend des champs envoyés : voir
// fieldsPerm. null : réservé à ceux qui ont accès à l'application, sans droit particulier.
const ROUTE_PERMS = [
  [/^\/api\/apps\/:id\/files/, () => 'files'],
  [/^\/api\/apps\/:id\/(logs|stdin)/, () => 'console'],
  [/^\/api\/apps\/:id\/(start|stop|restart|kill)$/, () => 'control'],
  [/^\/api\/apps\/:id\/(tasks|archive|webhook)/, () => 'deploy'],
  [/^\/api\/apps\/:id\/(metrics|storage-stats)$/, () => 'stats'],
  [/^\/api\/apps\/:id\/ports/, (method) => (method === 'GET' ? null : 'settings')],
  // base de données : identifiants et bases (droit « variables » : ce sont des secrets) ; nouveau mot de passe : réglage
  [/^\/api\/apps\/:id\/database\/password$/, () => 'settings'],
  [/^\/api\/apps\/:id\/database/, () => 'env'],
];
export function routePerm(method, pattern) {
  for (const [re, perm] of ROUTE_PERMS) if (re.test(pattern)) return perm(method);
  return null;
}

// Modification d'une application : variables (env), dépôt Git (deploy), le reste (settings)
export function fieldsPerms(input = {}) {
  const needed = new Set();
  for (const key of Object.keys(input || {})) needed.add(key === 'env' ? 'env' : key === 'git' ? 'deploy' : 'settings');
  return [...needed];
}

// ---- Droits d'un compte (créer des applications, limites…) ---------------------------------------------
export const CREATE_TYPES = ['bot', 'node', 'static', 'minecraft', 'fivem', 'mongodb', 'mysql', 'mariadb'];
// par défaut, comme avant les permissions : tout créer, sans limite, accès SFTP / lecteur réseau, statistiques
export const ACCOUNT_DEFAULTS = { createTypes: CREATE_TYPES, maxApps: 0, maxServers: 0, maxServerRam: 0, maxServerCores: 0, remoteFiles: true, systemStats: true, deleteOwn: false, requireDomain: false };
export const ACCOUNT_LABELS = {
  createTypes: 'Types d’applications qu’il peut créer',
  maxApps: 'Nombre maximum d’applications',
  maxServers: 'Nombre maximum de serveurs de jeu',
  maxServerRam: 'Mémoire maximale par serveur Minecraft (Mo)',
  maxServerCores: 'Cœurs maximum par serveur Minecraft',
  remoteFiles: 'Accès SFTP et lecteur réseau',
  systemStats: 'Voir les statistiques de la machine',
  deleteOwn: 'Supprimer les applications qu’il a créées',
  requireDomain: 'Nom de domaine obligatoire',
};

export function accountPerms(user) {
  if (user?.role === 'admin') return { ...ACCOUNT_DEFAULTS, createTypes: [...CREATE_TYPES, 'nas'], deleteOwn: true, requireDomain: false };
  const p = { ...ACCOUNT_DEFAULTS, ...(user?.perms || {}) };
  p.createTypes = (Array.isArray(p.createTypes) ? p.createTypes : CREATE_TYPES).filter((t) => CREATE_TYPES.includes(t));
  return p;
}

export function cleanAccountPerms(input = {}, current = {}) {
  const p = { ...ACCOUNT_DEFAULTS, ...current };
  if ('createTypes' in input) {
    if (!Array.isArray(input.createTypes) || input.createTypes.some((t) => !CREATE_TYPES.includes(t))) throw new HttpError(400, 'Types d’applications invalides');
    p.createTypes = [...new Set(input.createTypes)];
  }
  for (const key of ['maxApps', 'maxServers', 'maxServerRam', 'maxServerCores']) {
    if (key in input) {
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < 0 || n > 1_000_000) throw new HttpError(400, `${ACCOUNT_LABELS[key]} : nombre entier positif (0 = sans limite)`);
      p[key] = n;
    }
  }
  for (const key of ['remoteFiles', 'systemStats', 'deleteOwn', 'requireDomain']) if (key in input) p[key] = input[key] === true;
  return p;
}
