import { api } from '../api.js';
import { isAdmin, refreshApps, state } from '../state.js';
import { openOverlay, stepsAt } from '../overlay.js';
import { $, formatBytes, html, icon, pageHero, routingWarnings, setHTML, tip, toast, toggle } from '../ui.js';
import { fillVersions, limitPortField, mcFieldsHTML, readMcFields } from '../minecraft-ui.js';
import { fivemFieldsHTML, fivemInfo, readFivemFields } from '../fivem-ui.js';
import { commitPendingDomains, domainPickerHTML, mountDomainPicker } from '../domain-picker.js';
import { navigate } from '../router.js';

const TYPES = [
  { id: 'bot', title: 'Bot Discord', desc: 'Un bot discord.js ou discord.py, ou tout programme Node.js ou Python sans site web. Choisissez le langage à l’étape 2.', icon: 'bot', placeholder: 'Mon super bot' },
  { id: 'node', title: 'Site Node.js', desc: 'Express, Fastify, Next.js… Le port est fourni via la variable PORT.', icon: 'globe', placeholder: 'Mon site' },
  { id: 'static', title: 'Site statique', desc: 'HTML / CSS / JS, ou le résultat d’un build (Vite, React…).', icon: 'layers', placeholder: 'Mon site' },
  { id: 'game', title: 'Serveur de jeu', desc: 'Minecraft (Paper, Forge, Vanilla) ou FiveM : le panel télécharge le serveur, puis le démarre. Choisissez le jeu à l’étape 2.', icon: 'cube', placeholder: 'Mon serveur' },
  { id: 'database', title: 'Base de données', desc: 'MongoDB, MySQL ou MariaDB : le panel télécharge le serveur de base de données, crée le compte « admin » et le démarre. Choisissez le moteur à l’étape 2.', icon: 'database', placeholder: 'Ma base' },
  { id: 'nas', title: 'NAS', desc: 'Un dossier de stockage, sans programme : fichiers, SFTP et lecteur réseau. Réservé aux administrateurs.', icon: 'disk', placeholder: 'Mon NAS' },
];
const GAMES = [
  { id: 'minecraft', title: 'Minecraft', desc: 'Java Edition · Paper, Forge, Vanilla', icon: 'cube' },
  { id: 'fivem', title: 'FiveM', desc: 'GTA V · txAdmin ou server.cfg', icon: 'car' },
];
// langage d'un bot : commandes proposées par défaut
const LANGS = [
  { id: 'node', title: 'Node.js', desc: 'discord.js · package.json', icon: 'nodejs', start: 'npm start', install: 'npm install' },
  { id: 'python', title: 'Python', desc: 'discord.py · requirements.txt', icon: 'python', start: 'python3 main.py', install: 'pip install -r requirements.txt' },
];
const ENGINES = [
  { id: 'mongodb', title: 'MongoDB', desc: 'Sites et bots', icon: 'leaf', port: 27017 },
  { id: 'mysql', title: 'MySQL', desc: 'Serveurs FiveM', icon: 'database', port: 3306 },
  { id: 'mariadb', title: 'MariaDB', desc: 'Compatible MySQL', icon: 'waves', port: 3306 },
];
const SERIES_TIPS = {
  mongodb: 'Versions de MongoDB Community pour le système de cette machine.',
  mysql: 'Versions LTS (support long) de MySQL Community.',
  mariadb: 'Versions LTS (support long) de MariaDB Community Server, pour PC (x86-64).',
};
// types que ce compte peut créer (Paramètres → Utilisateurs) ; NAS : administrateurs seulement
const allowedTypes = () => state.user?.perms?.createTypes || ['bot', 'node', 'static', 'minecraft', 'fivem', 'mongodb', 'mysql', 'mariadb'];
// nom de domaine obligatoire pour ce compte (Paramètres → Utilisateurs → Permissions)
const mustDomain = () => Boolean(state.user?.perms?.requireDomain);
const domainNote = () => html`<span class="faint">(${mustDomain() ? 'obligatoire' : 'optionnel'})</span>`;
const canCreate = (id) =>
  id === 'nas' ? isAdmin() : id === 'game' ? GAMES.some((g) => allowedTypes().includes(g.id)) : id === 'database' ? ENGINES.some((d) => allowedTypes().includes(d.id)) : allowedTypes().includes(id);

const langOf = (id) => LANGS.find((l) => l.id === id) || LANGS[0];
const defaultStart = (type, lang) => (type === 'static' ? '' : type === 'bot' ? langOf(lang).start : 'npm start');
const defaultInstall = (type, lang) => (type === 'bot' ? langOf(lang).install : 'npm install');

// L'application est créée avec un dossier vide : le code s'ajoute ensuite depuis ses onglets « Fichiers » ou
// « Déploiement » (dépôt Git, archive), et ses variables (.env) depuis l'onglet « Variables ».
export function renderNewApp(view) {
  // Les écouteurs sont posés sur `root`, qui disparaît quand on change de page.
  const root = document.createElement('div');
  view.replaceChildren(root);
  const types = TYPES.filter((t) => canCreate(t.id));
  const f = {
    name: '',
    type: types[0]?.id || 'bot',
    game: GAMES.find((g) => allowedTypes().includes(g.id))?.id || 'minecraft',
    fivem: { mode: 'txadmin', build: 'recommended', licenseKey: '', hostname: '', maxClients: 48 },
    // base de données : moteur, version (série), accès, mémoire cache en Mo
    db: { engine: ENGINES.find((d) => allowedTypes().includes(d.id))?.id || 'mongodb', series: 'latest', access: 'local', cacheMb: 256 },
    quotaGb: '',
    lang: 'node', // bot : Node.js ou Python
    startCommand: defaultStart('bot'),
    startTouched: false,
    installCommand: 'npm install',
    installTouched: false,
    buildCommand: '',
    staticDir: '.',
    spa: false,
    port: '',
    domains: '',
    autoRestart: true,
    startOnBoot: true,
    // serveur Minecraft (mémoire en Mo)
    mc: { flavor: 'paper', version: 'latest', ramMin: 1024, ramMax: 2048, cores: 0 },
    eula: false,
  };
  let machine = null; // mémoire et cœurs de la machine, connus après le premier chargement des versions
  let fivem = null; // FiveM disponible sur cette machine (processeur x86-64) ?
  let nasSpace = null; // NAS : place libre du disque où il sera créé
  const dbVersions = {}; // base de données : versions proposées par moteur ({ series, memory } ou { error })
  const loadDbVersions = () => {
    const engine = f.db.engine;
    if (f.type !== 'database' || dbVersions[engine]) return;
    dbVersions[engine] = { loading: true };
    api
      .get(`/databases/versions?engine=${engine}`)
      .then((r) => (dbVersions[engine] = r))
      .catch((err) => (dbVersions[engine] = { error: err.message }))
      .finally(() => {
        if (f.type === 'database' && f.db.engine === engine) {
          keep();
          render();
        }
      });
  };
  const loadNasSpace = () => {
    if (f.type !== 'nas' || nasSpace) return;
    api
      .get('/nas/space')
      .then((r) => {
        nasSpace = r;
        if (f.type === 'nas') render();
      })
      .catch(() => {});
  };
  fivemInfo()
    .then((i) => {
      fivem = i;
      if (f.type === 'game') {
        keep();
        render();
        loadVersions();
      }
    })
    .catch(() => {});

  function render() {
    if (!types.length) {
      setHTML(
        root,
        html`<a class="back" href="/home">${icon('back')} Tableau de bord</a>
          <div class="card empty"><h2>${icon('lock')} Création impossible</h2><p>Votre compte n'a pas le droit de créer des applications. Demandez-le à un administrateur.</p></div>`,
      );
      return;
    }
    const type = TYPES.find((t) => t.id === f.type);
    const isStatic = f.type === 'static';
    const isGame = f.type === 'game';
    const isMc = isGame && f.game === 'minecraft';
    const isFx = isGame && f.game === 'fivem';
    const isNas = f.type === 'nas';
    const isDb = f.type === 'database';
    const isBot = f.type === 'bot';
    const isPy = isBot && f.lang === 'python';
    const engine = ENGINES.find((d) => d.id === f.db.engine);
    const versions = dbVersions[f.db.engine];
    const hasPort = (f.type === 'node' || isStatic);
    const gameDisabled = (g) => !allowedTypes().includes(g.id) || (g.id === 'fivem' && fivem && !fivem.supported);
    setHTML(
      root,
      html`<a class="back" href="/home">${icon('back')} Tableau de bord</a>
        ${pageHero({
          icon: 'plus',
          tone: 'green',
          title: 'Nouvelle application',
          info: 'Le dossier de l’application est créé vide : ajoutez ensuite votre code dans son onglet « Fichiers », ou depuis un dépôt Git ou une archive dans l’onglet « Déploiement ». Les variables d’environnement (.env) se gèrent dans l’onglet « Variables ».',
        })}
        <form id="new-app" class="stack new-app" novalidate>
          <div class="card">
            <div class="card-header"><h2><span class="step-num">1</span> Application</h2></div>
            <div class="card-body new-app-id">
              <div class="field">
                <label for="na-name">Nom</label>
                <input id="na-name" type="text" name="name" class="new-app-name" value="${f.name}" placeholder="${type.placeholder}" maxlength="60" autocomplete="off" />
              </div>
              <div class="field">
                <label for="na-type" id="na-type-label">Type d'application ${tip(type.desc)}</label>
                <div class="type-picker">
                  <button type="button" class="type-picker-btn" id="na-type" aria-haspopup="listbox" aria-expanded="false" aria-labelledby="na-type-label na-type">
                    <span class="app-icon ${f.type}">${icon(type.icon)}</span>
                    <span class="type-picker-value">${type.title}</span>
                    <span class="type-select-caret">${icon('chevronDown')}</span>
                  </button>
                  <ul class="type-picker-list" role="listbox" aria-labelledby="na-type-label" hidden>
                    ${types.map(
                      (t) => html`<li role="option" data-type="${t.id}" aria-selected="${t.id === f.type}" tabindex="-1">
                        <span class="app-icon ${t.id}">${icon(t.icon)}</span>
                        <span class="type-picker-name">${t.title}</span>
                        <span class="type-picker-check">${icon('check')}</span>
                      </li>`,
                    )}
                  </ul>
                </div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-header"><h2><span class="step-num">2</span> Configuration ${isNas ? tip('Un NAS est un dossier, sans programme à lancer : ses fichiers se gèrent dans l’onglet Fichiers, par SFTP ou en lecteur réseau. Son disque se choisit dans Paramètres → Général → Emplacement des applications.') : ''}</h2></div>
            <div class="card-body form-grid">
              ${isGame
                ? html`<div class="field full">
                    <label>Jeu ${tip('Le serveur et ses options dépendent du jeu. Chaque serveur reçoit aussi 15 ports attitrés (onglet Ports), à ouvrir dans la box au besoin.')}</label>
                    <div class="choices game-choices">
                      ${GAMES.map(
                        (g) => html`<button type="button" class="choice ${g.id === f.game ? 'selected' : ''}" data-game="${g.id}" ${gameDisabled(g) ? 'disabled' : ''} title="${g.id === 'fivem' && fivem && !fivem.supported ? 'FiveM ne fonctionne que sur un processeur x86-64 (PC), pas sur ARM (Raspberry Pi)' : !allowedTypes().includes(g.id) ? 'Votre compte ne peut pas créer ce type de serveur' : ''}">
                          <div class="t"><span class="app-icon ${g.id}">${icon(g.icon)}</span> ${g.title}</div>
                          <div class="d">${g.desc}</div>
                        </button>`,
                      )}
                    </div>
                  </div>`
                : ''}
              ${isFx
                ? html`${fivemFieldsHTML(f.fivem)}
                    <div class="field">
                      <label for="mc-port">Port ${tip('Port du jeu (TCP et UDP ; 30120 : port habituel de FiveM). Pour jouer depuis Internet, il doit être ouvert dans votre box : Paramètres → Gestion de PORT peut s’en charger.')}</label>
                      <input id="mc-port" type="number" name="port" value="${f.port}" placeholder="Automatique (30120)" min="1024" max="65535" />
                    </div>
                    <div class="field domain-field">
                      <label>Nom de domaine ${domainNote()} ${tip('Adresse que les joueurs tapent dans FiveM (F8 → connect), par exemple rp.mondomaine.fr : un sous-domaine et le domaine. Le panel crée chez Cloudflare un enregistrement « DNS uniquement » vers l’adresse IP publique de votre box.')}</label>
                      ${domainPickerHTML(f.domains, { placeholder: 'rp', max: 1, kind: 'dns' })}
                    </div>
                    <div class="full new-app-toggles">
                      <label class="check">${toggle('autoRestart', f.autoRestart)}<span>Redémarrage automatique ${tip('Relance le serveur s’il plante.')}</span></label>
                      <label class="check">${toggle('startOnBoot', f.startOnBoot)}<span>Démarrer avec la machine ${tip('Lance le serveur à chaque démarrage de la machine.')}</span></label>
                    </div>
                    <div class="full error-text"></div>`
                : ''}
              ${isDb
                ? html`<div class="field full">
                      <label>Moteur ${tip('MongoDB : bases de documents (JSON), idéal pour un site ou un bot Node.js (mongoose). MySQL : bases SQL, celles qu’attendent les ressources FiveM (oxmysql, ESX, QBCore). MariaDB : bases SQL compatibles MySQL (mêmes ressources FiveM, mêmes outils), logiciel libre, pour PC (x86-64).')}</label>
                      <div class="choices game-choices">
                        ${ENGINES.map(
                          (d) => html`<button type="button" class="choice ${d.id === f.db.engine ? 'selected' : ''}" data-engine="${d.id}" ${allowedTypes().includes(d.id) ? '' : 'disabled'} title="${allowedTypes().includes(d.id) ? '' : 'Votre compte ne peut pas créer ce type de base'}">
                            <div class="t"><span class="app-icon ${d.id}">${icon(d.icon)}</span> ${d.title}</div>
                            <div class="d">${d.desc}</div>
                          </button>`,
                        )}
                      </div>
                    </div>
                    <div class="field">
                      <label for="db-series">Version ${tip(`${SERIES_TIPS[f.db.engine]} Fixée à la création : « Déployer maintenant » installe ensuite les correctifs de cette version.`)}</label>
                      <select id="db-series" name="dbSeries" ${versions?.series ? '' : 'disabled'}>
                        ${versions?.series
                          ? html`<option value="latest" ${f.db.series === 'latest' ? 'selected' : ''}>Dernière (${versions.series[0].version})</option>
                              ${versions.series.map((v) => html`<option value="${v.series}" ${f.db.series === v.series ? 'selected' : ''}>${engine.title} ${v.series} (${v.version})</option>`)}`
                          : html`<option>${versions?.error ? 'Indisponible' : 'Chargement…'}</option>`}
                      </select>
                      ${versions?.error ? html`<div class="error-text">${versions.error}</div>` : ''}
                    </div>
                    <div class="field">
                      <label for="db-access">Accès ${tip('Cette machine : seules les applications du panel (sites, bots, serveurs FiveM) se connectent à la base. Réseau local : aussi les autres appareils de votre réseau (logiciel de gestion sur votre PC…). La base n’est jamais ouverte sur Internet.')}</label>
                      <select id="db-access" name="dbAccess">
                        <option value="local" ${f.db.access === 'local' ? 'selected' : ''}>Cette machine</option>
                        <option value="lan" ${f.db.access === 'lan' ? 'selected' : ''}>Réseau local</option>
                      </select>
                    </div>
                    <div class="field">
                      <label for="db-cache">Mémoire cache ${tip(f.db.engine !== 'mongodb' ? 'Mémoire gardée pour les données les plus lues (innodb_buffer_pool_size). Plus elle est grande, plus la base est rapide, mais elle est prise sur la mémoire de la machine.' : 'Mémoire gardée pour les données les plus lues (cache WiredTiger). Plus elle est grande, plus la base est rapide, mais elle est prise sur la mémoire de la machine.')}</label>
                      <div class="input-unit"><input id="db-cache" type="number" name="dbCache" value="${f.db.cacheMb}" min="128" ${versions?.memory ? html`max="${versions.memory}"` : ''} step="64" /><span>Mo</span></div>
                    </div>
                    <div class="field">
                      <label for="db-port">Port ${tip(`Les applications se connectent à ce port (${engine.port} : port habituel de ${engine.title}). Laissez vide : le panel prend ${engine.port}, ou le suivant s’il est déjà pris.`)}</label>
                      <input id="db-port" type="number" name="port" value="${f.port}" placeholder="Automatique (${engine.port})" min="1024" max="65535" />
                    </div>
                    <div class="full new-app-toggles">
                      <label class="check">${toggle('autoRestart', f.autoRestart)}<span>Redémarrage automatique ${tip('Relance la base si elle s’arrête de façon inattendue.')}</span></label>
                      <label class="check">${toggle('startOnBoot', f.startOnBoot)}<span>Démarrer avec la machine ${tip('Lance la base à chaque démarrage de la machine : vos sites et bots la retrouvent tout de suite.')}</span></label>
                    </div>
                    <div class="full error-text"></div>`
                : ''}
              ${isNas
                ? html`<div class="field">
                      <label for="nas-quota">Taille maximale ${tip('Place maximale du NAS, fixée à la création : elle ne pourra plus être changée. Les envois qui la dépasseraient sont refusés (onglet Fichiers, SFTP, lecteur réseau). Supprimer le NAS supprime aussi toutes ses données.')}</label>
                      <div class="input-unit"><input id="nas-quota" type="number" name="quotaGb" value="${f.quotaGb}" min="1" step="1" ${nasSpace?.free ? html`max="${Math.floor(nasSpace.free / 1024 ** 3)}"` : ''} placeholder="${nasSpace?.free ? `1 à ${Math.floor(nasSpace.free / 1024 ** 3)}` : ''}" required /><span>Go</span></div>
                    </div>
                    <div class="field">
                      <label>Disque</label>
                      <div class="nas-space">${nasSpace?.free ? html`<b>${formatBytes(nasSpace.free)}</b> libres sur ${formatBytes(nasSpace.total)}` : html`<span class="spinner sm"></span>`}</div>
                    </div>
                    <div class="full error-text"></div>`
                : ''}
              ${isMc
                ? html`${mcFieldsHTML(f.mc, machine)}
                    <div class="field">
                      <label for="mc-port">Port ${tip('Les joueurs se connectent avec l’adresse de la machine et ce port (25565 : port habituel de Minecraft, qu’on n’a pas besoin de taper). Pour jouer depuis Internet, ce port doit être ouvert dans votre box : Paramètres → Gestion de PORT peut s’en charger.')}</label>
                      <input id="mc-port" type="number" name="port" value="${f.port}" placeholder="Automatique (25565)" min="1024" max="65535" />
                    </div>
                    <div class="field domain-field">
                      <label>Nom de domaine ${domainNote()} ${tip('Adresse que les joueurs tapent dans Minecraft, par exemple mc.mondomaine.fr : un sous-domaine et le domaine (« + » en ajoute d’autres). Le panel crée chez Cloudflare un enregistrement « DNS uniquement » vers l’adresse IP publique de votre box, tenu à jour si elle change (Paramètres → Tunnel Cloudflare, mode « Géré depuis le panel »). Le port du serveur doit aussi être ouvert dans votre box (Paramètres → Gestion de PORT).')}</label>
                      ${domainPickerHTML(f.domains, { placeholder: 'mc', kind: 'dns' })}
                    </div>
                    <div class="full new-app-toggles">
                      <label class="check">${toggle('autoRestart', f.autoRestart)}<span>Redémarrage automatique ${tip('Relance le serveur s’il plante.')}</span></label>
                      <label class="check">${toggle('startOnBoot', f.startOnBoot)}<span>Démarrer avec la machine ${tip('Lance le serveur à chaque démarrage de la machine.')}</span></label>
                      <label class="check mc-eula">${toggle('eula', f.eula)}<span>J'accepte le <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noopener">CLUF de Minecraft</a> ${tip('Le contrat de licence de Mojang : obligatoire pour faire tourner un serveur Minecraft.')}</span></label>
                    </div>
                    <div class="full error-text"></div>`
                : ''}
              ${isBot
                ? html`<div class="field full">
                    <label>Langage ${tip('Node.js : dépendances de package.json installées par npm. Python : dépendances de requirements.txt installées par pip dans un environnement virtuel propre au bot (.venv), où python3 et pip sont ceux du bot.')}</label>
                    <div class="choices game-choices">
                      ${LANGS.map(
                        (l) => html`<button type="button" class="choice ${l.id === f.lang ? 'selected' : ''}" data-lang="${l.id}" aria-pressed="${l.id === f.lang}">
                          <div class="t"><span class="app-icon lang-${l.id}">${icon(l.icon)}</span> ${l.title}</div>
                          <div class="d">${l.desc}</div>
                        </button>`,
                      )}
                    </div>
                  </div>`
                : ''}
              ${isStatic || isGame || isNas || isDb
                ? ''
                : html`<div class="field full">
                    <label>Commande de démarrage ${tip(isPy ? html`Par exemple <code>python3 bot.py</code> si votre fichier principal s'appelle bot.py.` : html`Par exemple <code>node index.js</code>, plus léger que <code>npm start</code> (un seul processus au lieu de deux).`)}</label>
                    <input type="text" name="startCommand" class="mono" value="${f.startCommand}" spellcheck="false" />
                  </div>`}
              ${isGame || isNas || isDb
                ? ''
                : html`<div class="field">
                      <label>Installation des dépendances ${tip(isPy ? 'Lancée s’il y a un requirements.txt, dans l’environnement virtuel du bot (.venv, créé au besoin). Laissez vide pour la désactiver.' : 'Lancée s’il y a un package.json. Laissez vide pour la désactiver.')}</label>
                      <input type="text" name="installCommand" class="mono" value="${f.installCommand}" spellcheck="false" />
                    </div>
                    <div class="field">
                      <label>Commande de build <span class="faint">(optionnel)</span></label>
                      <input type="text" name="buildCommand" class="mono" value="${f.buildCommand}" placeholder="${isPy ? '' : 'npm run build'}" spellcheck="false" />
                    </div>`}
              ${isStatic
                ? html`<div class="field">
                      <label>Dossier à servir ${tip(html`<code>.</code> pour la racine, <code>dist</code> ou <code>build</code> après un build.`)}</label>
                      <input type="text" name="staticDir" class="mono" value="${f.staticDir}" placeholder="." spellcheck="false" />
                    </div>
                    <div class="field">
                      <label>&nbsp;</label>
                      <label class="check">${toggle('spa', f.spa)}<span>Application monopage (SPA) ${tip('Renvoie index.html pour les adresses inconnues (React Router, Vue Router…).')}</span></label>
                    </div>`
                : ''}
              ${hasPort
                ? html`<div class="field">
                      <label>Port ${tip(html`Votre code doit écouter sur <code>process.env.PORT</code>. Laissez vide : le panel en choisit un libre.`)}</label>
                      <input type="number" name="port" value="${f.port}" placeholder="Automatique" min="1024" max="65535" />
                    </div>
                    <div class="field domain-field">
                      <label>Nom(s) de domaine ${domainNote()} ${tip('Publiés en HTTPS par le tunnel Cloudflare (Paramètres → Tunnel Cloudflare) : un sous-domaine et le domaine. « + » sert à en mettre plusieurs ; celui qui reste dans le champ est ajouté à la création.')}</label>
                      ${domainPickerHTML(f.domains, { placeholder: 'www' })}
                    </div>`
                : ''}
              ${isGame || isNas || isDb
                ? ''
                : html`<div class="full new-app-toggles">
                      <label class="check">${toggle('autoRestart', f.autoRestart)}<span>Redémarrage automatique ${tip('Relance l’application si elle plante.')}</span></label>
                      <label class="check">${toggle('startOnBoot', f.startOnBoot)}<span>Démarrer avec la machine ${tip('Lance l’application à chaque démarrage de la machine.')}</span></label>
                    </div>
                    <div class="full error-text"></div>`}
            </div>
            <div class="card-foot">
              <a class="btn btn-ghost" href="/home">Annuler</a>
              <button class="btn btn-primary" type="submit">${icon('check')} ${isGame ? 'Créer le serveur' : isNas ? 'Créer le NAS' : isDb ? 'Créer la base' : 'Créer l’application'}</button>
            </div>
          </div>
        </form>`,
    );
    // serveur de jeux : seulement les ports joignables depuis Internet (IPv4 partagée)
    if (isGame) limitPortField(root);
    mountDomainPicker(root.querySelector('.domain-picker'));
  }

  // serveur Minecraft : versions disponibles (et mémoire / cœurs de la machine pour les limites)
  const loadVersions = async () => {
    loadNasSpace();
    loadDbVersions();
    if (f.type !== 'game' || f.game !== 'minecraft') return;
    const info = await fillVersions(root, f.mc.flavor);
    if (info && !machine) {
      machine = { memory: info.memory, cores: info.cores };
      keep();
      render();
      loadVersions();
    }
  };
  // garde les valeurs des champs du jeu (Minecraft, FiveM) avant de redessiner la page
  const keep = () => {
    const form = $('#new-app', root);
    if (form?.querySelector('[name=mcFlavor]')) f.mc = readMcFields(form);
    if (form?.querySelector('[name=fxMode]')) f.fivem = readFivemFields(form, f.fivem);
    const domains = form?.querySelector('[name=domains]');
    if (domains) f.domains = domains.value;
    if (form?.querySelector('[name=dbAccess]')) f.db = readDbFields(form);
  };
  // base de données : valeurs des champs (la version n'est lue qu'une fois la liste chargée)
  const readDbFields = (form) => {
    const series = form.querySelector('[name=dbSeries]');
    return {
      ...f.db,
      series: series && !series.disabled ? series.value : f.db.series,
      access: form.querySelector('[name=dbAccess]').value,
      cacheMb: form.querySelector('[name=dbCache]').value,
    };
  };

  render();
  loadVersions();
  // le nom se tape tout de suite (pas sur téléphone : le clavier masquerait la page)
  if (matchMedia('(pointer: fine)').matches) $('#na-name', root)?.focus();

  root.addEventListener('change', (e) => {
    if (e.target.name === 'mcFlavor') {
      keep();
      fillVersions(root, e.target.value);
    }
    // FiveM : sans txAdmin, le nom du serveur se règle ici
    if (e.target.name === 'fxMode') {
      keep();
      render();
    }
  });

  // ---- Menu « Type d'application » : liste sur mesure (icônes, coche, clavier) ----
  const setType = (id) => {
    if (id !== f.type) {
      keep();
      f.type = id;
      if (!f.startTouched) f.startCommand = defaultStart(f.type, f.lang);
      if (!f.installTouched) f.installCommand = defaultInstall(f.type, f.lang);
      render();
      loadVersions();
    } else closeTypes();
    $('#na-type', root).focus();
  };
  const typeList = () => $('.type-picker-list', root);
  const options = () => [...typeList().querySelectorAll('[role=option]')];
  const openTypes = () => {
    const list = typeList();
    list.hidden = false;
    $('#na-type', root).setAttribute('aria-expanded', 'true');
    (list.querySelector('[aria-selected=true]') || options()[0]).focus();
  };
  function closeTypes() {
    const list = typeList();
    if (!list || list.hidden) return;
    list.hidden = true;
    $('#na-type', root).setAttribute('aria-expanded', 'false');
  }
  root.addEventListener('click', (e) => {
    const game = e.target.closest('[data-game]');
    if (game && !game.disabled && game.dataset.game !== f.game) {
      keep();
      f.game = game.dataset.game;
      f.port = '';
      render();
      loadVersions();
      return;
    }
    const lang = e.target.closest('[data-lang]');
    if (lang && lang.dataset.lang !== f.lang) {
      keep();
      f.lang = lang.dataset.lang;
      if (!f.startTouched) f.startCommand = defaultStart(f.type, f.lang);
      if (!f.installTouched) f.installCommand = defaultInstall(f.type, f.lang);
      render();
      return;
    }
    const engine = e.target.closest('[data-engine]');
    if (engine && !engine.disabled && engine.dataset.engine !== f.db.engine) {
      keep();
      f.db = { ...f.db, engine: engine.dataset.engine, series: 'latest' };
      f.port = '';
      render();
      loadVersions();
      return;
    }
    if (e.target.closest('#na-type')) {
      if (typeList().hidden) openTypes();
      else closeTypes();
      return;
    }
    const option = e.target.closest('.type-picker-list [role=option]');
    if (option) setType(option.dataset.type);
  });
  root.addEventListener('keydown', (e) => {
    if (e.target.closest('#na-type') && ['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
      e.preventDefault();
      openTypes();
      return;
    }
    const option = e.target.closest('.type-picker-list [role=option]');
    if (!option) return;
    const all = options();
    const i = all.indexOf(option);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      all[e.key === 'Home' ? 0 : all.length - 1].focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setType(option.dataset.type);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeTypes();
      $('#na-type', root).focus();
    } else if (e.key === 'Tab') closeTypes();
  });
  // clic ailleurs : la liste se ferme (écouteur retiré quand on quitte la page)
  const outside = (e) => {
    if (!root.isConnected) return document.removeEventListener('mousedown', outside);
    if (!e.target.closest('.type-picker')) closeTypes();
    return undefined;
  };
  document.addEventListener('mousedown', outside);

  root.addEventListener('input', (e) => {
    const { name } = e.target;
    if (!name || name === 'type' || !(name in f) || name === 'mc' || name === 'fivem' || name === 'game') return;
    f[name] = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    if (name === 'startCommand') f.startTouched = true;
    if (name === 'installCommand') f.installTouched = true;
  });

  root.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const error = $('.error-text', form);
    const button = $('[type=submit]', form);
    error.textContent = '';
    if (!f.name.trim()) {
      error.textContent = 'Donnez un nom à votre application';
      $('#na-name', form).focus();
      return;
    }
    // domaine tapé sans « + » : ajouté maintenant (refusé : l'erreur s'affiche sous le champ)
    if (!commitPendingDomains(form)) return;

    const isMc = f.type === 'game' && f.game === 'minecraft';
    const isFx = f.type === 'game' && f.game === 'fivem';
    const isGame = f.type === 'game';
    const isDb = f.type === 'database';
    if (isDb) {
      f.db = readDbFields(form);
      if (dbVersions[f.db.engine]?.error) {
        error.textContent = dbVersions[f.db.engine].error;
        return;
      }
      const cache = Number(f.db.cacheMb);
      const max = dbVersions[f.db.engine]?.memory;
      if (!Number.isInteger(cache) || cache < 128 || (max && cache > max)) {
        error.textContent = `Mémoire cache : de 128 Mo à ${max ? `${max} Mo (mémoire de la machine)` : 'la mémoire de la machine'}`;
        return;
      }
    }
    if (isFx) {
      f.fivem = readFivemFields(form, f.fivem);
      if (f.fivem.mode === 'direct' && !f.fivem.licenseKey) {
        error.textContent = 'Sans txAdmin, la clé de licence est obligatoire (portal.cfx.re)';
        return;
      }
    }
    if (isMc) {
      f.mc = readMcFields(form);
      if (!f.eula) {
        error.textContent = 'Acceptez le CLUF de Minecraft pour créer le serveur';
        return;
      }
      if (!(f.mc.ramMax >= f.mc.ramMin && f.mc.ramMin >= 256)) {
        error.textContent = 'Mémoire : le minimum doit être inférieur ou égal au maximum';
        return;
      }
    }
    if (mustDomain() && f.type !== 'bot' && f.type !== 'nas' && !isDb && !String(form.querySelector('[name=domains]')?.value || '').trim()) {
      error.textContent = 'Ajoutez un nom de domaine : il est obligatoire pour votre compte';
      return;
    }
    const body = {
      name: f.name,
      type: isGame ? f.game : isDb ? f.db.engine : f.type,
      source: 'empty',
      installCommand: f.installCommand,
      buildCommand: f.buildCommand,
      autoRestart: f.autoRestart,
      startOnBoot: f.startOnBoot,
    };
    if (isGame || isDb || f.type === 'nas') {
      delete body.installCommand;
      delete body.buildCommand;
    }
    if (f.type === 'nas') {
      delete body.autoRestart;
      delete body.startOnBoot;
      const gb = Number(form.querySelector('[name=quotaGb]').value);
      if (!Number.isInteger(gb) || gb < 1) {
        error.textContent = 'Indiquez la taille maximale du NAS, en Go';
        return;
      }
      body.quotaGb = gb;
    } else if (isMc) {
      Object.assign(body, { mc: { ...f.mc, eula: true }, port: f.port || null, domains: f.domains, start: true });
    } else if (isFx) {
      Object.assign(body, { fivem: f.fivem, port: f.port || null, domains: f.domains, start: true });
    } else if (isDb) {
      Object.assign(body, { db: { series: f.db.series, access: f.db.access, cacheMb: Number(f.db.cacheMb) }, port: f.port || null, start: true });
    } else {
      if (f.type !== 'static') body.startCommand = f.startCommand;
      if (f.type === 'static') Object.assign(body, { staticDir: f.staticDir, spa: f.spa });
      if (f.type !== 'bot') Object.assign(body, { port: f.port || null, domains: f.domains });
      if (f.type === 'bot') body.lang = f.lang;
    }

    button.disabled = true;
    // écran flouté pendant la création ; il disparaît une fois l'application ouverte
    const labels = ['Création de l’application', 'Ouverture de l’application'];
    const screen = openOverlay('Création de l’application');
    const typeLabel = isGame ? `Serveur ${GAMES.find((g) => g.id === f.game)?.title || ''}` : isDb ? `Base ${ENGINES.find((d) => d.id === f.db.engine)?.title || ''}` : f.type === 'bot' ? `Bot Discord ${langOf(f.lang).title}` : TYPES.find((t) => t.id === f.type)?.title || '';
    const show = (index, percent, detail) =>
      screen.render({ title: 'Création de l’application', subtitle: html`<b>${f.name.trim()}</b> · ${typeLabel}`, percent, detail, steps: stepsAt(labels, index) });
    show(0, 25, 'Création du dossier et de la configuration…');
    try {
      const { app, ...routing } = await api.post('/apps', body);
      routingWarnings(routing);
      show(1, 100, 'Ouverture de l’application…');
      await refreshApps();
      // l'écran reste visible un court instant (pas de clignotement), puis l'application s'ouvre et l'écran disparaît
      await new Promise((r) => setTimeout(r, Math.max(0, 700 - (Date.now() - screen.startedAt))));
      // dossier vide : on y dépose le code ; serveur Minecraft : son installation se suit dans la console
      navigate(`/apps/${app.id}/${isGame || isDb ? 'console' : 'files'}`);
      toast(`« ${app.name} » a été créée`);
      setTimeout(() => screen.close(), 250);
    } catch (err) {
      screen.close();
      error.textContent = err.message;
      button.disabled = false;
    }
  });
}
