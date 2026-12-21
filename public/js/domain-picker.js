// Choix des noms de domaine d'une application : un sous-domaine (obligatoire), le domaine dans un menu (s'il y en a
// plusieurs), puis « + » (ou l'envoi du formulaire). Chaque domaine ajouté devient une bulle rectangulaire, retirée par sa petite croix.
// La liste est gardée dans un champ caché name="domains" (valeurs séparées par des virgules) : les formulaires la
// lisent comme avant, et un événement « input » prévient la page à chaque changement.
// Le « + » sert surtout à mettre plusieurs domaines : un domaine tapé sans « + » est ajouté à l'envoi du formulaire
// (commitPendingDomains), et le « + » se fait remarquer tant que du texte attend dans le champ.
import { api } from './api.js';
import { html, icon, setHTML } from './ui.js';

const SUB_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
const ROOT_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MAX = 20;
let rootsCache = null;
// sélecteurs branchés : ajout du domaine tapé mais pas encore ajouté (renvoie false s'il est refusé)
const pending = new WeakMap();

// Domaines proposés (zones Cloudflare, domaines déjà utilisés), gardés une minute
function loadRoots() {
  if (!rootsCache || Date.now() - rootsCache.at > 60_000) {
    rootsCache = { at: Date.now(), promise: api.get('/domains').then((r) => r.domains, () => []) };
  }
  return rootsCache.promise;
}

const list = (value) => (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/)).map((d) => d.trim().toLowerCase()).filter(Boolean);

// max : nombre de domaines possibles (1 pour le SFTP) ; une fois atteint, la ligne d'ajout disparaît.
// Vérification de disponibilité pendant la saisie : app (l'application modifiée, ses propres domaines sont libres),
// kind (« http » : publié par le tunnel en HTTPS ; « dns » : serveur de jeu ou SFTP, vers la box), forWhat (« sftp »).
export function domainPickerHTML(value, { placeholder = 'sous-domaine', max = MAX, app = '', kind = 'http', forWhat = '' } = {}) {
  const domains = list(value);
  return html`<div class="domain-picker" data-placeholder="${placeholder}" data-max="${max}" data-app="${app}" data-kind="${kind}" data-for="${forWhat}">
    <input type="hidden" name="domains" value="${domains.join(',')}" />
    <div class="domain-chips">${chipsHTML(domains)}</div>
    <div class="domain-add" ${domains.length >= max ? 'hidden' : ''}>
      <span class="domain-add-icon" aria-hidden="true">${icon('globe')}</span>
      <input type="text" class="mono" data-sub placeholder="${placeholder}" aria-label="Sous-domaine (obligatoire)" spellcheck="false" autocomplete="off" />
      <span class="domain-roots" data-roots><span class="spinner sm"></span></span>
      <button type="button" class="btn btn-sm btn-icon domain-add-btn" data-add title="Ajouter ce domaine" aria-label="Ajouter ce domaine">${icon('plus')}</button>
    </div>
    <div class="domain-check" data-check hidden></div>
    <div class="error-text" data-error></div>
  </div>`;
}

function chipsHTML(domains) {
  return domains.map(
    (d) => html`<span class="domain-chip"><span class="mono">${d}</span><button type="button" class="domain-chip-x" data-remove="${d}" title="Retirer ${d}" aria-label="Retirer ${d}">${icon('x')}</button></span>`,
  );
}

// À l'envoi d'un formulaire : ajoute aux listes le domaine tapé dans chaque sélecteur sans avoir cliqué sur « + ».
// false si l'un d'eux est refusé (l'erreur s'affiche sous le champ, qui reprend le focus) : ne rien envoyer.
export function commitPendingDomains(scope) {
  for (const box of scope?.querySelectorAll('.domain-picker') || []) {
    const commit = pending.get(box);
    if (commit && !commit()) return false;
  }
  return true;
}

// Branche le sélecteur (une fois le HTML inséré). value : liste à afficher à la place de celle du HTML.
export async function mountDomainPicker(box, value = null) {
  if (!box) return;
  const hidden = box.querySelector('input[name=domains]');
  const sub = box.querySelector('[data-sub]');
  const error = box.querySelector('[data-error]');
  const addRow = box.querySelector('.domain-add');
  // du texte attend dans le champ : le « + » se fait remarquer
  const markPending = () => addRow.classList.toggle('has-text', Boolean(sub.value.trim()));
  sub.addEventListener('input', markPending);
  let domains = value ? list(value) : list(hidden.value);
  const max = Number(box.dataset.max) || MAX;
  const draw = () => {
    hidden.value = domains.join(',');
    setHTML(box.querySelector('.domain-chips'), chipsHTML(domains));
    addRow.hidden = domains.length >= max;
  };
  const changed = () => {
    draw();
    hidden.dispatchEvent(new Event('input', { bubbles: true }));
  };
  if (value) draw();

  const roots = await loadRoots();
  // les domaines déjà ajoutés font aussi partie des choix
  for (const d of domains) {
    const root = roots.find((r) => d === r || d.endsWith(`.${r}`)) || d.split('.').slice(-2).join('.');
    if (!roots.includes(root)) roots.push(root);
  }
  roots.sort();
  const rootBox = box.querySelector('[data-roots]');
  if (!rootBox?.isConnected) return;
  setHTML(
    rootBox,
    roots.length > 1
      ? html`<select data-root aria-label="Domaine">${roots.map((r) => html`<option value="${r}">${r}</option>`)}</select>`
      : roots.length === 1
        ? html`<span class="domain-root mono" data-root-fixed="${roots[0]}">${roots[0]}</span>`
        : html`<input type="text" class="mono" data-root-text placeholder="mondomaine.fr" aria-label="Domaine" spellcheck="false" autocomplete="off" />`,
  );

  const rootValue = () =>
    (box.querySelector('[data-root]')?.value || box.querySelector('[data-root-fixed]')?.dataset.rootFixed || box.querySelector('[data-root-text]')?.value || '')
      .trim()
      .toLowerCase()
      .replace(/^\.+/, '');

  // Disponibilité du domaine tapé (après une courte pause dans la saisie)
  const check = box.querySelector('[data-check]');
  let checkTimer = null;
  let checked = { name: '', status: null };
  const CHECK = { ok: ['ok', 'check'], taken: ['err', 'x'], invalid: ['err', 'x'], conflict: ['warn', 'alert'], 'no-zone': ['warn', 'alert'], deep: ['warn', 'alert'] };
  const showCheck = (status, message) => {
    if (!status) {
      check.hidden = true;
      return;
    }
    const [cls, ic] = CHECK[status] || ['warn', 'alert'];
    check.hidden = false;
    check.className = `domain-check ${cls}`;
    setHTML(check, html`${icon(ic)}<span>${message}</span>`);
  };
  const runCheck = () => {
    clearTimeout(checkTimer);
    const s = sub.value.trim().toLowerCase().replace(/\.+$/, '');
    const root = rootValue();
    if (!s || !SUB_RE.test(s) || !ROOT_RE.test(root)) {
      checked = { name: '', status: null };
      return showCheck(null);
    }
    const name = `${s}.${root}`;
    if (domains.includes(name)) return showCheck('taken', 'Déjà ajouté');
    checkTimer = setTimeout(async () => {
      showCheck('ok', 'Vérification…');
      check.className = 'domain-check busy';
      try {
        const params = new URLSearchParams({ name, app: box.dataset.app || '', kind: box.dataset.kind || 'http', for: box.dataset.for || '' });
        const r = await api.get(`/domains/check?${params}`);
        if (`${sub.value.trim().toLowerCase().replace(/\.+$/, '')}.${rootValue()}` !== name) return;
        checked = { name, status: r.status };
        showCheck(r.status, `${name} : ${r.message}`);
      } catch {
        showCheck(null);
      }
    }, 350);
  };
  sub.addEventListener('input', runCheck);
  box.addEventListener('change', (e) => {
    if (e.target.matches('[data-root]')) runCheck();
  });
  box.addEventListener('input', (e) => {
    if (e.target.matches('[data-root-text]')) runCheck();
  });

  // Ajoute le domaine tapé ; true si c'est fait. submit : ajout fait à l'envoi du formulaire (le focus reste en place)
  const add = ({ submit = false } = {}) => {
    const s = sub.value.trim().toLowerCase().replace(/\.+$/, '');
    const root = rootValue();
    error.textContent = '';
    const refuse = (message) => {
      error.textContent = message;
      if (submit) sub.focus();
      return false;
    };
    if (!s) return refuse('Indiquez un sous-domaine (par exemple : mc, www, api)');
    if (!SUB_RE.test(s)) return refuse('Sous-domaine invalide : lettres, chiffres et tirets');
    if (!ROOT_RE.test(root)) return refuse('Indiquez le domaine (par exemple : mondomaine.fr)');
    const domain = `${s}.${root}`;
    if (domain.length > 253) return refuse('Nom de domaine trop long');
    if (domains.includes(domain)) {
      // à l'envoi, un domaine déjà dans la liste n'est pas une erreur : le champ est simplement vidé
      if (!submit) return refuse(`${domain} est déjà ajouté`);
      sub.value = '';
      markPending();
      showCheck(null);
      return true;
    }
    if (domains.length >= max) return refuse(max === 1 ? 'Un seul domaine : retirez d’abord celui-ci' : `${max} domaines au maximum`);
    // déjà utilisé ailleurs dans le panel : refusé tout de suite (les autres avertissements n'empêchent pas l'ajout)
    if (checked.name === domain && (checked.status === 'taken' || checked.status === 'invalid')) return refuse(check.textContent);
    domains.push(domain);
    sub.value = '';
    markPending();
    checked = { name: '', status: null };
    showCheck(null);
    changed();
    if (!submit && domains.length < max) sub.focus();
    return true;
  };
  pending.set(box, () => !sub.value.trim() || add({ submit: true }));
  box.querySelector('[data-add]').addEventListener('click', () => add());
  // Entrée dans le champ : ajoute le domaine (sans envoyer le formulaire)
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.target === sub || e.target.matches('[data-root-text]'))) {
      e.preventDefault();
      add();
    }
  });
  box.addEventListener('click', (e) => {
    const x = e.target.closest('[data-remove]');
    if (!x) return;
    domains = domains.filter((d) => d !== x.dataset.remove);
    error.textContent = '';
    changed();
  });
}
