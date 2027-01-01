import { api, qs, upload } from '../api.js';
import { findApp, isAdmin, onAppsChange, refreshApps, state } from '../state.js';
import { envEditor } from '../env-editor.js';
import { filesTab } from './files.js';
import { renderLineChart } from '../chart.js';
import { newState, renderAnsi } from '../ansi.js';
import { FLAVOR_LABELS, fillVersions, limitPortField, mcFieldsHTML, mcInfo, readMcFields } from '../minecraft-ui.js';
import { FIVEM_MODE_LABELS, fivemFieldsHTML, readFivemFields } from '../fivem-ui.js';
import { commitPendingDomains, domainPickerHTML, mountDomainPicker } from '../domain-picker.js';
import {
  $,
  avatar,
  pageHero,
  DB_ENGINES,
  TYPE_INFO,
  confirmDialog,
  copyText,
  domainUrl,
  filePicker,
  formatBytes,
  formatDate,
  formatDuration,
  formatPercent,
  formatLogTime,
  html,
  icon,
  isDatabase,
  isGame,
  localUrl,
  modal,
  routingWarnings,
  setHTML,
  statusBadge,
  statusOf,
  tip,
  toast,
  toggle,
  typeLabel,
  withBusy,
} from '../ui.js';
import { navigate, refreshRoute } from '../router.js';

// perm : droit nécessaire (onglet masqué sans lui) ; games : serveurs de jeux seulement ; db : bases de données
// seulement (true) ou jamais (false). Un NAS n'a ni console, ni variables, ni déploiement (ses droits les excluent) :
// Fichiers, Paramètres, Utilisateurs, Statistiques. Une base : Connexion (droit « variables ») au lieu de Variables.
const TABS = [
  { id: 'connection', label: 'Connexion', icon: 'key', perm: 'env', db: true },
  { id: 'console', label: 'Console', icon: 'terminal', perm: 'console' },
  { id: 'files', label: 'Fichiers', icon: 'folder', perm: 'files' },
  { id: 'env', label: 'Variables', icon: 'key', perm: 'env', db: false },
  { id: 'deploy', label: 'Déploiement', icon: 'upload', perm: 'deploy' },
  { id: 'settings', label: 'Paramètres', icon: 'sliders' },
  { id: 'ports', label: 'Ports', icon: 'router', games: true },
  { id: 'users', label: 'Utilisateurs', icon: 'users' },
  { id: 'stats', label: 'Statistiques', icon: 'activity', perm: 'stats' },
];
const can = (app, perm) => app.access?.perms?.[perm] !== false;
const tabsFor = (app) => TABS.filter((t) => (!t.perm || can(app, t.perm)) && (!t.games || isGame(app.type)) && (t.db === undefined || t.db === isDatabase(app.type)));

// Dernier onglet ouvert : on le garde en passant d'une application à l'autre (barre latérale, journal…).
const TAB_KEY = 'astra.app-tab';
let lastTab = null;
try {
  lastTab = localStorage.getItem(TAB_KEY);
} catch {
  // stockage indisponible : on retient l'onglet le temps de la session
}
const isTab = (tab) => TABS.some((t) => t.id === tab);

export function renderApp(view, page, id, tab) {
  const app = findApp(id);
  if (!app) {
    setHTML(
      view,
      html`<div class="card empty"><h2>Application introuvable</h2><p>Elle a peut-être été supprimée.</p><a class="btn" href="/home">Retour au tableau de bord</a></div>`,
    );
    return;
  }
  // onglets de cette application (type, droits du compte)
  const tabs = tabsFor(app);
  const has = (t) => tabs.some((x) => x.id === t);
  // lien sans onglet (/apps/<id>) : on ouvre l'onglet utilisé en dernier, et l'adresse l'indique
  if (!tab || !has(tab)) {
    tab = !tab && isTab(lastTab) && has(lastTab) ? lastTab : tabs[0].id;
    history.replaceState(null, '', `/apps/${id}/${tab}`);
  }
  lastTab = tab;
  try {
    localStorage.setItem(TAB_KEY, tab);
  } catch {
    // stockage indisponible
  }

  const root = document.createElement('div');
  view.replaceChildren(root);
  setHTML(
    root,
    html`<a class="back" href="/home">${icon('back')} Tableau de bord</a>
      <div id="app-header"></div>
      <div id="app-busy"></div>
      <nav class="tabs">
        ${tabs.map((t) => html`<a href="/apps/${id}/${t.id}" class="${t.id === tab ? 'active' : ''}">${icon(t.icon)} ${t.label}</a>`)}
      </nav>
      <div id="tab"></div>`,
  );

  const header = $('#app-header', root);
  const busyBox = $('#app-busy', root);
  const update = () => {
    const current = findApp(id);
    if (!current) {
      navigate('/home');
      return;
    }
    renderHeader(header, current);
    renderBusy(busyBox, current);
  };
  update();
  page.onCleanup(onAppsChange(update));

  header.addEventListener('click', (e) => {
    const copy = e.target.closest('[data-copy-address]');
    if (copy) {
      copyText(copy.dataset.copyAddress);
      return;
    }
    const button = e.target.closest('[data-action]');
    if (!button) return;
    const { action } = button.dataset;
    withBusy(button, async () => {
      if (action === 'kill' && !(await confirmDialog('Forcer l’arrêt ?', 'Le processus sera tué immédiatement (SIGKILL), sans lui laisser le temps de s’arrêter proprement.', { danger: true, confirmLabel: 'Forcer l’arrêt' }))) return;
      await api.post(`/apps/${id}/${action}`);
      await refreshApps();
    });
  });
  busyBox.addEventListener('click', (e) => {
    const button = e.target.closest('[data-cancel]');
    if (button) withBusy(button, () => api.post(`/apps/${id}/tasks/cancel`));
  });

  const renderers = { connection: connectionTab, console: consoleTab, stats: app.type === 'nas' ? nasStatsTab : statsTab, files: filesTab, env: envTab, deploy: deployTab, settings: settingsTab, ports: portsTab, users: usersTab };
  renderers[tab]($('#tab', root), page, app);
}

let machineIp = null; // adresse IP de la machine (promesse pendant le chargement)

function renderHeader(el, app) {
  const type = TYPE_INFO[app.type];
  const rt = app.runtime;
  const running = rt.status === 'running';
  const active = running || rt.status === 'restarting' || rt.status === 'stopping';
  const busy = Boolean(rt.busy);
  // indicateurs façon barre d'état, comme sur le tableau de bord
  const pills = [html`<span class="desk-pill">${icon(type.icon)} ${typeLabel(app)}</span>`];
  if (app.type === 'minecraft' && app.mcInstalled) pills.push(html`<span class="desk-pill">${icon('box')} ${app.mcInstalled.flavor === 'forge' ? `Forge ${app.mcInstalled.build} ·` : FLAVOR_LABELS[app.mcInstalled.flavor] || ''} ${app.mcInstalled.version}</span>`);
  if (app.type === 'fivem' && app.fivemInstalled) pills.push(html`<span class="desk-pill">${icon('box')} FXServer ${app.fivemInstalled.build}${app.fivem?.mode === 'txadmin' ? ' · txAdmin' : ''}</span>`);
  if (isDatabase(app.type) && app.dbInstalled) pills.push(html`<span class="desk-pill">${icon('box')} ${DB_ENGINES[app.type]} ${app.dbInstalled.version}</span>`);
  if (isDatabase(app.type)) pills.push(html`<span class="desk-pill">${icon(app.db?.access === 'lan' ? 'router' : 'lock')} ${app.db?.access === 'lan' ? 'réseau local' : 'cette machine'}</span>`);
  if (app.port) pills.push(html`<span class="desk-pill">${icon('link')} port ${app.port}</span>`);
  if (running) {
    pills.push(html`<span class="desk-pill">${icon('clock')} depuis ${formatDuration(Date.now() - rt.startedAt)}</span>`);
    pills.push(html`<span class="desk-pill">${icon('cpu')} CPU ${formatPercent(rt.cpu)}</span>`);
    pills.push(html`<span class="desk-pill">${icon('memory')} RAM ${formatBytes(rt.memory)}</span>`);
    pills.push(html`<span class="desk-pill faint-pill">PID ${rt.pid}</span>`);
  } else if (rt.lastExit) {
    pills.push(html`<span class="desk-pill">${icon('clock')} dernier arrêt ${formatDate(rt.lastExit.at)}</span>`);
  }
  // serveur Minecraft : pas de page web, mais l'adresse à donner aux joueurs (port 25565 : rien à ajouter).
  // Panel ouvert par son nom de domaine (tunnel Cloudflare, qui ne transmet pas Minecraft) : adresse IP de la machine.
  if (isGame(app.type) && !machineIp) {
    machineIp = api
      .get('/system')
      .then((sys) => {
        machineIp = sys.addresses?.[0]?.address || location.hostname;
        refreshApps();
      })
      .catch(() => (machineIp = location.hostname));
  }
  const byIp = /^[\d.]+$|^\[/.test(location.hostname) || location.hostname === 'localhost';
  const host = byIp || typeof machineIp !== 'string' ? location.hostname : machineIp;
  // domaine (enregistrement SRV si le port n'est pas 25565) : les joueurs le tapent tel quel
  // FiveM : pas d'enregistrement SRV, le port s'ajoute s'il n'est pas 30120
  const mcAddress =
    app.type === 'minecraft' && app.port
      ? app.domains[0] || `${host}${app.port === 25565 ? '' : `:${app.port}`}`
      : app.type === 'fivem' && app.port
        ? `${app.domains[0] || host}${app.port === 30120 ? '' : `:${app.port}`}`
        : '';
  const url = isGame(app.type) || isDatabase(app.type) || app.type === 'nas' ? '' : localUrl(app);
  // liens vers le site : pas pour un serveur de jeu (son domaine se copie, il ne s'ouvre pas dans le navigateur)
  const siteDomains = isGame(app.type) ? [] : app.domains;
  // FiveM avec txAdmin : son interface web, sur le premier port attitré (réseau local)
  // txAdmin : son sous-domaine web (HTTPS par le tunnel Cloudflare, sans port visible), jamais une adresse locale
  const txAdmin = app.type === 'fivem' && app.fivem?.mode === 'txadmin' && app.extraPorts?.[0]?.web ? `https://${app.extraPorts[0].web}` : '';
  const control = can(app, 'control') && app.type !== 'nas';

  setHTML(
    el,
    pageHero({
      icon: type.icon,
      tone: app.type,
      title: app.name,
      badge: statusBadge(app),
      meta: pills,
      cls: 'app-hero',
      actions: html`${mcAddress
          ? html`<div class="row app-links"><button class="btn btn-glass btn-sm" data-copy-address="${mcAddress}" title="${app.type === 'fivem' ? 'Adresse à saisir dans FiveM (F8 → connect)' : 'Adresse à saisir dans Minecraft (Multijoueur → Ajouter un serveur)'}">${icon('copy')} ${mcAddress}</button>${txAdmin ? html`<a class="btn btn-glass btn-sm" href="${txAdmin}" target="_blank" rel="noopener" title="Interface web txAdmin : ${txAdmin.slice(8)}">${icon('external')} txAdmin</a>` : ''}</div>`
          : ''}${siteDomains.length || url
          ? html`<div class="row app-links">
              ${siteDomains.map((d) => html`<a class="btn btn-glass btn-sm" href="${domainUrl(d)}" target="_blank" rel="noopener">${icon('globe')} ${d}</a>`)}
              ${url ? html`<a class="btn btn-glass btn-sm" href="${url}" target="_blank" rel="noopener">${icon('external')} Ouvrir</a>` : ''}
            </div>`
          : ''}
        ${control ? html`<div class="row app-controls">
          ${active
            ? html`<button class="btn btn-glass" data-action="stop" ${busy ? 'disabled' : ''}>${icon('stop')} Arrêter</button>`
            : html`<button class="btn btn-success" data-action="start" ${busy ? 'disabled' : ''}>${icon('play')} Démarrer</button>`}
          <button class="btn btn-glass" data-action="restart" ${busy ? 'disabled' : ''}>${icon('restart')} Redémarrer</button>
          ${active ? html`<button class="btn btn-glass btn-icon" data-action="kill" title="Forcer l'arrêt" aria-label="Forcer l'arrêt">${icon('zap')}</button>` : ''}
        </div>` : ''}`,
    }),
  );
}

function renderBusy(el, app) {
  const busy = app.runtime.busy;
  if (!busy && app.runtime.paused) {
    // disque de l'application débranché : en pause jusqu'à son retour
    setHTML(
      el,
      html`<div class="alert warn">${icon('disk')}<div><b>Disque absent</b> (<span class="mono">${app.runtime.paused.root}</span>) : l’application est en pause. Elle reprendra toute seule dès que le disque sera rebranché et monté${app.desired === 'running' ? ' (puis redémarrée)' : ''}. ${isAdmin() ? html`<a href="/storage">Stockage</a>` : ''}</div></div>`,
    );
    return;
  }
  if (!busy) {
    el.textContent = '';
    return;
  }
  const labels = { deploy: 'Déploiement en cours', install: 'Installation des dépendances', build: 'Build en cours', archive: 'Import de l’archive', move: 'Déplacement du dossier' };
  setHTML(
    el,
    html`<div class="alert busy">
      <div class="spinner sm"></div>
      <div>${labels[busy] || 'Tâche en cours'}… suivez la progression dans la console.</div>
      <span class="spacer"></span>
      ${busy !== 'archive' && busy !== 'move' ? html`<button class="btn btn-sm btn-ghost" data-cancel>${icon('x')} Annuler</button>` : ''}
    </div>`,
  );
}

// ---- Connexion d'une base de données -------------------------------------------------------------------
// Identifiants du compte « admin », adresses (cette machine, réseau local), chaînes de connexion prêtes à coller
// dans un .env ou un server.cfg, et bases existantes (création d'une base pour MySQL et MariaDB)
async function connectionTab(el, page, app) {
  const engine = DB_ENGINES[app.type];
  const mongo = app.type === 'mongodb';
  let info = null;
  let reveal = false; // mot de passe affiché en clair
  let timer = null;
  page.onCleanup(() => clearTimeout(timer));

  const load = async () => {
    clearTimeout(timer);
    try {
      info = await api.get(`/apps/${app.id}/database`);
    } catch (err) {
      info = { failed: err.message };
    }
    if (!page.active) return;
    draw();
    // juste démarrée : elle accepte les connexions dans quelques secondes
    if (info.starting) timer = setTimeout(load, 3000);
  };

  // base utilisée dans les exemples : la première existante (MySQL, MariaDB), sinon « fivem » ; MongoDB : « mabase »
  const sampleDb = () => (mongo ? 'mabase' : info.databases?.[0]?.name || 'fivem');
  const uri = (host, password) =>
    mongo
      ? `mongodb://${info.user}:${password}@${host}:${info.port}/${sampleDb()}?authSource=admin`
      : `mysql://${info.user}:${password}@${host}:${info.port}/${sampleDb()}?charset=utf8mb4`;
  const hidden = '••••••••••••';
  const secret = (value) => (reveal ? value : value.replace(info.password, hidden));
  const copyRow = (label, value, shown = value, help = '') =>
    html`<tr>
      <td class="muted">${label}${help ? html` ${tip(help)}` : ''}</td>
      <td><div class="db-value"><code class="mono">${shown}</code><button type="button" class="btn btn-ghost btn-icon btn-sm" data-copy="${value}" title="Copier" aria-label="Copier ${label}">${icon('copy')}</button></div></td>
    </tr>`;

  const draw = () => {
    if (info.failed) {
      setHTML(el, html`<div class="alert err">${icon('alert')}<div>${info.failed}</div></div>`);
      return;
    }
    const current = findApp(app.id) || app;
    const busy = current.runtime.busy;
    const state = info.running ? (info.starting ? ['st-restarting', 'Démarrage…'] : ['st-running', 'En ligne']) : busy ? ['st-busy', 'Installation…'] : ['', 'Arrêtée'];
    const fivemLine = `set mysql_connection_string "${uri('127.0.0.1', info.password)}"`;
    setHTML(
      el,
      html`<div class="stack">
        ${!info.version && !busy
          ? html`<div class="alert warn">${icon('alert')}<div><b>${engine} n’est pas encore installé.</b> ${can(current, 'deploy') ? html`<a href="/apps/${app.id}/deploy">Déploiement</a> → « Installer le serveur ».` : ''}</div></div>`
          : ''}
        <div class="card">
          <div class="card-header">
            <h2>${icon('key')} Connexion ${tip(mongo ? 'Compte « admin » de la base (rôle root, authentification SCRAM-SHA-256, base d’authentification « admin »). Les applications du panel se connectent à 127.0.0.1.' : 'Compte « admin » de la base : tous les droits sur vos bases (création, tables, vues, procédures), sans accès aux tables système. Les applications du panel se connectent à 127.0.0.1.')}</h2>
            <span class="spacer"></span>
            <span class="badge ${state[0]}">${state[1]}</span>
          </div>
          <div class="card-body">
            <table class="table kv-table compact db-table">
              <tbody>
                <tr><td class="muted">Serveur</td><td>${info.version ? html`<b>${engine} ${info.version}</b>` : html`<span class="muted">pas encore installé</span>`}</td></tr>
                ${copyRow('Hôte', '127.0.0.1', '127.0.0.1', 'Depuis cette machine : vos sites, bots et serveurs du panel.')}
                ${copyRow('Port', String(info.port))}
                ${info.access === 'lan'
                  ? info.lanIp
                    ? copyRow('Réseau local', `${info.lanIp}:${info.port}`, `${info.lanIp}:${info.port}`, 'Adresse à utiliser depuis un autre appareil de votre réseau (logiciel de gestion sur votre PC…).')
                    : html`<tr><td class="muted">Réseau local</td><td class="muted">adresse de la machine introuvable</td></tr>`
                  : ''}
                ${copyRow('Utilisateur', info.user)}
                <tr>
                  <td class="muted">Mot de passe</td>
                  <td><div class="db-value"><code class="mono">${reveal ? info.password : hidden}</code><button type="button" class="btn btn-ghost btn-icon btn-sm" data-reveal title="${reveal ? 'Masquer' : 'Afficher'}" aria-label="${reveal ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}">${icon(reveal ? 'eyeOff' : 'eye')}</button><button type="button" class="btn btn-ghost btn-icon btn-sm" data-copy="${info.password}" title="Copier" aria-label="Copier le mot de passe">${icon('copy')}</button></div></td>
                </tr>
                ${mongo ? html`<tr><td class="muted">Base d’authentification</td><td><code class="mono">admin</code></td></tr>` : ''}
              </tbody>
            </table>
            ${can(current, 'settings')
              ? html`<div class="row" style="margin-top: 14px">
                  <span class="spacer"></span>
                  <button type="button" class="btn btn-ghost btn-sm" data-new-password>${icon('refresh')} Nouveau mot de passe</button>
                </div>`
              : ''}
          </div>
        </div>

        <div class="card">
          <div class="card-header"><h2>${icon('link')} Chaîne de connexion ${tip(
            mongo
              ? html`À mettre dans le fichier .env de votre site ou bot (onglet Variables), par exemple <code>MONGODB_URI=…</code>, puis <code>mongoose.connect(process.env.MONGODB_URI)</code>. Remplacez <code>mabase</code> par le nom de votre base : MongoDB la crée à la première écriture.`
              : html`Pour un site ou un bot : dans le fichier .env (onglet Variables), par exemple <code>DATABASE_URL=…</code>. Pour FiveM (oxmysql) : la ligne <code>set mysql_connection_string</code> dans le server.cfg. Remplacez <code>${sampleDb()}</code> par le nom de votre base si besoin.`,
          )}</h2></div>
          <div class="card-body">
            <table class="table kv-table compact db-table">
              <tbody>
                ${copyRow(mongo ? 'URI' : 'URL', uri('127.0.0.1', info.password), secret(uri('127.0.0.1', info.password)))}
                ${!mongo ? copyRow('FiveM (server.cfg)', fivemLine, secret(fivemLine)) : ''}
                ${info.access === 'lan' && info.lanIp ? copyRow('Depuis le réseau local', uri(info.lanIp, info.password), secret(uri(info.lanIp, info.password))) : ''}
              </tbody>
            </table>
          </div>
        </div>

        <div class="card">
          <div class="card-header"><h2>${icon('database')} Bases ${tip(mongo ? 'Bases de données de ce serveur (hors bases système). Une nouvelle base apparaît ici dès que votre application y écrit.' : 'Bases de données de ce serveur (hors bases système), avec la place qu’elles prennent sur le disque.')}</h2></div>
          <div class="card-body">
            ${!info.running
              ? html`<div class="muted">${busy ? 'Installation en cours…' : 'Démarrez la base pour voir son contenu.'}</div>`
              : info.starting
                ? html`<div class="row"><span class="spinner sm"></span><span class="muted">Démarrage de ${engine}…</span></div>`
                : info.error
                  ? html`<div class="error-text">${info.error}</div>`
                  : info.databases?.length
                    ? html`<table class="table compact">
                        <thead><tr><th>Nom</th><th>Taille</th></tr></thead>
                        <tbody>${info.databases.map((d) => html`<tr><td class="mono">${d.name}</td><td>${formatBytes(d.size)}</td></tr>`)}</tbody>
                      </table>`
                    : html`<div class="muted">Aucune base pour le moment.</div>`}
            ${!mongo && info.running && !info.starting && can(current, 'settings')
              ? html`<form class="row db-create" id="db-create">
                  <input type="text" name="name" class="mono" placeholder="fivem" maxlength="64" pattern="[A-Za-z0-9_]{1,64}" autocomplete="off" spellcheck="false" aria-label="Nom de la nouvelle base" />
                  <button class="btn" type="submit">${icon('plus')} Créer la base</button>
                </form>
                <div class="error-text" id="db-create-error"></div>`
              : ''}
          </div>
        </div>
      </div>`,
    );
  };

  el.addEventListener('click', async (e) => {
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      copyText(copy.dataset.copy);
      return;
    }
    if (e.target.closest('[data-reveal]')) {
      reveal = !reveal;
      draw();
      return;
    }
    const renew = e.target.closest('[data-new-password]');
    if (renew) {
      const ok = await confirmDialog(
        'Nouveau mot de passe ?',
        mongo
          ? 'L’ancien mot de passe ne fonctionnera plus : mettez-le à jour dans les applications qui utilisent la base.'
          : `L’ancien mot de passe ne fonctionnera plus : mettez-le à jour dans les applications qui utilisent la base. ${engine} redémarre pour l’appliquer.`,
        { confirmLabel: 'Changer le mot de passe' },
      );
      if (!ok) return;
      withBusy(renew, async () => {
        info = await api.post(`/apps/${app.id}/database/password`);
        reveal = true;
        toast('Nouveau mot de passe enregistré');
        await refreshApps();
        if (page.active) draw();
        if (info.starting || !info.running) timer = setTimeout(load, 3000);
      });
    }
  });
  el.addEventListener('submit', (e) => {
    if (e.target.id !== 'db-create') return;
    e.preventDefault();
    const form = e.target;
    const name = form.name.value.trim();
    const error = $('#db-create-error', el);
    error.textContent = '';
    if (!/^[A-Za-z0-9_]{1,64}$/.test(name)) {
      error.textContent = 'Nom de base invalide : lettres, chiffres et _ (64 caractères au plus)';
      return;
    }
    withBusy($('[type=submit]', form), async () => {
      try {
        info = await api.post(`/apps/${app.id}/database/databases`, { name });
        toast(`Base « ${name} » créée`);
        if (page.active) draw();
      } catch (err) {
        error.textContent = err.message;
      }
    });
  });

  // démarrage / arrêt de la base : la liste suit
  let wasRunning = app.runtime.status === 'running';
  page.onCleanup(
    onAppsChange(() => {
      const current = findApp(app.id);
      const running = current?.runtime.status === 'running';
      if (!current || running === wasRunning) return;
      wasRunning = running;
      load();
    }),
  );

  setHTML(el, html`<div class="card"><div class="card-body row"><span class="spinner sm"></span><span class="muted">Chargement…</span></div></div>`);
  await load();
}

// ---- Console ----------------------------------------------------------------
function consoleTab(el, page, app) {
  setHTML(
    el,
    html`<div class="console">
      <div class="console-toolbar">
        <span class="badge plain" id="live">Connexion…</span>
        <span class="spacer"></span>
        <label class="check inline">${toggle('autoscroll', true, { id: 'autoscroll', sm: true })}<span class="hint">Défilement auto</span></label>
        <a class="btn btn-ghost btn-sm" href="/api/apps/${app.id}/logs/download">${icon('download')} <span class="hide-sm">Télécharger</span></a>
        <button class="btn btn-ghost btn-sm" id="clear-logs">${icon('trash')} <span class="hide-sm">Effacer</span></button>
      </div>
      <div class="console-output" id="out"></div>
      ${isDatabase(app.type)
        ? ''
        : html`<form class="console-input" id="stdin">
            <input type="text" placeholder="Envoyer une ligne sur l'entrée standard du processus…" autocomplete="off" spellcheck="false" />
            <button class="btn btn-sm" type="submit" title="Envoyer">${icon('send')}</button>
          </form>`}
    </div>`,
  );

  const out = $('#out', el);
  const live = $('#live', el);
  const autoscroll = $('#autoscroll', el);
  const MAX_NODES = 2000;

  // La console remplit exactement la fenêtre : rien d'autre ne défile (sauf sur un écran trop bas)
  const fit = () => {
    const body = document.getElementById('window-body');
    if (!body || !out.isConnected) return;
    const pad = parseFloat(getComputedStyle(body).paddingBottom) || 0;
    const below = out.parentElement.getBoundingClientRect().bottom - out.getBoundingClientRect().bottom;
    const room = body.getBoundingClientRect().bottom - pad - out.getBoundingClientRect().top - below + body.scrollTop;
    out.style.height = `${Math.max(240, Math.floor(room))}px`;
  };
  requestAnimationFrame(fit);
  window.addEventListener('resize', fit);
  page.onCleanup(() => window.removeEventListener('resize', fit));

  const showEmpty = () => {
    out.textContent = '';
    const div = document.createElement('div');
    div.className = 'console-empty';
    div.textContent = 'Aucune sortie pour le moment. Démarrez l’application pour voir ses logs ici.';
    out.appendChild(div);
  };

  // couleurs choisies par l'application : elles se poursuivent d'une ligne à l'autre (comme dans un terminal),
  // séparément pour la sortie normale et la sortie d'erreur ; un message du panel repart de zéro
  let colors = { out: newState(), err: newState() };
  const append = (lines) => {
    out.querySelector('.console-empty')?.remove();
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      if (line.s === 'sys') colors = { out: newState(), err: newState() };
      const row = document.createElement('div');
      row.className = `l ${line.s}`;
      const ts = document.createElement('span');
      ts.className = 'ts';
      ts.textContent = line.t ? formatLogTime(line.t) : '';
      const msg = document.createElement('span');
      msg.className = 'm';
      renderAnsi(msg, line.m, colors[line.s] || newState());
      row.append(ts, msg);
      frag.appendChild(row);
    }
    out.appendChild(frag);
    while (out.childElementCount > MAX_NODES) out.firstElementChild.remove();
    if (autoscroll.checked) out.scrollTop = out.scrollHeight;
  };

  const source = new EventSource(`/api/apps/${app.id}/logs/stream`);
  page.onCleanup(() => source.close());
  source.addEventListener('backlog', (e) => {
    const lines = JSON.parse(e.data);
    out.textContent = '';
    colors = { out: newState(), err: newState() };
    if (lines.length) append(lines);
    else showEmpty();
  });
  source.addEventListener('clear', showEmpty);
  source.onmessage = (e) => append([JSON.parse(e.data)]);
  source.onopen = () => {
    live.className = 'badge st-running';
    live.textContent = 'En direct';
  };
  source.onerror = () => {
    live.className = 'badge st-restarting';
    live.textContent = 'Reconnexion…';
  };

  $('#clear-logs', el).addEventListener('click', (e) => withBusy(e.currentTarget, () => api.del(`/apps/${app.id}/logs`)));

  $('#stdin', el)?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = e.target.querySelector('input');
    if (!input.value) return;
    await withBusy(e.target.querySelector('button'), async () => {
      await api.post(`/apps/${app.id}/stdin`, { text: input.value });
      input.value = '';
    });
  });
}

// ---- Variables -----------------------------------------------------------------
function envTab(el, page, app) {
  setHTML(
    el,
    html`<div class="card env-card">
      <div class="card-header"><h2>${icon('key')} Variables d'environnement ${tip(
        app.type === 'minecraft'
          ? 'Variables d’environnement transmises au serveur Minecraft (rarement nécessaires : ses réglages sont dans server.properties, onglet Fichiers).'
          : app.type === 'bot'
          ? html`Mettez ici le token de votre bot (<code>DISCORD_TOKEN</code>) plutôt que dans le code : il ne sera jamais publié sur Git. Votre code les lit avec <code>process.env.NOM</code>.`
          : html`<code>PORT</code> est fourni automatiquement (${app.port}) : votre serveur doit écouter dessus. Votre code lit les variables avec <code>process.env.NOM</code>.`,
      )}</h2><span class="spacer"></span><span id="env-mode"></span></div>
      <div class="card-body env-body">
        <div id="env-editor"></div>
      </div>
      <div class="card-foot">
        <button class="btn" data-save="0">${icon('save')} Enregistrer</button>
        <button class="btn btn-primary" data-save="1">${icon('restart')} Enregistrer et redémarrer</button>
      </div>
    </div>`,
  );
  // La carte remplit la fenêtre : c'est la liste des variables (ou la zone de texte) qui défile, pas la page
  const card = $('.env-card', el);
  const fit = () => {
    const body = document.getElementById('window-body');
    if (!body || !card.isConnected) return;
    const pad = parseFloat(getComputedStyle(body).paddingBottom) || 0;
    const room = body.getBoundingClientRect().bottom - pad - card.getBoundingClientRect().top + body.scrollTop;
    // sur téléphone, une hauteur minimale garde la zone de saisie utilisable
    card.style.height = `${Math.max(window.innerWidth < 600 ? 440 : 360, Math.floor(room))}px`;
  };
  requestAnimationFrame(fit);
  window.addEventListener('resize', fit);
  page.onCleanup(() => window.removeEventListener('resize', fit));
  const editor = envEditor($('#env-editor', el), app.env, { modeSlot: $('#env-mode', el) });
  el.addEventListener('click', (e) => {
    const button = e.target.closest('[data-save]');
    if (!button) return;
    withBusy(button, async () => {
      await api.patch(`/apps/${app.id}`, { env: editor.getValue() });
      if (button.dataset.save === '1') await api.post(`/apps/${app.id}/restart`);
      toast(button.dataset.save === '1' ? 'Variables enregistrées, application redémarrée' : 'Variables enregistrées (redémarrez pour les appliquer)');
      await refreshApps();
    });
  });
}

// ---- Statistiques : historique processeur / mémoire de l'application ----------------------
const STAT_RANGES = [
  { id: '1h', label: '1 h', refresh: 10_000 },
  { id: '12h', label: '12 h', refresh: 60_000 },
  { id: '24h', label: '24 h', refresh: 60_000 },
  { id: '3j', label: '3 j', refresh: 120_000 },
  { id: '7j', label: '7 j', refresh: 120_000 },
];
const STAT_RANGE_KEY = 'astra.app-range';
const mo = (v, tick) => (v >= 1024 ? `${(v / 1024).toLocaleString('fr-FR', { maximumFractionDigits: tick ? 1 : 2 })} Go` : `${Math.round(v).toLocaleString('fr-FR')} Mo`);
const pct = (v, tick) => (tick ? `${v} %` : `${v.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} %`);
const niceMax = (v) => {
  if (v <= 0) return 1;
  const mag = 10 ** Math.floor(Math.log10(v));
  return [1, 2, 2.5, 5, 10].map((f) => f * mag).find((c) => c >= v) || 10 * mag;
};
const APP_SERIES = [
  { id: 'cpu', title: 'Processeur', icon: 'cpu', index: 1, format: pct, domain: (values) => [0, Math.max(100, niceMax(Math.max(0, ...values) * 1.1))] },
  { id: 'mem', title: 'Mémoire vive', icon: 'memory', index: 2, format: mo, domain: (values) => [0, niceMax(Math.max(16, ...values) * 1.25)] },
];

function statsTab(el, page, app) {
  let range = null;
  try {
    range = localStorage.getItem(STAT_RANGE_KEY);
  } catch {
    range = null;
  }
  if (!STAT_RANGES.some((r) => r.id === range)) range = '1h';
  let data = null;

  setHTML(
    el,
    html`<div class="stack">
      <div class="grid stats app-stats" id="app-stat-tiles"></div>
      <div class="section-title">
        <h2>Historique ${tip('Charge du processeur et mémoire vive utilisées par l’application (tous ses processus, enfants compris), mesurées toutes les 10 secondes pendant qu’elle tourne. Un arrêt laisse un vide dans les courbes. Conservé 7 jours. 100 % = un cœur de processeur entièrement occupé.')}</h2>
        <div class="segmented" role="group" aria-label="Période affichée">
          ${STAT_RANGES.map((r) => html`<button type="button" data-range="${r.id}" aria-pressed="${r.id === range}">${r.label}</button>`)}
        </div>
      </div>
      <div class="grid charts app-charts" id="app-charts">
        ${APP_SERIES.map(
          (s) => html`<div class="card chart-card" data-series="${s.id}">
            <div class="chart-head"><h3>${icon(s.icon)} ${s.title}</h3><span class="chart-summary"></span></div>
            <div class="chart-body"></div>
          </div>`,
        )}
      </div>
    </div>`,
  );

  const charts = $('#app-charts', el);
  const seriesPoints = (s) => (data ? data.points.map((p) => [p[0], p[s.index]]) : []);

  // Cartes du haut : valeurs actuelles et pics de la période
  function drawTiles() {
    const current = findApp(app.id) || app;
    const rt = current.runtime;
    const running = rt.status === 'running';
    const values = (s) => seriesPoints(s).map((p) => p[1]).filter((v) => v !== null && v !== undefined);
    const cpuValues = values(APP_SERIES[0]);
    const memValues = values(APP_SERIES[1]);
    const label = STAT_RANGES.find((r) => r.id === range).label;
    const tile = (ic, title, value, detail) => html`<div class="card stat"><div class="label">${icon(ic)} ${title}</div><div class="value">${value}</div><div class="detail">${detail}</div></div>`;
    setHTML($('#app-stat-tiles', el), [
      tile('cpu', 'Processeur', running && rt.cpu !== null ? pct(rt.cpu) : '—', running ? 'en ce moment' : statusOf(current).label),
      tile('memory', 'Mémoire vive', running && rt.memory ? formatBytes(rt.memory) : '—', running ? 'en ce moment' : statusOf(current).label),
      tile('zap', `Pics sur ${label}`, cpuValues.length ? pct(Math.max(...cpuValues)) : '—', memValues.length ? `mémoire max ${mo(Math.max(...memValues))}` : 'pas encore de mesure'),
      tile('clock', running ? 'En ligne depuis' : 'Arrêtée', running && rt.startedAt ? formatDuration(Date.now() - rt.startedAt) : '—', `${rt.restarts || 0} redémarrage${rt.restarts > 1 ? 's' : ''} automatique${rt.restarts > 1 ? 's' : ''}`),
    ]);
  }

  function drawCharts() {
    if (!data || !page.active) return;
    charts.classList.remove('loading');
    const end = data.now;
    const start = end - data.span;
    for (const s of APP_SERIES) {
      const card = charts.querySelector(`[data-series="${s.id}"]`);
      const points = seriesPoints(s);
      const values = points.map((p) => p[1]).filter((v) => v !== null && v !== undefined);
      card.querySelector('.chart-summary').textContent = values.length
        ? `Actuel ${s.format(values.at(-1))} · moy. ${s.format(values.reduce((a, b) => a + b, 0) / values.length)} · max ${s.format(Math.max(...values))}`
        : '';
      renderLineChart(card.querySelector('.chart-body'), {
        points,
        start,
        end,
        step: data.step,
        domain: s.domain(values),
        format: s.format,
        label: `${s.title} de ${app.name} sur ${STAT_RANGES.find((r) => r.id === range).label}`,
      });
    }
    drawTiles();
  }

  let timer = null;
  async function load() {
    clearTimeout(timer);
    const asked = range;
    try {
      const result = await api.get(`/apps/${app.id}/metrics?range=${asked}`);
      if (!page.active || asked !== range) return;
      data = result;
      drawCharts();
    } catch {
      // nouvel essai au prochain rafraîchissement
    }
    if (page.active) timer = setTimeout(load, STAT_RANGES.find((r) => r.id === range).refresh);
  }

  el.querySelector('.segmented').addEventListener('click', (e) => {
    const button = e.target.closest('[data-range]');
    if (!button || button.dataset.range === range) return;
    range = button.dataset.range;
    try {
      localStorage.setItem(STAT_RANGE_KEY, range);
    } catch {
      // stockage indisponible
    }
    el.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === range)));
    charts.classList.add('loading');
    load();
  });

  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(drawCharts, 150);
  };
  window.addEventListener('resize', onResize);
  page.onCleanup(onAppsChange(drawTiles));
  page.onCleanup(() => {
    clearTimeout(timer);
    window.removeEventListener('resize', onResize);
  });
  drawTiles();
  load();
}

// ---- Déploiement -------------------------------------------------------------
const HOOK_KINDS = {
  deploy: { label: 'Déploiement lancé', cls: 'st-busy' },
  queued: { label: 'En attente', cls: 'st-busy' },
  ping: { label: 'Adresse testée', cls: 'st-running' },
  ignored: { label: 'Ignoré', cls: '' },
  error: { label: 'Erreur', cls: 'st-crashed' },
};
// résultat du déploiement, ajouté une fois terminé
const HOOK_OUTCOMES = {
  ok: { label: 'Déployé', cls: 'st-running' },
  failed: { label: 'Échec du déploiement', cls: 'st-crashed' },
  merged: { label: 'Regroupé', cls: '' },
};

// Derniers appels du webhook : on voit si GitHub joint le panel, et pourquoi un push n'a pas été déployé.
function hookHistory(app) {
  const list = app.webhookLog || [];
  const rejectedAt = app.runtime?.webhookRejectedAt;
  return html`${rejectedAt && (!list[0] || rejectedAt > list[0].at)
      ? html`<div class="alert warn">${icon('alert')}<div><b>Appel refusé le ${formatDate(rejectedAt)}</b> : l'adresse utilisée n'est pas la bonne
          (ancienne adresse ou copie incomplète). Recopiez l'adresse ci-dessus dans le webhook.</div></div>`
      : ''}
    <div class="hook-log-head">Derniers appels reçus ${tip(
      html`Chaque appel du webhook est noté ici, avec la raison quand un push n'est pas déployé.<br /><br />
        Rien n'apparaît après un push ? L'appel n'atteint pas le panel : sur GitHub, ouvrez Settings → Webhooks → votre webhook →
        <b>Recent Deliveries</b> pour lire la réponse reçue (voir le tutoriel, étape 12).`,
    )}</div>
    ${list.length
      ? html`<ul class="hook-log">
          ${list.map((e) => {
            const kind = HOOK_OUTCOMES[e.outcome] || HOOK_KINDS[e.kind] || HOOK_KINDS.ignored;
            const detail = e.outcome === 'ok' || e.outcome === 'failed'
              ? e.detail.replace(/ : déploiement (lancé|en attente de la tâche en cours)$/, '')
              : e.outcome === 'merged'
                ? e.detail.replace(/ : déploiement en attente de la tâche en cours$/, ' : compris dans le déploiement suivant')
                : e.detail;
            return html`<li>
              <span class="badge ${kind.cls || 'plain'}">${kind.label}</span>
              <span class="hook-log-detail">${detail}${e.outcome === 'failed'
                ? html`<span class="hook-log-error">✖ ${e.error || 'erreur'} : détails dans la console</span>`
                : ''}</span>
              <span class="faint hook-log-date">${formatDate(e.at)}${e.provider ? ` · ${e.provider}` : ''}</span>
            </li>`;
          })}
        </ul>`
      : html`<p class="muted hook-log-empty">Aucun appel reçu pour l'instant.</p>`}`;
}

function deployTab(el, page, app) {
  const hookUrl = (token) => `${location.origin}/hooks/deploy/${app.id}/${token}`;
  const db = isDatabase(app.type);
  const mc = isGame(app.type) || db;
  const installed = db ? app.dbInstalled : app.type === 'fivem' ? app.fivemInstalled : app.mcInstalled;
  setHTML(
    el,
    html`<div class="stack">
      ${db
        ? html`<div class="card">
            <div class="card-header"><h2>${icon('upload')} Mettre à jour le serveur ${tip(`Télécharge la dernière version corrective de ${DB_ENGINES[app.type]} ${app.db?.series === 'latest' ? '' : app.db?.series} (choisie à la création), puis redémarre la base si elle tournait. Vos bases et le compte « admin » sont gardés.`)}</h2></div>
            <div class="card-body">
              <table class="table kv-table compact">
                <tbody>
                  <tr><td class="muted">Serveur installé</td><td>${installed ? html`<b>${DB_ENGINES[app.type]} ${installed.version}</b>` : html`<span class="muted">pas encore installé</span>`}</td></tr>
                  <tr><td class="muted">Version suivie</td><td>${app.db?.series === 'latest' ? 'la dernière' : `${DB_ENGINES[app.type]} ${app.db?.series}`}</td></tr>
                  ${installed?.at ? html`<tr><td class="muted">Installé le</td><td>${formatDate(installed.at)}</td></tr>` : ''}
                </tbody>
              </table>
              <div class="row" style="margin-top: 14px">
                <button class="btn btn-primary" data-task="deploy">${icon('upload')} ${installed ? 'Mettre à jour le serveur' : 'Installer le serveur'}</button>
              </div>
            </div>
          </div>`
        : ''}
      ${mc && !db
        ? html`<div class="card">
            <div class="card-header"><h2>${icon('upload')} Mettre à jour le serveur ${tip(app.type === 'fivem' ? 'Télécharge FXServer (version choisie dans l’onglet Paramètres), puis redémarre le serveur s’il tournait. Vos ressources, server.cfg et données txAdmin sont gardés.' : 'Télécharge la dernière build de la version choisie (onglet Paramètres) et la version de Java qu’elle demande, puis redémarre le serveur s’il tournait. Vos mondes, plugins et mods sont gardés.')}</h2></div>
            <div class="card-body">
              <table class="table kv-table compact">
                <tbody>
                  ${app.type === 'fivem'
                    ? html`<tr><td class="muted">Serveur installé</td><td>${installed ? html`<b>FXServer ${installed.build}</b>${installed.txadmin ? html` <span class="muted">· txAdmin ${installed.txadmin}</span>` : ''}` : html`<span class="muted">pas encore installé</span>`}</td></tr>
                        <tr><td class="muted">Gestion</td><td>${FIVEM_MODE_LABELS[app.fivem?.mode] || '—'}</td></tr>`
                    : html`<tr><td class="muted">Serveur installé</td><td>${installed ? html`<b>${installed.flavor === 'forge' ? `Forge ${installed.build} (Minecraft ${installed.version})` : `${FLAVOR_LABELS[installed.flavor]} ${installed.version}`}</b>${installed.build && installed.flavor !== 'forge' ? html` <span class="muted">· build ${installed.build}</span>` : ''}` : html`<span class="muted">pas encore installé</span>`}</td></tr>
                        <tr><td class="muted">Java</td><td>${installed ? `Java ${installed.java} (Eclipse Temurin)` : '—'}</td></tr>`}
                  ${installed?.at ? html`<tr><td class="muted">Installé le</td><td>${formatDate(installed.at)}</td></tr>` : ''}
                </tbody>
              </table>
              <div class="row" style="margin-top: 14px">
                <button class="btn btn-primary" data-task="deploy">${icon('upload')} ${installed ? 'Mettre à jour le serveur' : 'Installer le serveur'}</button>
              </div>
            </div>
          </div>`
        : ''}
      <div class="card ${mc ? 'hidden' : ''}">
        <div class="card-header"><h2>${icon('upload')} Mettre à jour ${tip(
          html`Le déploiement ${app.git ? html`récupère la dernière version du dépôt Git, ` : ''}installe les dépendances
            (<code>${app.installCommand || 'désactivé'}</code>)${app.buildCommand ? html`, lance <code>${app.buildCommand}</code>` : ''}
            puis redémarre l'application si elle tournait.`,
        )}</h2></div>
        <div class="card-body">
          <div class="row">
            <button class="btn btn-primary" data-task="deploy">${icon('upload')} Déployer maintenant</button>
            <button class="btn" data-task="install">${icon('package')} Installer les dépendances</button>
            ${app.buildCommand ? html`<button class="btn" data-task="build">${icon('wrench')} Lancer le build</button>` : ''}
          </div>
        </div>
      </div>

      <div class="card ${mc ? 'hidden' : ''}">
        <div class="card-header"><h2>${icon('git')} Dépôt Git ${tip('Attention : un déploiement Git écrase les fichiers suivis par Git modifiés sur la machine (vos fichiers .env, node_modules… sont conservés).')}</h2></div>
        <form class="card-body form-grid" id="git-form">
          <div class="field">
            <label>URL du dépôt ${tip(html`Dépôt privé : <code>https://&lt;jeton&gt;@github.com/moi/projet.git</code> ou une clé SSH de déploiement.`)}</label>
            <input type="text" name="url" class="mono" value="${app.git?.url || ''}" placeholder="https://github.com/moi/projet.git" spellcheck="false" />
          </div>
          <div class="field">
            <label>Branche</label>
            <input type="text" name="branch" class="mono" value="${app.git?.branch || ''}" placeholder="par défaut" spellcheck="false" />
          </div>
          <div class="full row">
            <span class="spacer"></span>
            <button class="btn" type="submit">${icon('save')} Enregistrer</button>
          </div>
        </form>
      </div>

      <div class="card ${db ? 'hidden' : ''}">
        <div class="card-header"><h2>${icon('archive')} Importer une archive ${tip('Le contenu (.zip, .tar.gz ou .tgz) est copié dans le dossier de l’application. Un ZIP téléchargé depuis GitHub fonctionne tel quel.')}</h2></div>
        <form class="card-body" id="archive-form">
          <div class="field">
            ${filePicker({ name: 'file', accept: '.zip,.tar,.tar.gz,.tgz', label: 'Choisir une archive…' })}
          </div>
          <label class="check">${toggle('clean')}<span>Vider le dossier avant l'import ${tip('Supprime tous les fichiers actuels, y compris .env et node_modules.')}</span></label>
          <label class="check">${toggle('deploy', true)}<span>Déployer ensuite ${tip('Installe les dépendances, lance le build puis redémarre l’application.')}</span></label>
          <div class="progress hidden"><i></i></div>
          <div class="row"><span class="spacer"></span><button class="btn" type="submit">${icon('upload')} Importer</button></div>
        </form>
      </div>

      ${app.git && !mc
        ? html`<div class="card">
            <div class="card-header"><h2>${icon('link')} Déploiement automatique (webhook) ${tip(
              html`À chaque <code>git push</code>, GitHub (ou GitLab, Gitea…) appelle cette adresse et le panel redéploie l'application.<br /><br />
                GitHub : dépôt → Settings → Webhooks → Add webhook. Payload URL = cette adresse, Content type = <code>application/json</code>,
                événement « Just the push event ». Le panel doit être joignable depuis Internet (tunnel Cloudflare).`,
            )}</h2></div>
            <div class="card-body">
              <div class="input-group">
                <input type="text" class="mono" readonly value="${hookUrl(app.webhookToken)}" id="hook-url" />
                <button class="btn" data-copy-hook>${icon('copy')} Copier</button>
                <button class="btn btn-ghost" data-regen-hook title="Générer une nouvelle adresse">${icon('refresh')}</button>
              </div>
              <div id="hook-history">${hookHistory(app)}</div>
            </div>
          </div>`
        : ''}
    </div>`,
  );

  // historique mis à jour en direct (la liste des applications est rafraîchie toutes les 3 s)
  const historyKey = (a) => `${(a?.webhookLog || []).map((e) => `${e.at}:${e.outcome || ''}`).join(',')}|${a?.runtime?.webhookRejectedAt || 0}`;
  let shownKey = historyKey(app);
  page.onCleanup(
    onAppsChange(() => {
      const current = findApp(app.id);
      const box = $('#hook-history', el);
      if (!current || !box || historyKey(current) === shownKey) return;
      shownKey = historyKey(current);
      setHTML(box, hookHistory(current));
    }),
  );

  el.addEventListener('click', (e) => {
    const task = e.target.closest('[data-task]');
    if (task) {
      withBusy(task, async () => {
        await api.post(`/apps/${app.id}/tasks/${task.dataset.task}`);
        await refreshApps();
        navigate(`/apps/${app.id}/console`);
      });
    }
    if (e.target.closest('[data-copy-hook]')) copyText($('#hook-url', el).value);
    const regen = e.target.closest('[data-regen-hook]');
    if (regen) {
      withBusy(regen, async () => {
        if (!(await confirmDialog('Nouvelle adresse ?', 'L’ancienne adresse du webhook ne fonctionnera plus.'))) return;
        const { webhookToken } = await api.post(`/apps/${app.id}/webhook`);
        $('#hook-url', el).value = hookUrl(webhookToken);
        await refreshApps();
      });
    }
  });

  $('#git-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.target));
    withBusy($('[type=submit]', e.target), async () => {
      await api.patch(`/apps/${app.id}`, { git: values.url.trim() ? values : null });
      await refreshApps();
      toast('Dépôt Git enregistré');
      refreshRoute(); // ré-affiche l'onglet avec la nouvelle config
    });
  });

  $('#archive-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const file = form.file.files[0];
    if (!file) {
      toast('Choisissez une archive', 'err');
      return;
    }
    const progress = $('.progress', form);
    progress.classList.remove('hidden');
    withBusy($('[type=submit]', form), async () => {
      const params = { filename: file.name, clean: form.clean.checked ? '1' : '0', deploy: form.deploy.checked ? '1' : '0' };
      await upload(`/apps/${app.id}/archive?${qs(params)}`, file, (r) => {
        progress.firstElementChild.style.width = `${(r * 100).toFixed(0)}%`;
      });
      toast('Archive importée');
      await refreshApps();
      navigate(`/apps/${app.id}/console`);
    });
  });
}

// ---- Paramètres de l'app -------------------------------------------------------
function settingsTab(el, page, app) {
  const done = (r) => {
    // sans le droit « Modifier les paramètres » : lecture seule
    if (!can(app, 'settings')) readOnly(el);
    return r;
  };
  if (app.type === 'minecraft') return minecraftSettings(el, page, app).then(done);
  if (app.type === 'fivem') return done(fivemSettings(el, page, app));
  if (app.type === 'nas') return done(nasSettings(el, page, app));
  if (isDatabase(app.type)) return done(dbSettings(el, page, app));
  done(otherSettings(el, page, app));
}

// Formulaires des paramètres en lecture seule (le serveur refuserait de toute façon)
function readOnly(el) {
  el.querySelectorAll('#settings-form input, #settings-form select, #settings-form textarea, #settings-form button, #settings-form .domain-picker button').forEach((x) => {
    x.disabled = true;
  });
  el.querySelector('#settings-form .card-foot')?.remove();
  const head = el.querySelector('#settings-form .card-header');
  if (head && !head.querySelector('.ro-badge')) head.insertAdjacentHTML('beforeend', String(html`<span class="spacer"></span><span class="badge plain ro-badge">${icon('lock')} Lecture seule</span>`));
}

// bot : commandes proposées par langage (remplacées au changement de langage si elles n'ont pas été modifiées)
const BOT_LANGS = {
  node: { label: 'Node.js', start: 'npm start', install: 'npm install' },
  python: { label: 'Python', start: 'python3 main.py', install: 'pip install -r requirements.txt' },
};

function otherSettings(el, page, app) {
  const isStatic = app.type === 'static';
  const isBot = app.type === 'bot';
  const lang = app.lang === 'python' ? 'python' : 'node';
  const hasPort = app.type !== 'bot';
  setHTML(
    el,
    html`<div class="stack">
      <form class="card" id="settings-form">
        <div class="card-header"><h2>${icon('sliders')} Configuration ${tip(html`Les changements de commande ou de port s'appliquent au prochain redémarrage.<br />Dossier sur la machine : <code>${app.dir}</code>`)}</h2></div>
        <div class="card-body form-grid">
          <div class="field ${isBot ? '' : 'full'}"><label>Nom</label><input type="text" name="name" value="${app.name}" maxlength="60" /></div>
          ${isBot
            ? html`<div class="field">
                <label for="set-lang">Langage ${tip('Python : les dépendances de requirements.txt sont installées par pip dans l’environnement virtuel du bot (.venv), où python3 et pip sont ceux du bot. Changer de langage remplace les commandes par défaut ; « Installer les dépendances » (onglet Déploiement) prépare ensuite le bot.')}</label>
                <select id="set-lang" name="lang">
                  ${Object.entries(BOT_LANGS).map(([id, l]) => html`<option value="${id}" ${id === lang ? 'selected' : ''}>${l.label}</option>`)}
                </select>
              </div>`
            : ''}
          ${isStatic
            ? ''
            : html`<div class="field full">
                <label>Commande de démarrage</label>
                <input type="text" name="startCommand" class="mono" value="${app.startCommand}" spellcheck="false" />
              </div>`}
          <div class="field">
            <label>Installation des dépendances</label>
            <input type="text" name="installCommand" class="mono" value="${app.installCommand}" spellcheck="false" />
          </div>
          <div class="field">
            <label>Commande de build</label>
            <input type="text" name="buildCommand" class="mono" value="${app.buildCommand}" placeholder="aucune" spellcheck="false" />
          </div>
          ${isStatic
            ? html`<div class="field">
                  <label>Dossier à servir</label>
                  <input type="text" name="staticDir" class="mono" value="${app.staticDir}" spellcheck="false" />
                </div>
                <div class="field">
                  <label>&nbsp;</label>
                  <label class="check">${toggle('spa', app.spa)}<span>Application monopage (SPA)</span></label>
                </div>`
            : ''}
          ${hasPort
            ? html`<div class="field">
                  <label>Port</label>
                  <input type="number" name="port" value="${app.port || ''}" min="1024" max="65535" />
                </div>
                <div class="field domain-field">
                  <label>Nom(s) de domaine ${tip('Publiés en HTTPS par le tunnel Cloudflare (Paramètres → Tunnel Cloudflare) : un sous-domaine et le domaine, puis Enregistrer. « + » sert à en mettre plusieurs ; la croix d’une bulle retire un domaine.')}</label>
                  ${domainPickerHTML(app.domains, { placeholder: 'www', app: app.id })}
                </div>`
            : ''}
          <div class="full">
            <label class="check">${toggle('autoRestart', app.autoRestart)}<span>Redémarrage automatique en cas de plantage ${tip('Relance l’application si elle s’arrête de façon inattendue.')}</span></label>
            <label class="check">${toggle('startOnBoot', app.startOnBoot !== false)}<span>Démarrer avec la machine ${tip('Lance l’application à chaque démarrage de la machine. Désactivé : elle reste arrêtée jusqu’à ce que vous cliquiez sur « Démarrer ». Un simple redémarrage du panel (mise à jour) remet toujours l’application dans son état précédent.')}</span></label>
          </div>
        </div>
        <div class="card-foot">
          <button class="btn btn-primary" type="submit">${icon('save')} Enregistrer</button>
        </div>
      </form>

      ${dangerZone(app)}
    </div>`,
  );

  mountDomainPicker($('.domain-picker', el));
  // bot : changement de langage, commandes par défaut du nouveau langage (sauf si elles ont été personnalisées)
  let shownLang = lang;
  $('#set-lang', el)?.addEventListener('change', (e) => {
    const form = e.target.form;
    const from = BOT_LANGS[shownLang];
    const to = BOT_LANGS[e.target.value];
    if (form.startCommand.value.trim() === from.start) form.startCommand.value = to.start;
    if (form.installCommand.value.trim() === from.install) form.installCommand.value = to.install;
    shownLang = e.target.value;
  });
  $('#settings-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    // domaine tapé sans « + » : ajouté maintenant (refusé : l'erreur s'affiche sous le champ)
    if (!commitPendingDomains(form)) return;
    const values = Object.fromEntries(new FormData(form));
    const body = {
      ...(isBot ? { lang: values.lang } : {}),
      name: values.name,
      installCommand: values.installCommand,
      buildCommand: values.buildCommand,
      autoRestart: form.autoRestart.checked,
      startOnBoot: form.startOnBoot.checked,
    };
    if (!isStatic) body.startCommand = values.startCommand;
    if (isStatic) Object.assign(body, { staticDir: values.staticDir, spa: form.spa.checked });
    if (hasPort) Object.assign(body, { port: values.port || null, domains: values.domains });
    withBusy($('[type=submit]', form), async () => {
      const result = await api.patch(`/apps/${app.id}`, body);
      if (routingWarnings(result)) toast('Paramètres enregistrés');
      await refreshApps();
    });
  });

  wireDelete(el, app);
}

// ---- Paramètres d'un serveur Minecraft ------------------------------------------------------
// Étape « box internet » du guide de connexion d'un serveur Minecraft : port ouvert par le panel
// (onglet Paramètres → Gestion de PORT), problème à corriger, ou redirection à créer soi-même
function boxStep(net, port) {
  const pf = net.portForward;
  const to = html`<code>${net.lanIp || 'l’adresse de la machine'}</code>`;
  const settingsLink = isAdmin() ? html` (<a href="/settings/ports">Paramètres → Gestion de PORT</a>)` : '';
  if (pf?.enabled && pf.status === 'ok') {
    return html`<li>Box internet : le port TCP <b>${port}</b> est ouvert automatiquement vers ${to}${pf.operator ? ` (${pf.operator})` : ''}.</li>`;
  }
  if (pf?.enabled && (pf.status === 'error' || pf.status === 'conflict')) {
    return html`<li><b class="text-err">Box internet : le port ${port} n’a pas pu être ouvert.</b> ${pf.message}${settingsLink}</li>`;
  }
  if (pf?.status === 'closed') return html`<li>Box internet : ce serveur est volontairement fermé${settingsLink}.</li>`;
  return html`<li>Dans votre box (NAT / redirection de ports) : port TCP <b>${port}</b> vers ${to}, port <b>${port}</b>.${isAdmin() ? html` Le panel peut s’en charger : <a href="/settings/ports">Paramètres → Gestion de PORT</a>.` : ''}</li>`;
}

async function minecraftSettings(el, page, app) {
  const mc = app.mc;
  const draw = (machine) =>
    setHTML(
      el,
      html`<div class="stack">
        <form class="card" id="settings-form">
          <div class="card-header"><h2>${icon('sliders')} Configuration ${tip(html`La mémoire, les cœurs et le port s'appliquent au prochain redémarrage. Changer de serveur ou de version télécharge le nouveau serveur (vos mondes sont gardés).<br />Dossier sur la machine : <code>${app.dir}</code>`)}</h2></div>
          <div class="card-body form-grid">
            <div class="field full"><label>Nom</label><input type="text" name="name" value="${app.name}" maxlength="60" /></div>
            ${mcFieldsHTML(mc, machine)}
            <div class="field">
              <label for="mc-port">Port ${tip('Les joueurs se connectent avec l’adresse de la machine et ce port. Pour jouer depuis Internet, ce port doit être ouvert dans votre box : Paramètres → Gestion de PORT peut s’en charger.')}</label>
              <input id="mc-port" type="number" name="port" value="${app.port || ''}" min="1024" max="65535" />
            </div>
            <div class="field domain-field">
              <label>Nom de domaine ${tip('Adresse que les joueurs tapent dans Minecraft : un sous-domaine et le domaine (« + » en ajoute d’autres). Le panel crée chez Cloudflare un enregistrement « DNS uniquement » vers l’adresse IP publique de votre box (plus un enregistrement SRV si le port n’est pas 25565), et le tient à jour si elle change.')}</label>
              ${domainPickerHTML(app.domains, { placeholder: 'mc', app: app.id, kind: 'dns' })}
            </div>
            <div class="full" id="mc-domain-guide"></div>
            <div class="full">
              <label class="check">${toggle('autoRestart', app.autoRestart)}<span>Redémarrage automatique en cas de plantage ${tip('Relance le serveur s’il s’arrête de façon inattendue.')}</span></label>
              <label class="check">${toggle('startOnBoot', app.startOnBoot !== false)}<span>Démarrer avec la machine ${tip('Lance le serveur à chaque démarrage de la machine.')}</span></label>
            </div>
            <div class="full error-text"></div>
          </div>
          <div class="card-foot">
            <button class="btn" type="submit" data-restart="0">${icon('save')} Enregistrer</button>
            <button class="btn btn-primary" type="submit" data-restart="1">${icon('restart')} Enregistrer et redémarrer</button>
          </div>
        </form>
        ${dangerZone(app)}
      </div>`,
    );
  // Connexion par domaine : ce que fait le panel chez Cloudflare, et la redirection de port à faire dans la box
  let net = null;
  const drawGuide = () => {
    const box = $('#mc-domain-guide', el);
    const current = findApp(app.id) || app;
    if (!box) return;
    const domain = current.domains[0];
    if (!domain || !net) return setHTML(box, '');
    const port = current.port;
    const ip = net.publicIp || '(adresse IP publique introuvable)';
    return setHTML(
      box,
      html`<div class="alert info mc-guide">${icon('globe')}<div>
        <b>Connexion avec ${domain}</b>
        <ol class="guide">
          ${net.dnsAuto
            ? html`<li>Cloudflare : le panel crée l'enregistrement A <code>${domain}</code> → <code>${ip}</code> (« DNS uniquement »)${port !== 25565 ? html` et l'enregistrement SRV du port ${port}` : ''}, et le met à jour si votre adresse IP publique change.</li>`
            : html`<li>Cloudflare → votre domaine → DNS → <b>Add record</b> : type <code>A</code>, nom <code>${domain}</code>, IPv4 <code>${ip}</code>, proxy <b>désactivé</b> (nuage gris).${port !== 25565 ? html` Puis un enregistrement <code>SRV</code> : nom <code>_minecraft._tcp.${domain}</code>, priorité 0, poids 5, port ${port}, cible <code>${domain}</code>.` : ''} Pour que le panel s'en charge, reliez-le à Cloudflare (Paramètres → Tunnel Cloudflare, « Géré depuis le panel »).</li>`}
          ${boxStep(net, port)}
          <li>Les joueurs se connectent avec <code>${domain}</code>.</li>
        </ol>
      </div></div>`,
    );
  };
  const loadNet = () =>
    api
      .get(`/minecraft/network?app=${encodeURIComponent(app.id)}`)
      .then((n) => {
        net = n;
        if (page.active) drawGuide();
      })
      .catch(() => {});
  page.onCleanup(onAppsChange(() => drawGuide()));

  draw(null);
  limitPortField(el);
  mountDomainPicker($('.domain-picker', el));
  loadNet();
  fillVersions(el, mc.flavor);
  // limites de la machine (mémoire, cœurs) : connues après le premier chargement
  mcInfo(mc.flavor)
    .then((info) => {
      if (!page.active) return;
      const form = $('#settings-form', el);
      const keep = { ...readMcFields(form), name: form.name.value };
      const domains = $('#settings-form [name=domains]', el).value;
      draw({ memory: info.memory, cores: info.cores });
      $('#settings-form [name=name]', el).value = keep.name;
      mountDomainPicker($('.domain-picker', el), domains.split(',').filter(Boolean));
      limitPortField(el);
      fillVersions(el, keep.flavor);
      drawGuide();
      wire();
      if (!can(app, 'settings')) readOnly(el);
    })
    .catch(() => {});
  const wire = () => {
    const form = $('#settings-form', el);
    form.addEventListener('change', (e) => {
      if (e.target.name === 'mcFlavor') fillVersions(el, e.target.value);
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const restart = e.submitter?.dataset.restart === '1';
      const values = readMcFields(form);
      const error = $('.error-text', form);
      error.textContent = '';
      if (!(values.ramMax >= values.ramMin && values.ramMin >= 256)) {
        error.textContent = 'Mémoire : le minimum doit être inférieur ou égal au maximum';
        return;
      }
      if (!commitPendingDomains(form)) return;
      withBusy(e.submitter, async () => {
        const result = await api.patch(`/apps/${app.id}`, {
          name: form.name.value,
          mc: values,
          port: form.port.value || null,
          domains: form.domains.value,
          autoRestart: form.autoRestart.checked,
          startOnBoot: form.startOnBoot.checked,
        });
        if (restart) await api.post(`/apps/${app.id}/restart`).catch((err) => toast(err.message, 'err'));
        if (routingWarnings(result)) toast(restart ? 'Paramètres enregistrés, serveur redémarré' : 'Paramètres enregistrés');
        await refreshApps();
      });
    });
    wireDelete(el, app);
  };
  wire();
}

// ---- Paramètres d'un serveur FiveM ----------------------------------------------------------
function fivemSettings(el, page, app) {
  setHTML(
    el,
    html`<div class="stack">
      <form class="card" id="settings-form">
        <div class="card-header"><h2>${icon('sliders')} Configuration ${tip(html`Le port et les réglages s'appliquent au prochain redémarrage. Changer de gestion ou de version télécharge FXServer à nouveau (vos ressources et données sont gardées).<br />Dossier sur la machine : <code>${app.dir}</code>`)}</h2></div>
        <div class="card-body form-grid">
          <div class="field full"><label>Nom</label><input type="text" name="name" value="${app.name}" maxlength="60" /></div>
          ${fivemFieldsHTML(app.fivem)}
          <div class="field">
            <label for="mc-port">Port ${tip('Port du jeu (TCP et UDP). Pour jouer depuis Internet, il doit être ouvert dans votre box : Paramètres → Gestion de PORT peut s’en charger.')}</label>
            <input id="mc-port" type="number" name="port" value="${app.port || ''}" min="1024" max="65535" />
          </div>
          <div class="field domain-field">
            <label>Nom de domaine ${tip('Adresse que les joueurs tapent dans FiveM (F8 → connect) : un sous-domaine et le domaine. Le panel crée chez Cloudflare un enregistrement « DNS uniquement » vers l’adresse IP publique de votre box, tenu à jour si elle change.')}</label>
            ${domainPickerHTML(app.domains, { placeholder: 'rp', max: 1, app: app.id, kind: 'dns' })}
          </div>
          <div class="full">
            <label class="check">${toggle('autoRestart', app.autoRestart)}<span>Redémarrage automatique en cas de plantage ${tip('Relance le serveur s’il s’arrête de façon inattendue.')}</span></label>
            <label class="check">${toggle('startOnBoot', app.startOnBoot !== false)}<span>Démarrer avec la machine ${tip('Lance le serveur à chaque démarrage de la machine.')}</span></label>
          </div>
          <div class="full error-text"></div>
        </div>
        <div class="card-foot">
          <button class="btn" type="submit" data-restart="0">${icon('save')} Enregistrer</button>
          <button class="btn btn-primary" type="submit" data-restart="1">${icon('restart')} Enregistrer et redémarrer</button>
        </div>
      </form>
      ${dangerZone(app)}
    </div>`,
  );
  limitPortField(el);
  mountDomainPicker($('.domain-picker', el));
  const form = $('#settings-form', el);
  form.addEventListener('change', (e) => {
    // sans txAdmin, le nom du serveur se règle ici : le formulaire se redessine (valeurs gardées)
    if (e.target.name !== 'fxMode') return;
    const keep = { ...app, name: form.name.value, port: form.port.value, domains: form.domains.value.split(',').filter(Boolean), fivem: readFivemFields(form, app.fivem) };
    fivemSettings(el, page, keep);
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const restart = e.submitter?.dataset.restart === '1';
    const fivem = readFivemFields(form, app.fivem);
    const error = $('.error-text', form);
    error.textContent = '';
    if (fivem.mode === 'direct' && !fivem.licenseKey) {
      error.textContent = 'Sans txAdmin, la clé de licence est obligatoire (portal.cfx.re)';
      return;
    }
    if (!commitPendingDomains(form)) return;
    withBusy(e.submitter, async () => {
      const result = await api.patch(`/apps/${app.id}`, {
        name: form.name.value,
        fivem,
        port: form.port.value || null,
        domains: form.domains.value,
        autoRestart: form.autoRestart.checked,
        startOnBoot: form.startOnBoot.checked,
      });
      if (restart) await api.post(`/apps/${app.id}/restart`).catch((err) => toast(err.message, 'err'));
      if (routingWarnings(result)) toast(restart ? 'Paramètres enregistrés, serveur redémarré' : 'Paramètres enregistrés');
      await refreshApps();
    });
  });
  wireDelete(el, app);
}

// ---- Paramètres d'un NAS : son nom (le dossier se gère dans Fichiers, SFTP, lecteur réseau) -------------------
function nasSettings(el, page, app) {
  setHTML(
    el,
    html`<div class="stack">
      <form class="card" id="settings-form">
        <div class="card-header"><h2>${icon('sliders')} Configuration ${tip(html`Dossier sur la machine : <code>${app.dir}</code>`)}</h2></div>
        <div class="card-body form-grid">
          <div class="field full"><label>Nom</label><input type="text" name="name" value="${app.name}" maxlength="60" /></div>
          <div class="field"><label>Taille maximale ${tip('Fixée à la création du NAS : elle ne peut pas être changée.')}</label><div class="nas-space"><b>${app.quota ? formatBytes(app.quota) : 'sans limite'}</b> ${icon('lock')}</div></div>
        </div>
        <div class="card-foot"><button class="btn btn-primary" type="submit">${icon('save')} Enregistrer</button></div>
      </form>
      ${dangerZone(app)}
    </div>`,
  );
  $('#settings-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy($('[type=submit]', e.target), async () => {
      await api.patch(`/apps/${app.id}`, { name: e.target.name.value });
      toast('Paramètres enregistrés');
      await refreshApps();
    });
  });
  wireDelete(el, app);
}

// Paramètres d'une base de données : port, accès, mémoire cache (appliqués par un redémarrage), démarrage
function dbSettings(el, page, app) {
  const engine = DB_ENGINES[app.type];
  setHTML(
    el,
    html`<div class="stack">
      <form class="card" id="settings-form">
        <div class="card-header"><h2>${icon('sliders')} Configuration ${tip(html`Un changement de port, d’accès ou de mémoire redémarre la base si elle tournait.<br />Dossier sur la machine : <code>${app.dir}</code>`)}</h2></div>
        <div class="card-body form-grid">
          <div class="field full"><label>Nom</label><input type="text" name="name" value="${app.name}" maxlength="60" /></div>
          <div class="field">
            <label>Version ${tip('Fixée à la création. « Mettre à jour le serveur » (onglet Déploiement) installe les correctifs de cette version.')}</label>
            <div class="nas-space"><b>${app.dbInstalled ? `${engine} ${app.dbInstalled.version}` : app.db?.series === 'latest' ? `${engine} (dernière)` : `${engine} ${app.db?.series}`}</b> ${icon('lock')}</div>
          </div>
          <div class="field">
            <label for="db-port">Port ${tip(`Port où les applications se connectent (${app.type === 'mongodb' ? 27017 : 3306} : port habituel de ${engine}). Pensez à le changer aussi dans leurs chaînes de connexion.`)}</label>
            <input id="db-port" type="number" name="port" value="${app.port || ''}" min="1024" max="65535" />
          </div>
          <div class="field">
            <label for="db-access">Accès ${tip('Cette machine : seules les applications du panel se connectent. Réseau local : aussi les autres appareils de votre réseau. La base n’est jamais ouverte sur Internet.')}</label>
            <select id="db-access" name="access">
              <option value="local" ${app.db?.access === 'local' ? 'selected' : ''}>Cette machine</option>
              <option value="lan" ${app.db?.access === 'lan' ? 'selected' : ''}>Réseau local</option>
            </select>
          </div>
          <div class="field">
            <label for="db-cache">Mémoire cache ${tip(app.type !== 'mongodb' ? 'Mémoire gardée pour les données les plus lues (innodb_buffer_pool_size).' : 'Mémoire gardée pour les données les plus lues (cache WiredTiger).')}</label>
            <div class="input-unit"><input id="db-cache" type="number" name="cacheMb" value="${app.db?.cacheMb || 256}" min="128" step="64" /><span>Mo</span></div>
          </div>
          <div class="full">
            <label class="check">${toggle('autoRestart', app.autoRestart)}<span>Redémarrage automatique en cas de plantage ${tip('Relance la base si elle s’arrête de façon inattendue.')}</span></label>
            <label class="check">${toggle('startOnBoot', app.startOnBoot !== false)}<span>Démarrer avec la machine ${tip('Lance la base à chaque démarrage de la machine : vos sites et bots la retrouvent tout de suite.')}</span></label>
          </div>
        </div>
        <div class="card-foot"><button class="btn btn-primary" type="submit">${icon('save')} Enregistrer</button></div>
      </form>
      ${dangerZone(app)}
    </div>`,
  );
  $('#settings-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const body = {
      name: form.name.value,
      port: form.port.value || null,
      db: { access: form.access.value, cacheMb: Number(form.cacheMb.value) },
      autoRestart: form.autoRestart.checked,
      startOnBoot: form.startOnBoot.checked,
    };
    withBusy($('[type=submit]', form), async () => {
      await api.patch(`/apps/${app.id}`, body);
      toast('Paramètres enregistrés');
      await refreshApps();
    });
  });
  wireDelete(el, app);
}

// ---- Ports d'un serveur de jeu ---------------------------------------------------------------
// Le port du jeu et 15 ports attitrés (plugins, voix, RCON, txAdmin…) : description, protocole, sous-domaine web
// (publié en HTTPS par le tunnel Cloudflare, sans port visible) et interrupteur d'ouverture dans la box. Un port fermé de
// force par un administrateur (Paramètres → Gestion de PORT) reste fermé jusqu'à ce qu'il le rouvre.
const PROTO_LABELS = { tcp: 'TCP', udp: 'UDP', both: 'TCP + UDP' };
async function portsTab(el, page, app) {
  let data = await api.get(`/apps/${app.id}/ports`);
  if (!page.active) return;
  const editable = can(app, 'settings');
  const BOX = { ok: ['st-running', 'Ouvert'], manual: ['st-restarting', 'À ouvrir à la main'], off: ['', 'Non géré'], error: ['st-crashed', 'Erreur'], conflict: ['st-crashed', 'Conflit'] };
  const boxBadge = (x) => {
    if (x.blocked) return html`<span class="badge plain">${icon('lock')} Fermé par un admin</span>`;
    const [cls, label] = x.open ? BOX[x.status] || ['st-restarting', 'Ouverture…'] : ['', 'Fermé'];
    return html`<span class="badge ${cls}">${label}</span>`;
  };
  const switchFor = (x) =>
    html`<span title="${x.blocked ? 'Fermé de force par un administrateur : lui seul peut le rouvrir' : x.open ? 'Fermer dans la box' : 'Ouvrir dans la box'}">${toggle(`open-${x.port}`, x.open && !x.blocked, { sm: true, disabled: !editable || x.blocked, label: `Ouvrir le port ${x.port} dans la box` })}</span>`;
  const draw = () =>
    setHTML(
      el,
      html`<form class="card" id="ports-form">
        <div class="card-header">
          <h2>${icon('router')} Ports ${tip(html`Le port du jeu et ${data.extraPorts.length} ports réservés à ce serveur : aucune autre application ne les prend. Donnez à chacun une description (plugin, chat vocal, RCON…) et son protocole, puis ouvrez dans la box ceux qui doivent être joignables depuis Internet avec leur interrupteur. Un administrateur peut fermer un port de force : il reste alors fermé jusqu'à ce qu'il le rouvre.<br /><br /><b>Sous-domaine web</b> : pour une page web (txAdmin, carte du monde…), le port est publié en HTTPS par le tunnel Cloudflare sur ce nom, sans ouvrir de port ni l'afficher. Le serveur reçoit la liste des ports dans la variable <code>ASTRA_EXTRA_PORTS</code>.`)}</h2>
          <span class="spacer"></span>
          ${isAdmin() ? html`<a class="btn btn-ghost btn-sm" href="/settings/ports">${icon('router')} Gestion de PORT</a>` : ''}
          ${editable ? '' : html`<span class="badge plain">${icon('lock')} Lecture seule</span>`}
        </div>
        ${data.boxManaged ? '' : html`<div class="alert info port-alert">${icon('info')}<div>L'ouverture automatique des ports est désactivée${isAdmin() ? html` (<a href="/settings/ports">Gestion de PORT</a>)` : ''} : les ports à ouvrir se créent à la main dans la box.</div></div>`}
        <div class="fm-scroll">
          <table class="table compact ports-extra">
            <thead><tr><th>Port</th><th>Protocole</th><th>Description</th><th>Sous-domaine web</th><th>Box</th><th>Ouvert</th></tr></thead>
            <tbody>
              <tr class="port-main" data-port="${data.main.port}">
                <td><b>${data.main.port}</b></td>
                <td>${app.type === 'fivem' ? 'TCP + UDP' : 'TCP'}</td>
                <td class="muted">Port du jeu</td>
                <td class="muted mono">${data.domain || '—'}</td>
                <td class="box-cell">${boxBadge(data.main)}</td>
                <td>${switchFor(data.main)}</td>
              </tr>
              ${data.extraPorts.map(
                (x, i) => html`<tr data-port="${x.port}">
                  <td><b>${x.port}</b></td>
                  <td><select name="proto-${i}" ${editable ? '' : 'disabled'}>${Object.entries(PROTO_LABELS).map(([id, label]) => html`<option value="${id}" ${id === x.proto ? 'selected' : ''}>${label}</option>`)}</select></td>
                  <td><input type="text" name="label-${i}" value="${x.label}" maxlength="60" placeholder="Port ${i + 1}" ${editable ? '' : 'disabled'} /></td>
                  <td>
                    <input type="text" name="web-${i}" class="mono" value="${x.web || ''}" placeholder="${data.domain ? `nom-${data.domain.split('.')[0]}.${data.domain.split('.').slice(1).join('.')}` : 'aucun'}" spellcheck="false" autocomplete="off" ${editable ? '' : 'disabled'} />
                    <div class="domain-check" data-web-check hidden></div>
                    ${x.web ? html`<a class="hint web-link" href="https://${x.web}" target="_blank" rel="noopener">${icon('external')} Ouvrir</a>` : ''}
                  </td>
                  <td class="box-cell">${boxBadge(x)}</td>
                  <td>${switchFor(x)}</td>
                </tr>`,
              )}
            </tbody>
          </table>
        </div>
        ${editable ? html`<div class="card-foot"><button class="btn btn-primary" type="submit">${icon('save')} Enregistrer</button></div>` : ''}
      </form>`,
    );
  draw();

  // interrupteur : enregistré tout de suite
  el.addEventListener('change', (e) => {
    const m = /^open-(\d+)$/.exec(e.target.name || '');
    if (!m) return;
    const input = e.target;
    withBusy(input, async () => {
      try {
        await api.patch(`/apps/${app.id}/ports/open`, { port: Number(m[1]), open: input.checked });
        toast(input.checked ? `Port ${m[1]} ouvert` : `Port ${m[1]} fermé`);
      } catch (err) {
        input.checked = !input.checked;
        throw err;
      }
      data = await api.get(`/apps/${app.id}/ports`);
      if (page.active) draw();
    });
  });
  // sous-domaine web : disponibilité vérifiée en quittant le champ
  el.addEventListener('focusout', async (e) => {
    const input = e.target.closest('input[name^="web-"]');
    if (!input) return;
    const box = input.parentElement.querySelector('[data-web-check]');
    const name = input.value.trim().toLowerCase();
    if (!name) {
      box.hidden = true;
      return;
    }
    const r = await api.get(`/domains/check?${new URLSearchParams({ name, app: app.id, kind: 'http' })}`).catch(() => null);
    if (!r || !page.active) return;
    const cls = r.status === 'ok' ? 'ok' : r.status === 'taken' || r.status === 'invalid' ? 'err' : 'warn';
    box.hidden = false;
    box.className = `domain-check ${cls}`;
    setHTML(box, html`${icon(cls === 'ok' ? 'check' : cls === 'err' ? 'x' : 'alert')}<span>${r.message}</span>`);
  });
  el.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    const list = data.extraPorts.map((x, i) => ({ port: x.port, label: form[`label-${i}`].value, proto: form[`proto-${i}`].value, web: form[`web-${i}`].value.trim() }));
    withBusy($('[type=submit]', form), async () => {
      const result = await api.patch(`/apps/${app.id}/ports`, { ports: list });
      if (routingWarnings(result)) toast('Ports enregistrés');
      data = await api.get(`/apps/${app.id}/ports`);
      await refreshApps();
      if (page.active) draw();
    });
  });
  // la colonne « Box » suit la synchronisation avec la box
  const timer = setInterval(async () => {
    const next = await api.get(`/apps/${app.id}/ports`).catch(() => null);
    if (!next || !page.active) return;
    data = { ...data, main: next.main, extraPorts: data.extraPorts.map((x) => ({ ...x, ...pick(next.extraPorts.find((n) => n.port === x.port)) })) };
    for (const x of [next.main, ...next.extraPorts]) {
      const cell = el.querySelector(`tr[data-port="${x.port}"] .box-cell`);
      if (cell) setHTML(cell, boxBadge(x));
    }
  }, 10_000);
  const pick = (n) => (n ? { status: n.status, open: n.open, blocked: n.blocked } : {});
  page.onCleanup(() => clearInterval(timer));
}

// ---- Statistiques d'un NAS : place occupée en direct, historique, disque ------------------------------
const NAS_RANGES = [
  { id: '1h', label: '1 h', span: 3600_000 },
  { id: '24h', label: '24 h', span: 86_400_000 },
  { id: '7j', label: '7 j', span: 7 * 86_400_000 },
  { id: '30j', label: '30 j', span: 30 * 86_400_000 },
];
const NAS_RANGE_KEY = 'astra.nas-range';
const NAS_POLL = 3000;
const ago = (ms) => {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 3) return 'à l’instant';
  if (sec < 60) return `il y a ${sec} s`;
  const min = Math.round(sec / 60);
  return min < 60 ? `il y a ${min} min` : `il y a ${Math.round(min / 60)} h`;
};

async function nasStatsTab(el, page, app) {
  let range = null;
  try {
    range = localStorage.getItem(NAS_RANGE_KEY);
  } catch {
    range = null;
  }
  if (!NAS_RANGES.some((r) => r.id === range)) range = '1h';
  let data = null;
  let skew = 0; // horloge du serveur - horloge du navigateur
  let drawnKey = '';

  setHTML(
    el,
    html`<div class="stack">
      <div data-nas-error></div>
      <div class="grid stats app-stats" id="nas-tiles"></div>
      <div class="section-title">
        <h2>Place occupée ${tip('Taille du dossier du NAS. En direct pendant que cette page est ouverte (nouvelle mesure toutes les quelques secondes) ; un point par heure le reste du temps, conservé 30 jours.')}</h2>
        <div class="segmented" role="group" aria-label="Période affichée">
          ${NAS_RANGES.map((r) => html`<button type="button" data-range="${r.id}" aria-pressed="${r.id === range}">${r.label}</button>`)}
        </div>
      </div>
      <div class="card chart-card" data-series="disk"><div class="chart-head"><h3>${icon('folder')} Place occupée</h3><span class="chart-summary"></span></div><div class="chart-body" id="nas-chart"></div></div>
    </div>`,
  );
  const known = (v) => v !== null && v !== undefined;

  function drawTiles() {
    const tile = (ic, title, value, detail) => html`<div class="card stat"><div class="label">${icon(ic)} ${title}</div><div class="value">${value}</div><div class="detail">${detail}</div></div>`;
    const disk = data.disk;
    const now = Date.now() + skew;
    setHTML($('#nas-tiles', el), [
      tile('folder', 'Place occupée', known(data.size) ? formatBytes(data.size) : '—', known(data.files) ? `${data.files.toLocaleString('fr-FR')} fichier${data.files > 1 ? 's' : ''}` : 'calcul en cours…'),
      data.quota
        ? tile('disk', 'Taille maximale', formatBytes(data.quota), known(data.size) ? `${formatBytes(Math.max(0, data.quota - data.size))} encore libres` : '')
        : tile('disk', 'Espace libre', disk ? formatBytes(disk.free) : '—', disk ? `sur ${formatBytes(disk.total)}` : ''),
      data.quota
        ? tile('activity', 'NAS rempli à', known(data.size) ? formatPercent((data.size / data.quota) * 100) : '—', disk ? `disque : ${formatBytes(disk.free)} libres` : '')
        : tile('activity', 'Disque utilisé', disk ? formatPercent((1 - disk.free / disk.total) * 100) : '—', disk?.mount ? disk.mount : ''),
      tile('clock', 'Dernière mesure', data.at ? ago(now - data.at) : '—', document.hidden ? html`<span class="badge">En pause</span>` : html`<span class="badge st-running">En direct</span>`),
    ]);
  }

  function drawChart() {
    const r = NAS_RANGES.find((x) => x.id === range);
    const end = Date.now() + skew;
    const start = end - r.span;
    // historique horaire + mesures en direct ; la place occupée est un niveau : la valeur connue avant le début de la
    // période vaut aussi au début
    const all = [...(data.history || []), ...(data.recent || [])].sort((a, b) => a[0] - b[0]).filter((p, i, arr) => !i || p[0] !== arr[i - 1][0]);
    const before = all.filter((p) => p[0] < start).at(-1);
    const points = [...(before ? [[start, before[1]]] : []), ...all.filter((p) => p[0] >= start)];
    const values = points.map((p) => p[1]);
    const card = $('#nas-chart', el).closest('.chart-card');
    $('.chart-summary', card).textContent = values.length ? `Actuel ${formatBytes(values.at(-1))} · min. ${formatBytes(Math.min(...values))} · max. ${formatBytes(Math.max(...values))}` : '';
    renderLineChart($('#nas-chart', el), {
      points,
      start,
      end,
      step: r.span, // pas d'interruption : entre deux mesures, la place occupée ne disparaît pas
      // échelle adaptée aux valeurs (sinon quelques Mo dans un NAS de 2 To resteraient collés en bas), au plus la taille maximale
      domain: [0, Math.min(data.quota || Infinity, Math.max(1024, ...values) * 1.25)],
      format: (v) => formatBytes(v),
      label: `Place occupée par ${app.name} sur ${r.label}`,
    });
  }

  function draw() {
    if (!data || !page.active) return;
    setHTML($('[data-nas-error]', el), data.error ? html`<div class="alert err">${icon('alert')}<div>${data.error}</div></div>` : '');
    drawTiles();
    // la courbe n'est redessinée que si elle change (sinon l'infobulle sous la souris disparaîtrait)
    const key = `${range}|${data.at}|${data.size}|${range === '1h' ? '' : Math.floor(Date.now() / 60_000)}`;
    if (key !== drawnKey) {
      drawnKey = key;
      drawChart();
    }
  }

  let timer = null;
  async function load() {
    clearTimeout(timer);
    if (!page.active) return;
    // onglet du navigateur caché : pas de mesure
    if (!document.hidden) {
      try {
        const next = await api.get(`/apps/${app.id}/storage-stats?live=1`);
        if (!page.active) return;
        skew = next.now ? next.now - Date.now() : 0;
        data = next;
      } catch (err) {
        data = { ...(data || {}), error: err.message };
      }
      draw();
    }
    if (page.active) timer = setTimeout(load, NAS_POLL);
  }

  el.querySelector('.segmented').addEventListener('click', (e) => {
    const button = e.target.closest('[data-range]');
    if (!button || button.dataset.range === range) return;
    range = button.dataset.range;
    try {
      localStorage.setItem(NAS_RANGE_KEY, range);
    } catch {
      // stockage indisponible
    }
    el.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === range)));
    draw();
  });
  const onVisible = () => {
    if (!document.hidden) load();
    else if (data) drawTiles();
  };
  document.addEventListener('visibilitychange', onVisible);
  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      drawnKey = '';
      draw();
    }, 150);
  };
  window.addEventListener('resize', onResize);
  page.onCleanup(() => {
    clearTimeout(timer);
    clearTimeout(resizeTimer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('resize', onResize);
  });
  await load();
}

function dangerZone(app) {
  return isAdmin() || (app.ownerId === state.user.id && state.user.perms?.deleteOwn)
    ? html`<div class="card">
        <div class="card-header danger-head"><h2>${icon('alert')} Zone dangereuse</h2></div>
        <div class="card-body row">
          <div>
            <div class="label">Supprimer l'application ${tip('Arrête l’application et supprime définitivement ses fichiers et ses journaux.')}</div>
          </div>
          <span class="spacer"></span>
          <button class="btn btn-danger" data-delete>${icon('trash')} Supprimer</button>
        </div>
      </div>`
    : '';
}

function wireDelete(el, app) {
  $('[data-delete]', el)?.addEventListener('click', async () => {
    const result = await modal({
      title: `Supprimer « ${app.name} » ?`,
      danger: true,
      confirmLabel: 'Supprimer définitivement',
      body: html`<p>${app.type === 'nas' ? 'Toutes les données du NAS seront supprimées définitivement.' : isDatabase(app.type) ? 'Toutes les bases et leurs données seront supprimées définitivement.' : 'Tous les fichiers de l’application seront effacés.'} Cette action est irréversible.</p>
        <div class="field"><label>Tapez <b>${app.name}</b> pour confirmer</label><input type="text" name="confirm" autocomplete="off" /></div>`,
      onConfirm: async (values) => {
        if (values.confirm !== app.name) throw new Error('Le nom ne correspond pas');
        await api.del(`/apps/${app.id}`);
        return true;
      },
    });
    if (!result) return;
    toast(`« ${app.name} » a été supprimée`);
    await refreshApps();
    navigate('/home');
  });
}

// ---- Utilisateurs de l'application ---------------------------------------------------
// Le créateur est toujours en tête de liste et ne peut pas être retiré. Les administrateurs voient toutes les
// applications : ils n'apparaissent pas dans la liste (sauf s'ils ont créé l'application). Seuls eux la modifient.
async function usersTab(el, page, app) {
  let info = await api.get(`/apps/${app.id}/members`);
  if (!page.active) return;
  let openPerms = null; // membre dont les droits sont dépliés
  const draw = () => {
    const { owner, members, candidates, canManage } = info;
    // base de données : le droit « variables » donne l'onglet Connexion (identifiants)
    const permLabels = isDatabase(app.type) ? { ...info.permLabels, env: 'Voir les identifiants (Connexion)' } : info.permLabels;
    // NAS : seuls les droits qui ont un sens (fichiers, paramètres, statistiques)
    const permKeys = Object.keys(permLabels || {}).filter((k) => app.type !== 'nas' || ['files', 'settings', 'stats'].includes(k));
    setHTML(
      el,
      html`<div class="card">
        <div class="card-header">
          <h2>${icon('users')} Utilisateurs de l'application ${tip(
            html`Ces comptes voient l'application. Leurs droits (console, démarrage, fichiers, variables, déploiement, paramètres, statistiques) se règlent un par un avec « Droits » ; un nouveau membre les a tous.
              Le créateur a tous les droits et ne peut pas être retiré. Les administrateurs ont accès à toutes les applications et n'apparaissent pas dans cette liste.
              ${canManage ? '' : html`<br /><br />Seuls les administrateurs peuvent modifier cette liste : demandez-leur de donner l'accès à quelqu'un.`}`,
          )}</h2>
          <span class="spacer"></span>
          <span class="badge plain">${1 + members.length} compte${members.length ? 's' : ''}</span>
        </div>
        <div class="card-body">
          <ul class="member-list">
            <li class="member owner">
              ${owner?.deleted || !owner ? html`<div class="avatar">${icon('user')}</div>` : avatar(owner)}
              <div class="member-name">
                ${owner?.deleted ? html`<span class="muted">Compte supprimé</span>` : owner ? html`<b>${owner.username}</b>` : html`<span class="muted">Créateur inconnu</span>`}
                ${owner?.id === state.user.id ? html` <span class="faint">(vous)</span>` : ''}
              </div>
              <span class="badge accent">${icon('lock')} Créateur</span>
            </li>
            ${members.map(
              (m) => html`<li class="member">
                ${avatar(m)}
                <div class="member-name"><b>${m.username}</b>${m.id === state.user.id ? html` <span class="faint">(vous)</span>` : ''}
                  <div class="member-perms">${permKeys.filter((k) => m.perms?.[k]).map((k) => html`<span class="perm-pill">${permLabels[k]}</span>`)}${permKeys.some((k) => m.perms?.[k]) ? '' : html`<span class="faint">Aucun droit</span>`}</div>
                </div>
                ${canManage
                  ? html`<button class="btn btn-ghost btn-sm" data-perms="${m.id}" aria-expanded="${openPerms === m.id}">${icon('shield')} Droits</button>
                      <button class="btn btn-ghost btn-sm" data-remove="${m.id}" data-name="${m.username}">${icon('x')} Retirer</button>`
                  : ''}
                ${canManage && openPerms === m.id
                  ? html`<div class="member-perm-edit">
                      ${permKeys.map((k) => html`<label class="check">${toggle(`perm-${k}`, Boolean(m.perms?.[k]), { sm: true, label: permLabels[k] })}<span>${permLabels[k]}</span></label>`)}
                    </div>`
                  : ''}
              </li>`,
            )}
          </ul>
        </div>
        ${canManage
          ? candidates.length
            ? html`<form class="card-foot member-add" id="member-form">
                <label class="muted nowrap" for="member-user">${icon('userPlus')} Ajouter</label>
                <select id="member-user" name="userId" required>
                  <option value="">Choisir un utilisateur…</option>
                  ${candidates.map((c) => html`<option value="${c.id}">${c.username}</option>`)}
                </select>
                <button class="btn btn-primary" type="submit">${icon('plus')} Donner l'accès</button>
              </form>`
            : html`<div class="card-foot"><span class="muted">Tous les utilisateurs ont déjà accès</span>${isAdmin() ? tip(html`Pour donner accès à quelqu'un d'autre, créez d'abord son compte dans <a href="/settings/utilisateurs">Paramètres → Utilisateurs</a>.`) : ''}</div>`
          : ''}
      </div>`,
    );

    $('#member-form', el)?.addEventListener('submit', (e) => {
      e.preventDefault();
      const userId = e.target.userId.value;
      if (!userId) return;
      withBusy($('[type=submit]', e.target), async () => {
        info = await api.post(`/apps/${app.id}/members`, { userId });
        if (!page.active) return;
        draw();
        toast('Accès donné');
      });
    });
    el.querySelectorAll('[data-perms]').forEach((button) =>
      button.addEventListener('click', () => {
        openPerms = openPerms === button.dataset.perms ? null : button.dataset.perms;
        draw();
      }),
    );
    // un droit coché ou décoché : enregistré tout de suite
    el.querySelector('.member-perm-edit')?.addEventListener('change', (e) => {
      const key = e.target.name?.replace(/^perm-/, '');
      if (!key || !openPerms) return;
      withBusy(e.target, async () => {
        info = await api.patch(`/apps/${app.id}/members/${encodeURIComponent(openPerms)}`, { perms: { [key]: e.target.checked } });
        if (!page.active) return;
        draw();
        toast('Droits enregistrés');
      });
    });
    el.querySelectorAll('[data-remove]').forEach((button) =>
      button.addEventListener('click', async () => {
        const { remove, name } = button.dataset;
        if (!(await confirmDialog(`Retirer « ${name} » ?`, `${name} ne verra plus cette application et ne pourra plus y accéder.`, { danger: true, confirmLabel: 'Retirer' }))) return;
        await withBusy(button, async () => {
          info = await api.del(`/apps/${app.id}/members/${encodeURIComponent(remove)}`);
          if (!page.active) return;
          draw();
          toast('Accès retiré');
        });
      }),
    );
  };
  draw();
}
