import { api, qs, sendBlob } from '../api.js';
import { isAdmin, state } from '../state.js';
import { helpHref } from './help.js';
import { ACCENTS, DEFAULT_CUSTOM, THEMES, applyAppearance } from '../theme.js';
import { clearCacheAndReload, openRebootOverlay, openUpdateOverlay } from '../update-overlay.js';
import {
  $,
  ROLE_LABEL,
  roleLabel,
  avatar,
  confirmDialog,
  copyText,
  formatBytes,
  formatDate,
  formatDuration,
  formatLogTime,
  formatTime,
  html,
  icon,
  modal,
  openContextMenu,
  pageHero,
  routingWarnings,
  setHTML,
  tip,
  toast,
  toggle,
  withBusy,
} from '../ui.js';
import { renderAnsi } from '../ansi.js';
import { Terminal } from '../terminal.js';
import { commitPendingDomains, domainPickerHTML, mountDomainPicker } from '../domain-picker.js';
import { refreshRoute } from '../router.js';

// Onglets des paramètres (administrateurs), dans cet ordre. « Mon compte » n'est pas dans la barre :
// on l'ouvre depuis le menu du compte, en haut à droite (/settings/compte).
const TABS = [
  { id: 'general', label: 'Général', icon: 'sliders' },
  { id: 'utilisateurs', label: 'Utilisateurs', icon: 'users' },
  { id: 'mises-a-jour', label: 'Mises à jour', icon: 'arrowUpCircle' },
  { id: 'tunnel', label: 'Tunnel Cloudflare', icon: 'cloud' },
  { id: 'ports', label: 'Gestion de PORT', icon: 'router' },
  { id: 'shell', label: 'Shell', icon: 'terminal' },
  { id: 'hardware', label: 'Hardware', icon: 'cpu' },
  { id: 'journal', label: 'Journal', icon: 'clock' },
];

const short = (sha) => (sha ? sha.slice(0, 7) : '—');
const rerender = () => refreshRoute();

// Onglet affiché : « Mon compte » pour un utilisateur (il n'a pas accès aux réglages du panel),
// « Général » par défaut pour un administrateur
export function settingsTab(tab) {
  if (!isAdmin() || tab === 'compte') return 'compte';
  return TABS.some((t) => t.id === tab) ? tab : 'general';
}

export function renderSettings(view, page, requested = '', arg = '') {
  const tab = settingsTab(requested);
  const root = document.createElement('div');
  view.replaceChildren(root);
  setHTML(
    root,
    tab === 'compte'
      ? html`${pageHero({ icon: 'user', title: 'Mon compte', info: 'Votre pseudo, votre photo, votre mot de passe, vos appareils connectés, l’apparence du panel et votre activité récente.' })}
          <div id="settings-tab"></div>`
      : html`${pageHero({
            icon: 'sliders',
            title: 'Paramètres',
            info: 'Les réglages du panel : utilisateurs, mises à jour, tunnel Cloudflare, ouverture des ports de la box, shell et matériel de la machine, journal d’activité. Votre compte est dans le menu en haut à droite.',
          })}
          <nav class="tabs">${TABS.map((t) => html`<a href="/settings/${t.id}" class="${t.id === tab ? 'active' : ''}">${icon(t.icon)} ${t.label}</a>`)}</nav>
          <div id="settings-tab"></div>`,
  );
  const el = $('#settings-tab', root);
  const renderers = { compte: accountTab, utilisateurs: usersTab, 'mises-a-jour': updateTab, tunnel: tunnelTab, ports: portsTab, general: generalTab, shell: shellTab, hardware: hardwareTab, journal: journalTab };
  return Promise.resolve(renderers[tab](el, page, arg)).catch((err) => {
    if (page.active) setHTML(el, html`<div class="alert err">${icon('alert')}<div>${err.message}</div></div>`);
  });
}

// ---- Mon compte ----------------------------------------------------------------
const ACTIVITY_ICONS = { compte: 'user', application: 'box', fichiers: 'folder', tunnel: 'cloud', ports: 'router', machine: 'server', panel: 'sliders' };
const DAY_FORMAT = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

// Force d'un mot de passe (indication, pas une règle) : longueur et variété des caractères
export function passwordStrength(pw) {
  if (!pw) return null;
  if (pw.length < 8) return { pct: 18, label: 'Trop court : 8 caractères minimum', cls: 'err' };
  const variety = [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z0-9]/].filter((re) => re.test(pw)).length;
  const score = variety + (pw.length >= 12 ? 1 : 0) + (pw.length >= 16 ? 1 : 0);
  if (score <= 2) return { pct: 38, label: 'Faible', cls: 'warn' };
  if (score <= 3) return { pct: 66, label: 'Correct', cls: '' };
  return { pct: 100, label: 'Solide', cls: 'ok' };
}

// Le compte a changé (pseudo, photo) : la barre latérale et les autres pages se mettent à jour
function setMe(user) {
  state.user = { ...state.user, ...user };
  window.dispatchEvent(new Event('astra:user'));
}

// Recadrage de la photo : carré de 256 px, image déplaçable à la souris ou au doigt, zoom.
async function photoEditor(canvas, zoomInput, file) {
  let img;
  try {
    img = await createImageBitmap(file);
  } catch {
    throw new Error('Image illisible : choisissez une photo PNG, JPEG, WebP ou GIF');
  }
  const SIZE = canvas.width;
  const g = canvas.getContext('2d');
  const base = SIZE / Math.min(img.width, img.height);
  let zoom = 1;
  let cx = img.width / 2;
  let cy = img.height / 2;
  const draw = () => {
    const scale = base * zoom;
    const half = SIZE / 2 / scale;
    cx = Math.min(Math.max(cx, half), img.width - half);
    cy = Math.min(Math.max(cy, half), img.height - half);
    g.clearRect(0, 0, SIZE, SIZE);
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, cx - half, cy - half, half * 2, half * 2, 0, 0, SIZE, SIZE);
  };
  let drag = null;
  canvas.onpointerdown = (e) => {
    drag = { x: e.clientX, y: e.clientY };
    canvas.setPointerCapture(e.pointerId);
  };
  canvas.onpointermove = (e) => {
    if (!drag) return;
    const ratio = SIZE / canvas.getBoundingClientRect().width / (base * zoom);
    cx -= (e.clientX - drag.x) * ratio;
    cy -= (e.clientY - drag.y) * ratio;
    drag = { x: e.clientX, y: e.clientY };
    draw();
  };
  canvas.onpointerup = () => {
    drag = null;
  };
  canvas.onwheel = (e) => {
    e.preventDefault();
    zoom = Math.min(4, Math.max(1, zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08)));
    zoomInput.value = zoom;
    draw();
  };
  zoomInput.value = 1;
  zoomInput.oninput = () => {
    zoom = Number(zoomInput.value);
    draw();
  };
  draw();
  return {
    // WebP si le navigateur sait l'écrire, sinon PNG
    toBlob: () => new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.9)),
    close: () => img.close?.(),
  };
}

// Activité : les actions identiques qui se suivent (connexions répétées…) sont regroupées en une ligne « ×N »
function groupActivity(entries) {
  const out = [];
  for (const e of entries) {
    const prev = out.at(-1);
    if (prev && prev.label === e.label && Boolean(prev.failed) === Boolean(e.failed) && prev.app?.id === e.app?.id && prev.ip === e.ip && prev.detail === e.detail) {
      prev.count += 1;
      continue;
    }
    out.push({ ...e, count: 1 });
  }
  return out;
}
const ACTIVITY_SHOWN = 6;

async function accountTab(el, page) {
  const [info, activity] = await Promise.all([api.get('/account'), api.get('/account/activity')]);
  if (!page.active) return;
  setMe(info.user);
  const u = state.user;
  const root = document.createElement('div');
  el.replaceChildren(root);
  const redraw = () => accountTab(el, page).catch((err) => toast(err.message, 'err'));
  const logins = activity.entries.filter((e) => e.label === 'Connexion');
  const failed = activity.entries.filter((e) => e.failed);
  const groups = groupActivity(activity.entries);
  const apps = info.apps.owned + info.apps.shared;

  setHTML(
    root,
    html`<div class="account">
      <section class="account-hero">
        <button type="button" class="account-photo" data-photo title="Photo de profil" aria-label="Photo de profil : changer ou retirer">
          ${avatar(u, 'xl')}
          <span class="account-photo-edit">${icon('camera')}</span>
        </button>
        <div class="account-id">
          <div class="account-name">
            <h2>${u.username}</h2>
            <button type="button" class="btn btn-ghost btn-sm btn-icon" data-rename title="Changer de pseudo" aria-label="Changer de pseudo">${icon('edit')}</button>
          </div>
          <div class="account-meta">
            <span>${icon(u.master ? 'crown' : u.role === 'admin' ? 'shield' : 'user')} ${roleLabel(u)} ${tip(
              u.master
                ? 'Compte créé à l’installation du panel : accès complet, comme un administrateur. Il ne peut être ni supprimé ni rétrogradé, et personne d’autre ne peut changer son pseudo ou son mot de passe.'
                : u.role === 'admin'
                ? 'Accès complet : toutes les applications, utilisateurs, mises à jour, tunnel, stockage, machine et journal.'
                : 'Vous voyez les applications que vous avez créées et celles auxquelles on vous a donné accès (onglet « Utilisateurs » de chaque application). Les paramètres du panel sont réservés aux administrateurs.',
            )}</span>
            ${u.createdAt ? html`<span>${icon('clock')} Membre depuis le ${DAY_FORMAT.format(new Date(u.createdAt))}</span>` : ''}
            <span>${icon('box')} ${apps} application${apps > 1 ? 's' : ''}${info.apps.shared ? ` (dont ${info.apps.shared} partagée${info.apps.shared > 1 ? 's' : ''})` : ''}</span>
          </div>
        </div>
        <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" class="hidden" id="photo-file" />
      </section>

      <div class="account-grid">
        <section class="card">
          <div class="card-header"><h2>${icon('shield')} Sécurité</h2></div>
          <div class="account-rows">
            <div class="account-row">
              <span class="account-row-icon">${icon('key')}</span>
              <span class="account-row-text"><b>Mot de passe ${tip('Changer de mot de passe déconnecte vos autres appareils ; vous restez connecté ici.')}</b><span class="account-dots">••••••••••</span></span>
              <button type="button" class="btn btn-sm" data-password>Modifier</button>
            </div>
            <div class="account-row">
              <span class="account-row-icon">${icon('devices')}</span>
              <span class="account-row-text"><b>Dernière connexion</b><span>${logins[0] ? `${formatDate(logins[0].at)} · ${logins[0].ip || '—'}` : '—'}</span></span>
              <button type="button" class="btn btn-sm" data-logout-others title="Fermer toutes vos autres sessions (autre navigateur, téléphone…) ; vous restez connecté ici">${icon('logout')} Déconnecter les autres appareils</button>
            </div>
            <div class="account-row">
              <span class="account-row-icon ${failed.length ? 'err' : 'ok'}">${icon(failed.length ? 'alert' : 'check')}</span>
              <span class="account-row-text"><b>Tentatives de connexion échouées</b><span>${failed.length ? `Dernière le ${formatDate(failed[0].at)} · ${failed[0].ip || '—'}` : 'Aucune parmi vos dernières actions'}</span></span>
              <span class="badge ${failed.length ? 'st-crashed' : 'st-running'}">${failed.length || 'Aucune'}</span>
            </div>
          </div>
        </section>

        <section class="card" id="appearance-card">
          <div class="card-header"><h2>${icon('palette')} Apparence ${tip('Le thème, la couleur et le fond du panel pour votre compte, sur tous vos appareils. « Automatique » suit le réglage clair ou sombre de l’appareil.')}</h2></div>
          <div class="card-body account-appearance">
            <div class="appearance-top">
              <div class="segmented theme-choice" role="group" aria-label="Thème">
                ${THEMES.map((t) => html`<button type="button" data-theme-choice="${t.id}" aria-pressed="${t.id === u.prefs.theme}">${icon(t.icon)} ${t.label}</button>`)}
              </div>
              <label class="check wallpaper-choice">${toggle('wallpaper', u.prefs.wallpaper === 'waves', { id: 'wallpaper-toggle' })}<span>Fond animé ${tip('Des vagues qui ondulent derrière le panel, comme sur l’écran de connexion, aux couleurs choisies ci-dessous. Désactivé : un fond uni, sans couleur. Si l’appareil demande de réduire les animations, les vagues restent immobiles.')}</span></label>
            </div>
            <div class="swatches" role="group" aria-label="Couleur d’accent">
              ${ACCENTS.map((a) => html`<button type="button" class="swatch swatch-${a.id}" data-accent-choice="${a.id}" aria-pressed="${a.id === u.prefs.accent}" title="${a.label}"><span class="swatch-dot">${icon(a.id === 'custom' ? 'palette' : 'check')}</span>${a.label}</button>`)}
            </div>
            <div class="custom-colors ${u.prefs.accent === 'custom' ? '' : 'inactive'}" id="custom-colors" style="--c1: ${(u.prefs.custom || DEFAULT_CUSTOM).from}; --c2: ${(u.prefs.custom || DEFAULT_CUSTOM).to}">
              <label class="color-pick"><input type="color" data-custom="from" value="${(u.prefs.custom || DEFAULT_CUSTOM).from}" aria-label="Première couleur du dégradé" /><span>Couleur 1</span></label>
              <span class="custom-preview" aria-hidden="true"></span>
              <label class="color-pick"><input type="color" data-custom="to" value="${(u.prefs.custom || DEFAULT_CUSTOM).to}" aria-label="Seconde couleur du dégradé" /><span>Couleur 2</span></label>
            </div>
          </div>
        </section>
      </div>

      <section class="card">
        <div class="card-header"><h2>${icon('activity')} Activité récente ${tip('Vos dernières actions dans le panel et les tentatives de connexion échouées avec votre pseudo. Les actions identiques qui se suivent sont regroupées.')}</h2></div>
        ${groups.length
          ? html`<ul class="activity-list ${groups.length > ACTIVITY_SHOWN ? 'collapsed' : ''}" id="activity">
              ${groups.map(
                (e) => html`<li class="${e.failed ? 'failed' : ''}">
                  <span class="activity-icon">${icon(e.failed ? 'alert' : ACTIVITY_ICONS[e.category] || 'info')}</span>
                  <span class="activity-text"><b>${e.failed ? 'Tentative de connexion échouée' : e.label}</b>${e.count > 1 ? html` <span class="activity-count">×${e.count}</span>` : ''}${e.app ? html` · <a href="/apps/${e.app.id}">${e.app.name}</a>` : ''}${e.detail ? html`<span class="muted"> · ${e.detail}</span>` : ''}</span>
                  <span class="activity-meta faint">${formatDate(e.at)}${e.ip ? ` · ${e.ip}` : ''}</span>
                </li>`,
              )}
            </ul>
            ${groups.length > ACTIVITY_SHOWN ? html`<div class="card-foot account-more"><button type="button" class="btn btn-ghost btn-sm" data-more>${icon('chevronDown')} Tout afficher</button></div>` : ''}`
          : html`<div class="card-body muted">Aucune activité pour l'instant.</div>`}
      </section>
    </div>`,
  );

  // --- Photo : un seul point d'entrée, la photo elle-même
  const fileInput = $('#photo-file', root);
  const pickPhoto = () => {
    fileInput.value = '';
    fileInput.click();
  };
  const removePhoto = async () => {
    if (!(await confirmDialog('Retirer la photo ?', 'L’initiale de votre pseudo la remplacera.', { confirmLabel: 'Retirer' }))) return;
    try {
      const { user } = await api.del('/account/avatar');
      setMe(user);
      toast('Photo de profil retirée');
      redraw();
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  const editPhoto = async (file) => {
    let editor = null;
    const saved = await modal({
      title: 'Photo de profil',
      confirmLabel: 'Enregistrer',
      cls: 'photo-modal',
      body: html`<div class="photo-edit">
        <canvas width="256" height="256" class="photo-canvas" aria-label="Aperçu : faites glisser la photo pour la cadrer"></canvas>
        <label class="photo-zoom">${icon('search')}<input type="range" min="1" max="4" step="0.01" value="1" aria-label="Zoom" /></label>
      </div>`,
      onOpen: async (form) => {
        editor = await photoEditor(form.querySelector('canvas'), form.querySelector('input[type=range]'), file);
      },
      onConfirm: async () => {
        if (!editor) throw new Error('La photo n’est pas encore prête');
        const { user } = await sendBlob('PUT', '/account/avatar', await editor.toBlob());
        return user;
      },
    });
    editor?.close();
    if (saved) {
      setMe(saved);
      toast('Photo de profil enregistrée');
      redraw();
    }
  };
  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (file) editPhoto(file);
  });

  // --- Pseudo : dans une fenêtre, confirmé par le mot de passe
  const rename = () =>
    modal({
      title: 'Changer de pseudo',
      confirmLabel: 'Enregistrer',
      body: html`<div class="field"><label for="acc-name">Nouveau pseudo ${tip('Il s’affiche partout dans le panel et sert à vous connecter. 3 à 32 caractères : lettres, chiffres, . _ -')}</label><input id="acc-name" type="text" name="username" value="${u.username}" spellcheck="false" autocapitalize="off" maxlength="32" required autofocus /></div>
        <div class="field"><label for="acc-name-pw">Mot de passe actuel</label><input id="acc-name-pw" type="password" name="password" autocomplete="current-password" required /></div>`,
      onConfirm: async (values) => {
        const { user } = await api.patch('/account', { username: values.username.trim(), password: values.password });
        return user;
      },
    }).then((user) => {
      if (!user) return;
      setMe(user);
      toast(`Pseudo modifié : connectez-vous désormais avec « ${user.username} »`);
      redraw();
    });

  // --- Mot de passe : dans une fenêtre, avec la force du nouveau mot de passe
  const changePassword = () =>
    modal({
      title: 'Changer de mot de passe',
      confirmLabel: 'Enregistrer',
      body: html`<div class="field"><label for="acc-pw-current">Mot de passe actuel</label><input id="acc-pw-current" type="password" name="current" autocomplete="current-password" required autofocus /></div>
        <div class="field">
          <label for="acc-pw-next">Nouveau mot de passe</label>
          <div class="input-group">
            <input id="acc-pw-next" type="password" name="next" autocomplete="new-password" required />
            <button type="button" class="btn btn-ghost btn-icon" data-show-pw title="Afficher les mots de passe" aria-label="Afficher les mots de passe">${icon('eye')}</button>
          </div>
          <div class="pw-meter" aria-live="polite"><div class="pw-meter-bar"><i></i></div><span></span></div>
        </div>
        <div class="field"><label for="acc-pw-confirm">Confirmation</label><input id="acc-pw-confirm" type="password" name="confirm" autocomplete="new-password" required /></div>`,
      onOpen: (form) => {
        const meter = form.querySelector('.pw-meter');
        form.querySelector('[name=next]').addEventListener('input', (e) => {
          const st = passwordStrength(e.target.value);
          meter.className = `pw-meter ${st ? st.cls : ''} ${st ? 'shown' : ''}`;
          meter.querySelector('i').style.width = `${st ? st.pct : 0}%`;
          meter.querySelector('span').textContent = st ? st.label : '';
        });
        const show = form.querySelector('[data-show-pw]');
        show.addEventListener('click', () => {
          const visible = show.dataset.shown !== '1';
          show.dataset.shown = visible ? '1' : '';
          form.querySelectorAll('input[name=next], input[name=confirm]').forEach((i) => (i.type = visible ? 'text' : 'password'));
          setHTML(show, icon(visible ? 'eyeOff' : 'eye'));
          show.title = visible ? 'Masquer les mots de passe' : 'Afficher les mots de passe';
        });
      },
      onConfirm: async (values) => {
        if (values.next !== values.confirm) throw new Error('Les mots de passe ne correspondent pas');
        await api.post('/auth/password', { current: values.current, next: values.next });
        return true;
      },
    }).then((done) => {
      if (!done) return;
      toast('Mot de passe modifié. Vos autres appareils ont été déconnectés.');
      redraw();
    });

  root.addEventListener('click', async (e) => {
    const photo = e.target.closest('[data-photo]');
    if (photo) {
      // sans photo : on en choisit une ; avec : changer ou retirer
      if (!u.avatar) return pickPhoto();
      const r = photo.getBoundingClientRect();
      return openContextMenu(r.left + r.width / 2, r.bottom + 6, [
        { label: 'Changer la photo', icon: 'camera', onClick: pickPhoto },
        { label: 'Retirer la photo', icon: 'trash', danger: true, onClick: removePhoto },
      ]);
    }
    if (e.target.closest('[data-rename]')) return rename();
    if (e.target.closest('[data-password]')) return changePassword();
    const more = e.target.closest('[data-more]');
    if (more) {
      const list = $('#activity', root);
      const open = list.classList.toggle('collapsed') === false;
      setHTML(more, html`${icon(open ? 'chevronUp' : 'chevronDown')} ${open ? 'Réduire' : 'Tout afficher'}`);
      return undefined;
    }
    const others = e.target.closest('[data-logout-others]');
    if (others) {
      if (!(await confirmDialog('Se déconnecter des autres appareils ?', 'Toutes vos autres sessions seront fermées. Vous restez connecté ici.', { confirmLabel: 'Déconnecter' }))) return undefined;
      await withBusy(others, async () => {
        await api.post('/account/logout-others');
        toast('Vos autres appareils ont été déconnectés');
        redraw();
      });
    }
    return undefined;
  });

  // --- Apparence : appliquée tout de suite, puis enregistrée avec le compte
  const customBox = $('#custom-colors', root);
  const customValue = () => ({ from: customBox.querySelector('[data-custom=from]').value, to: customBox.querySelector('[data-custom=to]').value });
  // boutons enfoncés selon les préférences ; les deux couleurs du dégradé restent affichées (la carte garde sa taille),
  // estompées tant qu'une autre couleur est choisie
  const press = (prefs) => {
    root.querySelectorAll('[data-theme-choice]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeChoice === prefs.theme)));
    root.querySelectorAll('[data-accent-choice]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.accentChoice === prefs.accent)));
    customBox.classList.toggle('inactive', prefs.accent !== 'custom');
  };
  // dégradé personnalisé : aperçu en direct pendant le choix (choisir une couleur passe en « Personnalisé »),
  // enregistré une fois la couleur choisie
  let customTimer = null;
  page.onCleanup(() => clearTimeout(customTimer));
  customBox.addEventListener('input', () => {
    const custom = customValue();
    customBox.style.setProperty('--c1', custom.from);
    customBox.style.setProperty('--c2', custom.to);
    applyAppearance({ ...state.user.prefs, accent: 'custom', custom });
    state.user = { ...state.user, prefs: { ...state.user.prefs, accent: 'custom', custom } };
    press(state.user.prefs);
    clearTimeout(customTimer);
    customTimer = setTimeout(() => {
      api.patch('/account/preferences', { accent: 'custom', custom }).catch((err) => toast(err.message, 'err'));
    }, 400);
  });
  // fond animé : appliqué tout de suite, enregistré avec le compte (remis comme avant si l'enregistrement échoue)
  $('#wallpaper-toggle', root).addEventListener('change', async (e) => {
    const input = e.target;
    const wallpaper = input.checked ? 'waves' : 'plain';
    const before = { ...state.user.prefs };
    applyAppearance({ ...before, wallpaper }, { animate: false });
    try {
      input.disabled = true;
      const { user } = await api.patch('/account/preferences', { wallpaper });
      state.user = { ...state.user, ...user };
    } catch (err) {
      applyAppearance(before, { animate: false });
      input.checked = before.wallpaper === 'waves';
      toast(err.message, 'err');
    } finally {
      input.disabled = false;
    }
  });
  $('#appearance-card', root).addEventListener('click', async (e) => {
    const button = e.target.closest('[data-theme-choice], [data-accent-choice]');
    if (!button || button.getAttribute('aria-pressed') === 'true') return;
    const change = button.dataset.themeChoice
      ? { theme: button.dataset.themeChoice }
      : { accent: button.dataset.accentChoice, ...(button.dataset.accentChoice === 'custom' ? { custom: customValue() } : {}) };
    if (change.accent) clearTimeout(customTimer); // un dégradé en attente d'enregistrement ne doit pas revenir par-dessus ce choix
    const before = { ...state.user.prefs };
    const group = button.parentElement;
    const next = { ...before, ...change };
    applyAppearance(next);
    press(next);
    try {
      group.setAttribute('aria-busy', 'true');
      const { user } = await api.patch('/account/preferences', change);
      state.user = { ...state.user, ...user };
    } catch (err) {
      applyAppearance(before);
      press(before);
      toast(err.message, 'err');
    } finally {
      group.removeAttribute('aria-busy');
    }
  });
}

// ---- Utilisateurs ----------------------------------------------------------------
const roleSelect = (name, value) =>
  html`<select name="${name}">${Object.entries(ROLE_LABEL).map(([v, label]) => html`<option value="${v}" ${v === value ? 'selected' : ''}>${label}</option>`)}</select>`;

async function usersTab(el, page) {
  const users = await api.get('/users');
  if (!page.active) return;
  setHTML(
    el,
    html`<div class="card">
      <div class="card-header">
        <h2>${icon('users')} Utilisateurs ${tip(
          html`<b>Master</b> : le compte créé à l'installation du panel. Accès complet ; il ne peut être ni supprimé ni rétrogradé, et seul lui-même peut changer son pseudo et son mot de passe.<br /><br />
            <b>Administrateur</b> : accès complet (toutes les applications, paramètres, utilisateurs, mises à jour, tunnel, stockage, machine, journal, suppression d'applications).<br /><br />
            <b>Utilisateur</b> : voit et gère uniquement les applications qu'il a créées et celles auxquelles on lui a donné accès (onglet « Utilisateurs » de chaque application), ainsi que son mot de passe. Ce qu'il peut créer (types, nombre d'applications et de serveurs, mémoire) se règle avec le bouton ${icon('shield')} « Permissions ».<br /><br />
            Il reste toujours au moins un administrateur.`,
        )}</h2>
        <span class="spacer"></span>
        <button class="btn btn-sm btn-primary" data-add>${icon('plus')} Ajouter un utilisateur</button>
      </div>
      <div class="fm-scroll">
        <table class="table users-table">
          <thead><tr><th>Nom</th><th>Grade</th><th class="hide-sm">Créé le</th><th></th></tr></thead>
          <tbody>
            ${users.map(
              (u) => html`<tr data-id="${u.id}" data-name="${u.username}">
                <td><div class="user-cell">${avatar(u)}<span class="truncate">${u.username}${u.id === state.user.id ? html` <span class="faint">(vous)</span>` : ''}</span></div></td>
                <td class="role-cell">${u.master
                  ? html`<span class="badge accent master-badge">${icon('crown')} Master</span> ${tip('Compte créé à l’installation du panel : administrateur qui ne peut être ni supprimé ni rétrogradé. Seul ce compte peut changer son propre pseudo et son mot de passe.')}`
                  : roleSelect('role', u.role)}</td>
                <td class="muted hide-sm">${formatDate(u.createdAt)}</td>
                <td>
                  <div class="file-actions">
                    <a class="btn btn-ghost btn-sm btn-icon" title="Voir son activité" aria-label="Voir l'activité de ${u.username}" href="/settings/journal/${u.id}">${icon('clock')}</a>
                    ${u.role === 'admin' ? '' : html`<button class="btn btn-ghost btn-sm btn-icon" title="Permissions" aria-label="Permissions de ${u.username}" data-perms>${icon('shield')}</button>`}
                    ${u.master && u.id !== state.user.id
                      ? ''
                      : html`<button class="btn btn-ghost btn-sm btn-icon" title="Changer le pseudo" data-rename>${icon('atSign')}</button>
                          <button class="btn btn-ghost btn-sm btn-icon" title="Définir un nouveau mot de passe" data-password>${icon('key')}</button>`}
                    ${u.id === state.user.id || u.master ? '' : html`<button class="btn btn-ghost btn-sm btn-icon" title="Supprimer" data-del>${icon('trash')}</button>`}
                  </div>
                </td>
              </tr>`,
            )}
          </tbody>
        </table>
      </div>
    </div>`,
  );

  el.addEventListener('change', (e) => {
    if (!e.target.matches('select[name=role]')) return;
    const row = e.target.closest('tr');
    const select = e.target;
    withBusy(select, async () => {
      try {
        await api.patch(`/users/${row.dataset.id}`, { role: select.value });
        toast(`${row.dataset.name} est maintenant ${ROLE_LABEL[select.value].toLowerCase()}`);
        if (row.dataset.id === state.user.id && select.value !== 'admin') location.reload();
      } catch (err) {
        rerender();
        throw err;
      }
    });
  });

  el.addEventListener('click', async (e) => {
    if (e.target.closest('[data-add]')) {
      const created = await modal({
        title: 'Nouvel utilisateur',
        confirmLabel: 'Créer',
        body: html`<div class="field"><label>Nom d'utilisateur</label><input type="text" name="username" autocomplete="off" /></div>
          <div class="field"><label>Mot de passe ${tip('8 caractères minimum.')}</label><input type="password" name="password" autocomplete="new-password" /></div>
          <div class="field"><label>Grade</label>${roleSelect('role', 'user')}</div>`,
        onConfirm: (values) => api.post('/users', values),
      });
      if (created) {
        toast(`Utilisateur ${created.username} créé`);
        rerender();
      }
      return;
    }
    const row = e.target.closest('tr[data-id]');
    if (!row) return;
    if (e.target.closest('[data-perms]')) {
      const user = users.find((u) => u.id === row.dataset.id);
      const p = user.perms;
      const TYPE_LABELS = { bot: 'Bot Discord', node: 'Site Node.js', static: 'Site statique', minecraft: 'Serveur Minecraft', fivem: 'Serveur FiveM', mongodb: 'Base MongoDB', mysql: 'Base MySQL', mariadb: 'Base MariaDB' };
      const number = (name, label, value, unit, help) =>
        html`<div class="field"><label>${label} ${tip(help)}</label><div class="input-unit"><input type="number" name="${name}" value="${value}" min="0" step="1" /><span>${unit}</span></div></div>`;
      const saved = await modal({
        title: `Permissions de ${user.username}`,
        confirmLabel: 'Enregistrer',
        cls: 'perms-modal',
        body: html`<div class="field"><label>Peut créer ${tip('Types d’applications que ce compte peut créer. Un NAS ne se crée que par un administrateur.')}</label>
            <div class="perm-grid">
              ${Object.entries(TYPE_LABELS).map(([id, label]) => html`<label class="check">${toggle(`type-${id}`, p.createTypes.includes(id), { sm: true, label })}<span>${label}</span></label>`)}
            </div>
          </div>
          <div class="form-grid">
            ${number('maxApps', 'Applications au maximum', p.maxApps, 'app.', 'Nombre d’applications que ce compte peut créer, tous types confondus. 0 : sans limite.')}
            ${number('maxServers', 'Serveurs de jeu au maximum', p.maxServers, 'serv.', 'Nombre de serveurs de jeu (Minecraft, FiveM) que ce compte peut créer. 0 : sans limite.')}
            ${number('maxServerRam', 'Mémoire par serveur', p.maxServerRam, 'Mo', 'Mémoire maximale qu’il peut donner à un serveur Minecraft. 0 : sans limite.')}
            ${number('maxServerCores', 'Cœurs par serveur', p.maxServerCores || 0, 'cœurs', 'Nombre de cœurs du processeur qu’il peut donner à un serveur Minecraft (« Tous » ne lui est plus proposé). Ses serveurs déjà créés sont ramenés à cette limite au prochain démarrage. 0 : sans limite.')}
          </div>
          <div class="perm-grid">
            <label class="check">${toggle('remoteFiles', p.remoteFiles, { sm: true })}<span>Accès SFTP et lecteur réseau ${tip('Se connecter aux fichiers de ses applications depuis un ordinateur (SFTP, lecteur réseau).')}</span></label>
            <label class="check">${toggle('systemStats', p.systemStats, { sm: true })}<span>Statistiques de la machine ${tip('Voir la page Statistiques (processeur, mémoire, réseau de la machine).')}</span></label>
            <label class="check">${toggle('deleteOwn', p.deleteOwn, { sm: true })}<span>Supprimer ses applications ${tip('Supprimer les applications qu’il a créées (sinon : administrateurs seulement).')}</span></label>
            <label class="check">${toggle('requireDomain', p.requireDomain, { sm: true })}<span>Domaine obligatoire ${tip('Ses sites et serveurs de jeu doivent avoir un nom de domaine : impossible de les créer sans, ou de retirer le dernier.')}</span></label>
          </div>
          <div class="error-text"></div>`,
        onConfirm: (values, form) =>
          api.patch(`/users/${user.id}`, {
            perms: {
              createTypes: Object.keys(TYPE_LABELS).filter((id) => form[`type-${id}`].checked),
              maxApps: Number(values.maxApps) || 0,
              maxServers: Number(values.maxServers) || 0,
              maxServerRam: Number(values.maxServerRam) || 0,
              maxServerCores: Number(values.maxServerCores) || 0,
              remoteFiles: form.remoteFiles.checked,
              systemStats: form.systemStats.checked,
              deleteOwn: form.deleteOwn.checked,
              requireDomain: form.requireDomain.checked,
            },
          }),
      });
      if (saved) {
        toast(`Permissions de ${user.username} enregistrées`);
        rerender();
      }
      return;
    }
    if (e.target.closest('[data-rename]')) {
      const renamed = await modal({
        title: `Nouveau pseudo pour ${row.dataset.name}`,
        confirmLabel: 'Renommer',
        body: html`<div class="field"><label>Pseudo ${tip('Il sert aussi à se connecter : prévenez la personne. 3 à 32 caractères : lettres, chiffres, . _ -')}</label><input type="text" name="username" value="${row.dataset.name}" autocomplete="off" spellcheck="false" /></div>`,
        onConfirm: (values) => api.patch(`/users/${row.dataset.id}`, { username: values.username.trim() }),
      });
      if (renamed) {
        toast(`${row.dataset.name} s’appelle maintenant ${renamed.username}`);
        if (renamed.id === state.user.id) {
          state.user = { ...state.user, username: renamed.username };
          window.dispatchEvent(new Event('astra:user'));
        }
        rerender();
      }
      return;
    }
    if (e.target.closest('[data-password]')) {
      const done = await modal({
        title: `Nouveau mot de passe pour ${row.dataset.name}`,
        confirmLabel: 'Enregistrer',
        body: html`<div class="field"><label>Mot de passe ${tip('8 caractères minimum. L’utilisateur sera déconnecté de ses sessions en cours.')}</label><input type="password" name="password" autocomplete="new-password" /></div>`,
        onConfirm: (values) => api.patch(`/users/${row.dataset.id}`, { password: values.password }),
      });
      if (done) toast('Mot de passe modifié');
    }
    const del = e.target.closest('[data-del]');
    if (del) {
      if (!(await confirmDialog('Supprimer cet utilisateur ?', `${row.dataset.name} ne pourra plus se connecter.`, { danger: true, confirmLabel: 'Supprimer' }))) return;
      await withBusy(del, async () => {
        await api.del(`/users/${row.dataset.id}`);
        rerender();
      });
    }
  });
}

// ---- Mises à jour ------------------------------------------------------------------
async function updateTab(el, page) {
  let info = await api.get('/update');
  if (!page.active) return;
  let logTimer = null;
  let refreshTimer = null;
  page.onCleanup(() => {
    clearTimeout(logTimer);
    clearInterval(refreshTimer);
  });

  const draw = () => {
    const inst = info.installed;
    const every = Math.round((info.interval || 30_000) / 1000);
    setHTML(
      el,
      html`<div class="stack">
        <div class="card">
          <div class="card-header">
            <h2>${icon('arrowUpCircle')} Mises à jour d'AstraPanel ${tip(html`Le panel lit en continu (toutes les ${every} secondes) la version publiée sur la branche <code>${info.branch}</code> du dépôt GitHub.`)}</h2>
            <span class="spacer"></span>
            ${inst ? html`<button class="btn btn-sm" data-check>${icon('refresh')} Vérifier maintenant</button>` : ''}
          </div>
          <div class="card-body">
            ${inst
              ? html`<label class="check update-auto">${toggle('auto', info.auto, { id: 'auto-update' })}<span>Mises à jour automatiques ${tip('Dès qu’une nouvelle version est publiée, le panel l’installe tout seul : 1 à 3 minutes, pendant lesquelles le panel redémarre et vos applications sont relancées automatiquement. Une mise à jour qui échoue n’est retentée que 6 heures plus tard.')}</span></label>`
              : ''}
            ${!inst ? html`<div class="alert warn">${icon('alert')}<div>Ce panel n'a pas été installé depuis un clone Git : la mise à jour automatique est indisponible. Réinstallez-le avec <code>install.sh</code>.</div></div>` : ''}
            ${inst && !info.updater
              ? html`<div class="alert warn">${icon('alert')}<div>Le service de mise à jour n'est pas encore installé sur la machine. Faites une dernière mise à jour en SSH, en réinstallant la dernière version (tutoriel, étape 5 : <code>git clone</code> puis <code>sudo ./install.sh</code>) : les suivantes se feront d'ici.</div></div>`
              : ''}
            ${info.error ? html`<div class="alert err">${icon('alert')}<div>${info.error}</div></div>` : ''}
            ${inst
              ? html`<table class="table kv-table">
                  <tbody>
                    <tr><td class="muted">Version installée</td><td><b>${inst.version}</b> <span class="muted">· commit <code>${short(inst.commit)}</code></span></td></tr>
                    <tr><td class="muted">Dernière version publiée</td><td>${info.latestVersion ? html`<b>${info.latestVersion}</b> <span class="muted">· branche <code>${info.branch}</code></span>` : html`<span class="muted">pas encore vérifiée</span>`}</td></tr>
                    ${inst.installedAt ? html`<tr><td class="muted">Installée le</td><td>${formatDate(inst.installedAt)}</td></tr>` : ''}
                    <tr><td class="muted">Dépôt</td><td class="mono truncate">${inst.repo || '—'}</td></tr>
                    <tr><td class="muted">Vérification</td><td>en continu <span class="muted" id="last-check">${info.checking ? '· vérification en cours…' : info.lastCheck ? `· dernière : ${formatTime(info.lastCheck)}` : ''}</span></td></tr>
                  </tbody>
                </table>`
              : ''}
          </div>
        </div>

        ${info.available
          ? html`<div class="card highlight-ok">
              <div class="card-header">
                <h2>${icon('sparkles')} Nouvelle version disponible : ${info.latestVersion} ${tip('Pendant la mise à jour (1 à 3 minutes), le panel redémarre et vos applications sont relancées automatiquement.')}</h2>
                <span class="spacer"></span>
                <code>${short(info.latestCommit)}</code>
              </div>
              ${info.commits.length
                ? html`<div class="card-body">
                    <ul class="commits">
                      ${info.commits.map((c) => html`<li><span>${c.message}</span><span class="muted"> — ${c.author}${c.date ? `, ${formatDate(c.date)}` : ''}</span></li>`)}
                    </ul>
                  </div>`
                : ''}
              <div class="card-foot">
                <button class="btn btn-primary" data-apply ${info.updater && !info.pending ? '' : 'disabled'}>${icon('arrowUpCircle')} Mettre à jour vers la ${info.latestVersion}</button>
              </div>
            </div>`
          : inst && info.latestVersion && !info.error
            ? html`<div class="alert ok">${icon('check')}<div>Le panel est à jour : version ${inst.version}.</div></div>`
            : ''}

        <div class="card ${info.run || info.pending ? '' : 'hidden'}" id="run-card">
          <div class="card-header"><h2>${icon('terminal')} Dernière mise à jour</h2><span class="spacer"></span><span id="run-state"></span></div>
          <pre class="code update-log" id="update-log"></pre>
        </div>
      </div>`,
    );

    $('#auto-update', el)?.addEventListener('change', async (e) => {
      const input = e.target;
      input.disabled = true;
      try {
        info = await api.put('/update/auto', { enabled: input.checked });
        toast(input.checked ? 'Mises à jour automatiques activées' : 'Mises à jour automatiques désactivées');
        if (page.active) draw();
      } catch (err) {
        input.checked = !input.checked;
        toast(err.message, 'err');
      } finally {
        input.disabled = false;
      }
    });
    $('[data-check]', el)?.addEventListener('click', (e) =>
      withBusy(e.target.closest('button'), async () => {
        info = await api.post('/update/check');
        if (!page.active) return;
        draw();
        if (!info.error) toast(info.available ? `La version ${info.latestVersion} est disponible` : 'Le panel est à jour', info.available ? 'info' : 'ok');
      }),
    );
    $('[data-apply]', el)?.addEventListener('click', async (e) => {
      if (!(await confirmDialog(`Mettre à jour vers la version ${info.latestVersion} ?`, 'Le panel va télécharger la nouvelle version puis redémarrer. Cela prend 1 à 3 minutes.', { confirmLabel: 'Mettre à jour' }))) return;
      await withBusy(e.target.closest('button'), async () => {
        await api.post('/update/apply');
        openUpdateOverlay({ target: info.latestVersion, current: info.installed?.version });
        startedAt = Date.now();
        $('#run-card', el).classList.remove('hidden');
        followLog();
      });
    });
    if (info.run || info.pending) followLog();
  };

  // Les vérifications automatiques du serveur apparaissent sans recharger la page.
  refreshTimer = setInterval(async () => {
    if (startedAt || info.pending) return; // une mise à jour est en cours : le journal a la main
    const next = await api.get('/update').catch(() => null);
    if (!next || !page.active) return;
    const changed = ['latestVersion', 'available', 'error', 'auto', 'pending'].some((k) => next[k] !== info[k]);
    info = next;
    if (changed) draw();
    else {
      const last = $('#last-check', el);
      if (last) last.textContent = info.checking ? '· vérification en cours…' : info.lastCheck ? `· dernière : ${formatTime(info.lastCheck)}` : '';
    }
    // mise à jour automatique lancée par le serveur : le journal s'affiche ici aussi
    if (info.pending || info.run?.state === 'running') followLog();
  }, 15_000);

  // Suit le journal de la mise à jour ; le panel redémarre en cours de route (requêtes en échec un moment).
  let startedAt = 0;
  async function followLog() {
    clearTimeout(logTimer);
    const stateEl = $('#run-state', el);
    const logEl = $('#update-log', el);
    if (!stateEl) return;
    try {
      const { log, run } = await api.get('/update/log');
      if (!page.active) return;
      logEl.textContent = log || 'En attente du service de mise à jour…';
      logEl.scrollTop = logEl.scrollHeight;
      const fresh = run && run.at >= startedAt - 5000;
      if (run?.state === 'done' && startedAt && fresh) {
        stateEl.innerHTML = String(html`<span class="badge st-running">Terminée</span>`);
        toast('Mise à jour terminée : rechargement du panel…');
        setTimeout(clearCacheAndReload, 2000);
        return;
      }
      if (run?.state === 'failed') {
        stateEl.innerHTML = String(html`<span class="badge st-crashed">Échec</span>`);
        return;
      } else if (run?.state === 'done') {
        stateEl.innerHTML = String(html`<span class="badge plain">${formatDate(run.at)}</span>`);
        if (!startedAt) return;
      } else {
        stateEl.innerHTML = String(html`<span class="badge st-busy">${run?.message || 'En attente…'}</span>`);
      }
    } catch {
      stateEl.innerHTML = String(html`<span class="badge st-restarting">Redémarrage du panel…</span>`);
    }
    if (page.active) logTimer = setTimeout(followLog, 2000);
  }

  draw();
}

// ---- Tunnel Cloudflare ----------------------------------------------------------------
async function tunnelTab(el, page) {
  let status = await api.get('/tunnel');
  // serveurs Minecraft avec un domaine : adresse IP publique, pour les enregistrements à créer à la main (mode jeton)
  let mcPublicIp = null;
  if (state.apps.some((x) => x.type === 'minecraft' && x.domains?.length)) {
    mcPublicIp = (await api.get('/minecraft/network').catch(() => null))?.publicIp || null;
  }
  if (!page.active) return;
  // Mode affiché : « géré depuis le site » seulement si un jeton de tunnel y est enregistré ; sinon le mode
  // recommandé (géré depuis le panel), y compris pendant sa configuration.
  const initialMode = (st) => (st.mode === 'token' && st.token ? 'token' : 'api');
  let mode = initialMode(status);
  let accounts = null;
  let pollTimer = null;
  let source = null;
  page.onCleanup(() => {
    clearTimeout(pollTimer);
    source?.close();
  });

  const connection = () => {
    if (!status.running) return html`<span class="badge">Arrêté</span>`;
    if (status.ready?.readyConnections > 0) return html`<span class="badge st-running">Connecté · ${status.ready.readyConnections} liaison(s)</span>`;
    return html`<span class="badge st-restarting">Connexion…</span>`;
  };
  const isReady = () => (status.mode === 'api' ? Boolean(status.api.tunnelId) : Boolean(status.token));

  // cloudflared : « Mettre à jour » seulement si une version plus récente existe, sinon « Vérifier les mises à jour »
  function cloudflaredRow() {
    const latest = status.latest;
    let info;
    let button;
    if (!status.binary) {
      info = 'Non installé : il sera téléchargé automatiquement à la création du tunnel.';
      button = html`<button class="btn btn-sm btn-primary" data-install>${icon('download')} Installer cloudflared</button>`;
    } else {
      info = `Version ${status.version || 'inconnue'}${status.binary === 'cloudflared' ? ' (installée sur le système)' : ''}`;
      if (status.updateAvailable) {
        info += ` · la version ${latest.version} est disponible`;
        button = html`<button class="btn btn-sm btn-primary" data-install>${icon('download')} Mettre à jour vers la ${latest.version}</button>`;
      } else {
        if (latest?.version && !latest.error) info += ' · à jour';
        button = html`<button class="btn btn-sm" data-check-update>${icon('refresh')} Vérifier les mises à jour</button>`;
      }
    }
    const checked = latest?.checkedAt ? `Dernière vérification à ${formatTime(latest.checkedAt)}` : '';
    return html`<div class="row">
      <div class="state-text">
        <div class="label">cloudflared</div>
        <div class="hint">${info}</div>
        ${latest?.error ? html`<div class="hint warn-text">${latest.error}</div>` : checked ? html`<div class="hint faint">${checked}</div>` : ''}
      </div>
      <span class="spacer"></span>
      ${button}
    </div>`;
  }

  function stateCard() {
    const ready = isReady();
    return html`<div class="card-header"><h2>${icon('server')} État</h2><span class="spacer"></span><span id="conn-badge">${connection()}</span></div>
      <div class="card-body tunnel-status">
        ${cloudflaredRow()}
        <div class="row">
          <div class="state-text">
            <div class="label">Tunnel actif ${tip(ready ? 'Le tunnel démarre automatiquement avec le panel.' : 'Configurez d’abord un tunnel ci-dessous (« Mode de gestion ») pour pouvoir l’activer.')}</div>
          </div>
          <span class="spacer"></span>
          <button class="btn btn-ghost btn-sm" data-restart ${status.running ? '' : 'disabled'}>${icon('restart')} Redémarrer</button>
          <label class="check inline">${toggle('enabled', status.enabled, { id: 'tunnel-enabled', disabled: !ready || !status.binary, label: 'Tunnel actif' })}</label>
        </div>
      </div>`;
  }

  // Tunnel configuré : état, domaines publiés et journal d'abord ; informations du tunnel et boutons pour changer sa
  // configuration tout en bas. Pas encore configuré : la configuration juste sous l'état.
  function draw() {
    const configured = isReady();
    const routesShown = status.mode === 'api' && Boolean(status.api.tunnelId);
    const modeCard = html`<div class="card" id="mode-card">
          <div class="card-header">
            <h2>${icon('sliders')} ${configured ? 'Configuration du tunnel' : 'Mode de gestion'} ${tip(
              html`Le <b>tunnel Cloudflare</b> met vos sites en ligne sur votre nom de domaine, en HTTPS, <b>sans ouvrir de port sur votre box</b>
                (il fonctionne même sans IPv4 publique) : la machine garde une connexion sortante vers Cloudflare, qui lui transmet les visites.<br /><br />
                Avant de commencer, votre nom de domaine doit être ajouté à votre compte Cloudflare (offre gratuite) et marqué « Active » :
                <a href="${helpHref('cloudflare', '3-ajouter-votre-nom-de-domaine-à-cloudflare')}">étape 3 du tutoriel</a>.`,
            )}</h2>
            <span class="spacer"></span>
            <a class="btn btn-ghost btn-sm" href="${helpHref('cloudflare')}">${icon('book')} Tutoriel</a>
          </div>
          <div class="card-body">
            <div class="choices">
              <button type="button" class="choice ${mode === 'api' ? 'selected' : ''}" data-mode="api">
                <div class="t">${icon('sparkles')} Géré depuis le panel</div>
                <div class="d">Recommandé. Avec un jeton d'API, le panel crée le tunnel et les enregistrements DNS : ajoutez un domaine à une application, il est en ligne.</div>
              </button>
              <button type="button" class="choice ${mode === 'token' ? 'selected' : ''}" data-mode="token">
                <div class="t">${icon('globe')} Géré depuis le site Cloudflare</div>
                <div class="d">Vous créez le tunnel et ses adresses publiques dans le tableau de bord Cloudflare ; le panel fait seulement tourner le tunnel.</div>
              </button>
            </div>
          </div>
          <div class="card-body" id="mode-body" style="padding-top:0"></div>
        </div>`;
    const logCard = html`<div class="card">
          <div class="card-header"><h2>${icon('terminal')} Journal du tunnel</h2></div>
          <div class="console small"><div class="console-output" id="tunnel-log"></div></div>
        </div>`;
    setHTML(
      el,
      html`<div class="stack">
        <div class="card" id="state-card">${stateCard()}</div>
        ${routesShown ? html`<div class="card" id="routes-card">${routesCard()}</div>` : ''}
        ${configured ? html`${logCard}${modeCard}` : html`${modeCard}${logCard}`}
        ${configured || status.api.connected
          ? html`<div class="row"><span class="spacer"></span><button class="btn btn-danger btn-sm" data-reset>${icon('trash')} Supprimer la configuration du tunnel</button></div>`
          : ''}
      </div>`,
    );
    drawMode();
    openLog();
  }

  // Libellé d'un bouton du site Cloudflare (en anglais à l'écran), avec sa traduction
  const ui = (label, fr = '') => html`<b class="ui-label">${label}</b>${fr ? html` <span class="muted">(${fr})</span>` : ''}`;

  const siteLinks = () => {
    const sites = state.apps.filter((x) => x.port);
    return sites.length
      ? html`<div class="row site-links">${sites.map((x) => html`<a class="btn btn-sm" href="/apps/${x.id}/settings">${icon('globe')} ${x.name}${x.domains?.length ? ` · ${x.domains[0]}` : ' : ajouter un domaine'}</a>`)}</div>`
      : html`<p class="hint">Vous n'avez pas encore de site : créez-en un avec <a href="/new">Nouvelle application</a>.</p>`;
  };

  const publishGuide = () => html`<ol class="guide">
      <li>Ouvrez l'application (le site) dans le panel, onglet <b>Paramètres</b>.</li>
      <li>Dans <b>Nom(s) de domaine</b>, tapez un sous-domaine, choisissez le domaine, puis <b>+</b>.</li>
      <li>Cliquez sur <b>Enregistrer</b>. Le panel crée tout seul la route du tunnel et l'enregistrement DNS : le site est en ligne en HTTPS en moins d'une minute, et apparaît dans « Domaines publiés » comme « En ligne ».</li>
    </ol>
    ${siteLinks()}`;

  const appsTable = () =>
    html`<table class="table compact">
      <thead><tr><th>Site</th><th>À indiquer dans « Service URL »</th></tr></thead>
      <tbody>
        ${state.apps.filter((a) => a.port && a.type !== 'minecraft').length
          ? state.apps.filter((a) => a.port && a.type !== 'minecraft').map((a) => html`<tr><td>${a.name}</td><td><code>http://localhost:${a.port}</code></td></tr>`)
          : html`<tr><td colspan="2" class="muted">Aucun site pour l'instant.</td></tr>`}
        <tr><td>Panel AstraPanel</td><td><code>http://localhost:${location.port || '8080'}</code></td></tr>
      </tbody>
    </table>`;

  // Mode « jeton » : le panel n'a pas accès au DNS ; enregistrements à créer soi-même pour les serveurs Minecraft
  const mcTokenGuide = () => {
    const servers = state.apps.filter((a) => a.type === 'minecraft' && a.domains?.length);
    if (!servers.length) return '';
    return html`<div class="alert info mc-guide" style="margin-top:14px">${icon('cube')}<div>
      <b>Serveurs Minecraft</b> ${tip('Le tunnel ne transporte pas Minecraft : leur domaine doit pointer directement sur l’adresse IP publique de votre box. Avec le mode « Géré depuis le panel », ces enregistrements sont créés et tenus à jour automatiquement.')}
      <ol class="guide">
        ${servers.map(
          (a) => html`<li>Cloudflare → DNS → <b>Add record</b> : <code>A</code> <code>${a.domains[0]}</code> → <code>${status.publicIp || mcPublicIp || 'votre adresse IP publique'}</code>, proxy désactivé (nuage gris)${a.port !== 25565 ? html`, puis <code>SRV</code> <code>_minecraft._tcp.${a.domains[0]}</code> : priorité 0, poids 5, port ${a.port}, cible <code>${a.domains[0]}</code>` : ''}. Dans la box : port TCP ${a.port} vers cette machine.</li>`,
        )}
      </ol>
    </div></div>`;
  };

  function drawMode() {
    const box = $('#mode-body', el);
    if (mode === 'token') {
      setHTML(
        box,
        html`${status.mode === 'token' && status.token
            ? html`<div class="alert info">${icon('check')}<div>Tunnel configuré : <code>${status.token.tunnelId}</code></div></div>`
            : ''}
          <ol class="stepper">
            <li>
              <div class="stepper-title">Créer le tunnel sur le site de Cloudflare</div>
              <ol class="guide">
                <li>Ouvrez <a href="https://dash.cloudflare.com/" target="_blank" rel="noopener">dash.cloudflare.com</a> et connectez-vous.</li>
                <li>Dans le menu de gauche, cliquez sur ${ui('Networking', 'Réseau')}, puis sur ${ui('Tunnels')}.</li>
                <li>Cliquez sur ${ui('Create a tunnel', 'créer un tunnel')}, donnez-lui un nom (par exemple <code>mon-serveur</code>), puis cliquez sur ${ui('Create Tunnel')}.</li>
              </ol>
            </li>
            <li>
              <div class="stepper-title">Donner le jeton du tunnel au panel</div>
              <ol class="guide">
                <li>Cloudflare affiche une page d'installation : choisissez le système ${ui('Debian')}.</li>
                <li>Copiez la commande affichée. Elle ressemble à <code>sudo cloudflared service install eyJhIjoi…</code>. <b>Ne la lancez pas sur la machine</b> : le panel s'en occupe.</li>
                <li>Collez-la dans le champ en bas de cette page, puis cliquez sur <b>Enregistrer et démarrer</b>. L'état en haut de la page passe à « Connecté ».</li>
                <li>Revenez sur Cloudflare : le connecteur apparaît comme connecté. Cliquez sur ${ui('Continue', 'continuer')}.</li>
              </ol>
            </li>
            <li>
              <div class="stepper-title">Publier vos sites</div>
              <ol class="guide">
                <li>Sur Cloudflare, ouvrez votre tunnel (${ui('Networking')} → ${ui('Tunnels')} → nom du tunnel), puis l'onglet ${ui('Routes')}.</li>
                <li>Cliquez sur ${ui('Add route', 'ajouter une route')}, puis sur ${ui('Published application', 'application publiée')}.</li>
                <li>Remplissez ${ui('Subdomain', 'sous-domaine, par exemple blog ; vide pour le domaine seul')}, choisissez votre domaine dans ${ui('Domain', 'domaine')}, et indiquez dans ${ui('Service URL', 'adresse du service')} l'adresse du site donnée dans le tableau ci-dessous.</li>
                <li>Cliquez sur ${ui('Add route')}. Cloudflare crée lui-même l'enregistrement DNS : le site est en ligne en HTTPS.</li>
              </ol>
            </li>
          </ol>
          ${appsTable()}
          ${mcTokenGuide()}
          <form id="token-form" style="margin-top:16px">
            <div class="field">
              <label>Jeton du tunnel (ou commande complète)</label>
              <textarea name="token" class="mono" rows="3" placeholder="cloudflared service install eyJhIjoi…" spellcheck="false"></textarea>
            </div>
            <div class="row"><span class="spacer"></span><button class="btn btn-primary" type="submit">${icon('save')} Enregistrer et démarrer</button></div>
          </form>`,
      );
      $('#token-form', box).addEventListener('submit', (e) => {
        e.preventDefault();
        const token = e.target.token.value;
        withBusy($('[type=submit]', e.target), async () => {
          if (!status.binary) await api.post('/tunnel/install');
          status = await api.post('/tunnel/token', { token });
          toast('Tunnel enregistré et démarré');
          refresh(true);
        });
      });
      return;
    }

    // Mode API
    const a = status.api;
    const tokenGuide = () => html`<ol class="guide">
        <li>Ouvrez <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener">dash.cloudflare.com/profile/api-tokens</a> (menu ${ui('Paramètres utilisateur')} → ${ui('Identifiants API')} → ${ui('Jetons API')}), puis cliquez sur ${ui('Créer un jeton')}.</li>
        <li>Dans ${ui('Nom du jeton')}, écrivez <code>AstraPanel</code>.</li>
        <li>Dans ${ui('Politiques')}, cliquez sur ${ui('Commencer de zéro')} (la ligne marquée <i>Custom</i>). Une politique <b>Zone</b> s'ouvre :
          <ul>
            <li>laissez ${ui('Inclure')} et ${ui('Toutes les zones')} ;</li>
            <li>dépliez la catégorie ${ui('DNS & Zones')} et cochez <b>DNS</b> avec le niveau <b>Modifier</b>, et <b>Zone</b> avec le niveau <b>Lire</b>.</li>
          </ul>
        </li>
        <li>Cliquez sur ${ui('Ajouter une nouvelle politique')} et choisissez le type <b>Compte</b> :
          <ul>
            <li>laissez ${ui('Inclure')} et choisissez votre compte ;</li>
            <li>dans ${ui('Rechercher des groupes d’autorisations…')}, tapez <code>Tunnel</code> et cochez <b>Cloudflare Tunnel</b> avec le niveau <b>Modifier</b>.</li>
          </ul>
        </li>
        <li>Vérifiez les deux politiques : <b>Politique Zone</b> « DNS Write, Zone Read » et <b>Politique Compte</b> « Cloudflare Tunnel Write ».</li>
        <li>${ui('Expiration du jeton')} : choisissez ${ui('Pas d’expiration')} (sinon le panel ne pourra plus publier de domaines à l'échéance). Laissez ${ui('Filtrage des adresses IP client')} vide.</li>
        <li>Cliquez sur ${ui('Continuer vers le résumé')}, validez la création, puis <b>copiez le jeton</b> : il ne sera plus jamais affiché. Collez-le ci-dessous.</li>
      </ol>
      <p class="hint">Tableau de bord Cloudflare en anglais ? ${tip(html`Les mêmes boutons s'appellent <i>Create Token</i>, <i>Custom token</i>, <i>Add more</i>, <i>Continue to summary</i>, et les niveaux <i>Edit</i> / <i>Read</i>.`)}</p>`;
    const apiForm = () => html`<form id="api-form" class="input-group">
        <input type="password" name="apiToken" class="mono" placeholder="${a.connected ? 'Collez le nouveau jeton d’API' : 'Collez ici le jeton d’API'}" autocomplete="off" required />
        <button class="btn ${a.connected ? '' : 'btn-primary'}" type="submit">${a.connected ? 'Remplacer' : 'Connecter'}</button>
      </form>`;
    const setupForm = () => html`<form id="setup-form" class="stack-sm">
        <div class="field">
          <label for="tunnel-account">Compte Cloudflare</label>
          <select id="tunnel-account" name="accountId" ${a.connected ? '' : 'disabled'}>
            ${accounts
              ? accounts.map((x) => html`<option value="${x.id}" ${x.id === a.accountId ? 'selected' : ''}>${x.name}</option>`)
              : a.accountId
                ? html`<option value="${a.accountId}">${a.accountName}</option>`
                : html`<option value="">${a.connected ? 'Chargement des comptes…' : 'Connectez d’abord le jeton (étape 1)'}</option>`}
          </select>
        </div>
        <div class="field">
          <label for="tunnel-name">Nom du tunnel</label>
          <div class="input-group">
            <input type="text" id="tunnel-name" name="name" class="mono" value="${a.tunnelName || `astrapanel-${location.hostname.split('.')[0] || 'serveur'}`}" ${a.connected ? '' : 'disabled'} />
            <button class="btn btn-primary" type="submit" ${a.connected ? '' : 'disabled'}>${a.tunnelId ? 'Relier à nouveau' : 'Créer le tunnel'}</button>
          </div>
        </div>
      </form>`;
    // les volets ouverts restent ouverts quand la page se redessine
    const opened = new Set([...box.querySelectorAll('details[open][data-key]')].map((d) => d.dataset.key));
    const open = (key, byDefault = false) => (opened.has(key) || (byDefault && !box.childElementCount) ? 'open' : '');

    setHTML(
      box,
      a.tunnelId
        ? html`<div class="card inner tunnel-summary">
              <div class="card-header"><h3>${icon('check')} Tunnel prêt</h3></div>
              <table class="table kv-table">
                <tbody>
                  <tr><td class="muted">Compte Cloudflare</td><td>${a.accountName || a.accountId}</td></tr>
                  <tr><td class="muted">Tunnel</td><td><b>${a.tunnelName}</b> <code>${a.tunnelId.slice(0, 8)}…</code></td></tr>
                  <tr><td class="muted">Jeton d'API</td><td><code>${a.apiToken}</code></td></tr>
                </tbody>
              </table>
            </div>
            <details class="fold" data-key="token" ${open('token')}>
              <summary>${icon('key')} Remplacer le jeton d'API ${tip('Utile si le jeton a expiré ou a été supprimé sur Cloudflare. Le tunnel et les domaines restent en place.')}</summary>
              <div class="fold-body">
                ${apiForm()}
                <details class="sub-fold" data-key="token-guide" ${open('token-guide')}><summary>Comment créer un jeton</summary>${tokenGuide()}</details>
              </div>
            </details>
            <details class="fold" data-key="setup" ${open('setup')}>
              <summary>${icon('sliders')} Changer de compte ou recréer le tunnel ${tip('Recrée le tunnel (ou le retrouve s’il existe déjà sous ce nom) puis republie tous les domaines.')}</summary>
              <div class="fold-body">
                ${setupForm()}
              </div>
            </details>`
        : html`<ol class="stepper">
              <li class="${a.connected ? 'done' : ''}">
                <div class="stepper-title">Créer un jeton d'API Cloudflare ${tip('Ce jeton autorise le panel à créer le tunnel et les enregistrements DNS de vos sites, et rien d’autre. Les boutons du site de Cloudflare sont écrits ici comme à l’écran.')} ${a.connected ? html`<span class="badge st-running">Fait</span>` : ''}</div>
                <details class="sub-fold" data-key="token-guide" ${a.connected ? open('token-guide') : 'open'}>
                  <summary>${a.connected ? 'Revoir comment créer un jeton' : 'Comment créer le jeton (2 minutes)'}</summary>
                  ${tokenGuide()}
                </details>
                ${a.connected ? html`<p class="hint">Jeton enregistré : <code>${a.apiToken}</code> ${tip('Pour le remplacer, collez-en un autre ci-dessous.')}</p>` : ''}
                ${apiForm()}
              </li>
              <li class="${a.connected ? '' : 'disabled'}">
                <div class="stepper-title">Créer le tunnel ${tip(html`Choisissez votre compte Cloudflare, gardez le nom proposé (ou changez-le), puis cliquez sur <b>Créer le tunnel</b>.
                  Le panel installe cloudflared si besoin, crée le tunnel sur votre compte et le démarre : l'état en haut de la page passe à « Connecté ».`)}</div>
                ${setupForm()}
              </li>
              <li class="disabled">
                <div class="stepper-title">Mettre un site en ligne</div>
                ${publishGuide()}
              </li>
            </ol>`,
    );

    $('#api-form', box)?.addEventListener('submit', (e) => {
      e.preventDefault();
      const apiToken = e.target.apiToken.value;
      withBusy($('[type=submit]', e.target), async () => {
        ({ accounts } = await api.post('/tunnel/api/connect', { apiToken }));
        status = await api.get('/tunnel');
        toast('Jeton d’API vérifié');
        drawMode();
      });
    });
    if (a.connected && !accounts) {
      api.get('/tunnel/api/accounts').then(
        (r) => {
          accounts = r.accounts;
          if (page.active && mode === 'api' && !$('#setup-form [name=accountId]:focus', el)) drawMode();
        },
        (err) => toast(err.message, 'err'),
      );
    }
    $('#setup-form', box)?.addEventListener('submit', (e) => {
      e.preventDefault();
      const { accountId, name } = Object.fromEntries(new FormData(e.target));
      withBusy($('[type=submit]', e.target), async () => {
        if (!status.binary) await api.post('/tunnel/install');
        const result = await api.post('/tunnel/api/setup', { accountId, name });
        status = result.status;
        routingWarnings({ tunnel: result.sync });
        toast('Tunnel prêt');
        refresh(true);
      });
    });
  }

  function routesCard() {
    const synced = new Map((status.lastSync?.routes || []).map((r) => [r.hostname, r]));
    const STATUS = { ok: ['st-running', 'En ligne'], conflict: ['st-crashed', 'Conflit DNS'], 'no-zone': ['st-restarting', 'Domaine inconnu'], error: ['st-crashed', 'Erreur'] };
    return html`
      <div class="card-header">
        <h2>${icon('globe')} Domaines publiés</h2>
        <span class="spacer"></span>
        ${status.lastSync ? html`<span class="hint hide-sm">Synchronisé à ${formatTime(status.lastSync.at)}</span>` : ''}
        <button class="btn btn-sm" data-sync>${icon('refresh')} Synchroniser</button>
      </div>
      ${status.lastSync?.error && !synced.size ? html`<div class="alert err" style="margin:12px">${icon('alert')}<div>${status.lastSync.error}</div></div>` : ''}
      <div class="fm-scroll">
        <table class="table compact">
          <thead><tr><th>Domaine</th><th class="hide-sm">Vers</th><th>État</th></tr></thead>
          <tbody>
            ${status.routes.length
              ? status.routes.map((r) => {
                  const s = synced.get(r.hostname);
                  const [cls, label] = s ? STATUS[s.status] || ['', s.status] : ['', 'À synchroniser'];
                  const sftpRoute = r.kind === 'sftp' || r.kind === 'webdav';
                  const davLocal = r.kind === 'webdav-local'; // nom local du lecteur réseau : vers la machine
                  const mc = r.kind === 'minecraft' || r.kind === 'fivem' || sftpRoute || davLocal; // « DNS uniquement »
                  return html`<tr>
                    <td>${mc ? html`<b>${r.hostname}</b>` : html`<a href="https://${r.hostname}" target="_blank" rel="noopener">${r.hostname}</a>`}<div class="hint">${r.label}</div></td>
                    <td class="hide-sm">${davLocal
                      ? html`<span class="route-mc">${icon('disk')} Lecteur réseau ${tip('Nom pour le lecteur réseau chez soi : il pointe directement sur l’adresse de cette machine sur le réseau local (enregistrement A « DNS uniquement », tenu à jour si elle change). Rien à ouvrir dans la box.')}</span><div class="hint">DNS uniquement · réseau local${s?.ip ? ` · ${s.ip}` : ''}</div>`
                      : sftpRoute
                      ? html`<span class="route-mc">${icon(r.kind === 'webdav' ? 'disk' : 'server')} ${r.kind === 'webdav' ? 'Lecteur réseau' : 'SFTP'} ${tip(html`${r.kind === 'webdav' ? 'Le lecteur réseau en accès direct ne passe pas par le tunnel (pas de limite de 100 Mo) : ' : 'Le tunnel ne transporte pas le SFTP : '}le domaine pointe directement sur l'adresse IP publique de la box (enregistrement A « DNS uniquement », tenu à jour si elle change). Le port TCP ${r.port} doit aussi être ouvert dans la box, vers cette machine : onglet <b>Gestion de PORT</b>.`)}</span><div class="hint">DNS uniquement · port ${r.port}</div>`
                      : mc
                      ? html`<span class="route-mc">${icon('cube')} Minecraft ${tip(html`Le tunnel ne transporte pas Minecraft : le domaine pointe directement sur l'adresse IP publique de la box (enregistrement A « DNS uniquement », tenu à jour si elle change)${r.port !== 25565 ? html`, plus un enregistrement SRV pour le port ${r.port}` : ''}. Le port TCP ${r.port} doit aussi être ouvert dans la box, vers cette machine : onglet <b>Gestion de PORT</b>.`)}</span><div class="hint">DNS uniquement · port ${r.port}</div>`
                      : html`<code>${r.service}</code>`}</td>
                    <td>
                      <span class="badge ${cls}">${label}</span>${s && s.status !== 'ok' ? html`<div class="hint">${s.message}</div>` : ''}
                      ${s?.status === 'ok' && mc ? html`<div class="hint">${s.message}</div>` : ''}
                      ${s?.status === 'conflict' ? html`<button class="btn btn-sm replace-dns" data-replace="${r.hostname}" title="Remplacer l'enregistrement DNS existant par celui du panel">${icon('refresh')} Remplacer</button>` : ''}
                    </td>
                  </tr>`;
                })
              : html`<tr><td colspan="3" class="muted">Aucun domaine pour l'instant ${tip(html`Ajoutez-en un dans l'onglet <b>Paramètres</b> d'une application, ou le domaine du panel dans <b>Général</b>.`)}</td></tr>`}
          </tbody>
        </table>
      </div>
      <div class="card-body routes-publish">
        <details class="fold" data-key="publish">
          <summary>${icon('globe')} Mettre un site en ligne</summary>
          <div class="fold-body">${publishGuide()}</div>
        </details>
      </div>`;
  }

  function openLog() {
    source?.close();
    const out = $('#tunnel-log', el);
    source = new EventSource('/api/tunnel/logs/stream');
    const add = (lines) => {
      for (const line of lines) {
        const row = document.createElement('div');
        row.className = `l ${line.s}`;
        const ts = document.createElement('span');
        ts.className = 'ts';
        ts.textContent = formatLogTime(line.t);
        const m = document.createElement('span');
        m.className = 'm';
        renderAnsi(m, line.m);
        row.append(ts, m);
        out.appendChild(row);
      }
      while (out.childElementCount > 500) out.firstElementChild.remove();
      out.scrollTop = out.scrollHeight;
    };
    source.addEventListener('backlog', (e) => {
      out.textContent = '';
      const lines = JSON.parse(e.data);
      if (lines.length) add(lines);
      else out.innerHTML = String(html`<div class="console-empty">Le journal de cloudflared apparaîtra ici.</div>`);
    });
    source.onmessage = (e) => {
      out.querySelector('.console-empty')?.remove();
      add([JSON.parse(e.data)]);
    };
  }

  async function refresh(full = false) {
    clearTimeout(pollTimer);
    try {
      status = await api.get('/tunnel');
    } catch {
      // nouvel essai plus tard
    }
    if (!page.active) return;
    if (full) {
      mode = initialMode(status);
      rerender();
      return;
    }
    const badge = $('#conn-badge', el);
    if (badge) setHTML(badge, connection());
    pollTimer = setTimeout(() => refresh(), 5000);
  }

  el.addEventListener('click', async (e) => {
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn && modeBtn.dataset.mode !== mode) {
      mode = modeBtn.dataset.mode;
      el.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('selected', b.dataset.mode === mode));
      drawMode();
      return;
    }
    const install = e.target.closest('[data-install]');
    if (install) {
      await withBusy(install, async () => {
        const { version } = await api.post('/tunnel/install');
        toast(`cloudflared ${version} installé`);
        refresh(true);
      });
      return;
    }
    const check = e.target.closest('[data-check-update]');
    if (check) {
      await withBusy(check, async () => {
        status = await api.post('/tunnel/check-update');
        if (!page.active) return;
        setHTML($('#state-card', el), stateCard());
        if (status.latest?.error) toast(status.latest.error, 'err');
        else if (status.updateAvailable) toast(`La version ${status.latest.version} de cloudflared est disponible`, 'info');
        else toast(`cloudflared est à jour (version ${status.version})`);
      });
      return;
    }
    const sync = e.target.closest('[data-sync]');
    if (sync) {
      await withBusy(sync, async () => {
        const r = await api.post('/tunnel/sync');
        if (routingWarnings({ tunnel: r })) toast('Domaines synchronisés');
        refresh(true);
      });
      return;
    }
    const replace = e.target.closest('[data-replace]');
    if (replace) {
      const host = replace.dataset.replace;
      if (!(await confirmDialog('Remplacer l’enregistrement DNS ?', `L'enregistrement DNS actuel de ${host} sera supprimé et remplacé par celui du tunnel.`, { danger: true, confirmLabel: 'Remplacer' }))) return;
      await withBusy(replace, async () => {
        const r = await api.post('/tunnel/dns/replace', { hostname: host });
        routingWarnings({ tunnel: r });
        refresh(true);
      });
      return;
    }
    const restart = e.target.closest('[data-restart]');
    if (restart) {
      await withBusy(restart, async () => {
        status = await api.post('/tunnel/restart');
        toast('Tunnel redémarré');
      });
      return;
    }
    if (e.target.closest('[data-reset]')) {
      if (!(await confirmDialog('Supprimer la configuration ?', 'Le tunnel sera arrêté et ses jetons effacés du panel. Le tunnel et les enregistrements DNS restent sur votre compte Cloudflare (supprimez-les depuis Cloudflare si besoin).', { danger: true, confirmLabel: 'Supprimer' }))) return;
      await api.post('/tunnel/reset');
      toast('Configuration du tunnel supprimée');
      refresh(true);
    }
  });

  el.addEventListener('change', (e) => {
    if (e.target.id !== 'tunnel-enabled') return;
    const input = e.target;
    withBusy(input, async () => {
      try {
        status = await api.post('/tunnel/enabled', { enabled: input.checked });
        toast(input.checked ? 'Tunnel démarré' : 'Tunnel arrêté');
        refresh();
      } catch (err) {
        input.checked = !input.checked;
        throw err;
      }
    });
  });

  draw();
  refresh();
}

// ---- Général ---------------------------------------------------------------------------
// Accès au SFTP depuis Internet : enregistrement DNS (Cloudflare) et port ouvert sur la box
function sftpRemote(sftp) {
  const BADGE = { ok: ['st-running', 'OK'], conflict: ['st-crashed', 'Conflit'], error: ['st-crashed', 'Erreur'], 'no-zone': ['st-restarting', 'Domaine inconnu'] };
  const dns = sftp.dns || {};
  const pf = sftp.portForward;
  const portAuto = pf?.enabled && (pf.method === 'freebox' || pf.method === 'upnp');
  const [dCls, dLabel] = BADGE[dns.status] || ['', 'À synchroniser'];
  const [pCls, pLabel] = pf?.status === 'ok' ? ['st-running', 'Ouvert'] : pf?.status === 'closed' ? ['', 'Fermé'] : pf?.status ? ['st-crashed', 'Erreur'] : ['', 'À synchroniser'];
  return html`<ul class="sftp-remote">
    <li>
      ${icon('globe')} <b>DNS</b>
      ${dns.auto
        ? html`<span class="badge ${dCls}">${dLabel}</span>${dns.message ? html`<span class="hint">${dns.message}</span>` : ''}`
        : html`<span class="hint">Cloudflare → DNS → <b>Add record</b> : <code>A</code> <code>${sftp.domain}</code> → <code>${dns.publicIp || 'votre adresse IP publique'}</code>, proxy désactivé (nuage gris).</span>`}
    </li>
    <li>
      ${icon('router')} <b>Box</b>
      ${portAuto
        ? html`<span class="badge ${pCls}">${pLabel}</span>${pf.message ? html`<span class="hint">${pf.message}</span>` : ''}`
        : html`<span class="hint">Ouvrez le port TCP <b>${sftp.port}</b> vers cette machine dans votre box : <a href="/settings/ports">Gestion de PORT</a>.</span>`}
    </li>
  </ul>`;
}

// Lecteur réseau en accès direct (HTTPS, certificat Let's Encrypt) : <domaine> par la box depuis Internet,
// local.<domaine> directement vers la machine chez soi. Domaine, port, état
function directDavHTML(d) {
  const CERT = { ok: ['st-running', 'Let’s Encrypt'], pending: ['st-restarting', 'Demande en cours…'], error: ['st-crashed', 'Erreur'] };
  const [cCls, cLabel] = d.issuing ? CERT.pending : CERT[d.cert?.status] || ['', 'En attente'];
  return html`<form id="dav-direct-form" class="dav-direct">
    <div class="form-grid">
      <div class="field domain-field">
        <label>Accès direct (HTTPS) <span class="faint">(optionnel)</span> ${tip(html`Un domaine, par exemple <code>disque.mondomaine.fr</code> : le lecteur réseau passe alors sans Cloudflare, donc <b>sans la limite de 100 Mo par fichier</b>.<br />
          Chez vous : <code>https://local.disque.mondomaine.fr:port/dav/…</code>, un nom qui pointe directement sur la machine (son adresse sur le réseau local).<br />
          Depuis Internet : <code>https://disque.mondomaine.fr:port/dav/…</code>, comme le SFTP (domaine vers la box, port ouvert dans la box).<br />
          Le panel crée ces noms chez Cloudflare, puis obtient et renouvelle tout seul un certificat HTTPS gratuit (Let’s Encrypt, dont vous acceptez les conditions d’utilisation), validé par un enregistrement DNS : le tunnel doit être en mode « Géré depuis le panel ».`)}</label>
        ${domainPickerHTML(d.domain, { placeholder: 'disque', max: 1, kind: 'dns', forWhat: 'webdav' })}
      </div>
      <div class="field">
        <label for="dav-port">Port ${d.range ? tip(`Votre box (IPv4 partagée) n’ouvre que les ports ${d.range[0]} à ${d.range[1]} : le port du lecteur réseau en fait partie.`) : ''}</label>
        <input id="dav-port" type="number" name="port" value="${d.port}" min="${d.range ? d.range[0] : 1024}" max="${d.range ? d.range[1] : 65535}" />
      </div>
    </div>
    ${d.domain && !d.canIssue ? html`<div class="alert warn">${icon('alert')}<div>Le certificat HTTPS se demande par le DNS de Cloudflare : passez le tunnel en mode « Géré depuis le panel » (<a href="/settings/tunnel">Tunnel Cloudflare</a>).</div></div>` : ''}
    ${d.domain
      ? html`${sftpRemote(d)}
          <ul class="sftp-remote">
            <li>${icon('monitor')} <b>Chez vous</b> ${d.localDns?.status === 'ok'
              ? html`<span class="badge st-running">OK</span><span class="hint"><code>local.${d.domain}</code> → ${d.localDns.ip}</span>`
              : d.localDns?.status
                ? html`<span class="badge st-crashed">Erreur</span><span class="hint">${d.localDns.message}</span>`
                : html`<span class="badge">À synchroniser</span>`}</li>
            <li>${icon('lock')} <b>Certificat</b> <span class="badge ${cCls}">${cLabel}</span>${d.cert?.status === 'ok' && d.cert.validTo ? html`<span class="hint">valable jusqu’au ${formatDate(d.cert.validTo)}, renouvelé tout seul</span>` : ''}${d.cert?.status === 'error' && !d.issuing ? html`<span class="hint text-err">${d.cert.error}</span>` : ''}</li>
            <li>${icon('server')} <b>Serveur</b> ${d.running ? html`<span class="badge st-running">En marche · port ${d.port}</span>` : d.error ? html`<span class="badge st-crashed">Arrêté</span><span class="hint text-err">${d.error}</span>` : html`<span class="badge plain">En attente du certificat</span>`}</li>
          </ul>`
      : ''}
    <div class="row dav-direct-actions">
      <span class="spacer"></span>
      ${d.domain && d.canIssue && !d.issuing ? html`<button type="button" class="btn btn-ghost btn-sm" data-dav-cert>${icon('refresh')} Redemander le certificat</button>` : ''}
      <button class="btn btn-sm" type="submit">${icon('save')} Enregistrer</button>
    </div>
  </form>`;
}

// Emplacement des dossiers des applications, par type (Paramètres → Général)
const APP_GROUPS_DIRS = [
  { id: 'bots', label: 'Bots', icon: 'bot', types: ['bot'] },
  { id: 'sites', label: 'Sites', icon: 'globe', types: ['node', 'static'] },
  { id: 'servers', label: 'Serveurs et bases de données', icon: 'cube', types: ['minecraft', 'fivem', 'mongodb', 'mysql', 'mariadb'] },
  { id: 'nas', label: 'NAS', icon: 'disk', types: ['nas'] },
];

async function generalTab(el, page) {
  const [{ settings, panel, locations }, sftp, webdav, direct] = await Promise.all([api.get('/settings'), api.get('/sftp'), api.get('/webdav'), api.get('/webdav/direct').catch(() => null)]);
  if (!page.active) return;
  const locLabel = (l) => `${l.label}${l.free ? ` · ${formatBytes(l.free)} libres` : ''}`;
  setHTML(
    el,
    html`<div class="grid grid-2">
      <form class="card" id="domain-form">
        <div class="card-header"><h2>${icon('globe')} Domaine du panel</h2></div>
        <div class="card-body">
          <div class="field">
            <label>Nom de domaine <span class="faint">(optionnel)</span> ${tip('Pour administrer le panel en HTTPS depuis Internet, via le tunnel Cloudflare (mode « géré depuis le panel »).')}</label>
            <input type="text" name="panelDomain" class="mono" value="${settings.panelDomain}" placeholder="panel.mondomaine.fr" spellcheck="false" />
          </div>
        </div>
        <div class="card-foot"><button class="btn btn-primary" type="submit">${icon('save')} Enregistrer</button></div>
      </form>

      <form class="card" id="ports-form">
        <div class="card-header"><h2>${icon('server')} Ports des sites ${tip('Plage dans laquelle le panel choisit automatiquement le port des nouveaux sites.')}</h2></div>
        <div class="card-body">
          <div class="form-grid">
            <div class="field"><label>Premier port</label><input type="number" name="start" value="${settings.portRange.start}" min="1024" max="65535" /></div>
            <div class="field"><label>Dernier port</label><input type="number" name="end" value="${settings.portRange.end}" min="1024" max="65535" /></div>
          </div>
        </div>
        <div class="card-foot"><button class="btn" type="submit">${icon('save')} Enregistrer</button></div>
      </form>

      <form class="card" id="dirs-form">
        <div class="card-header"><h2>${icon('disk')} Emplacement des applications ${tip(html`Disque où sont créés les dossiers des nouvelles applications, pour chaque type. Les disques proposés sont ceux préparés pour AstraPanel dans <a href="/storage">Stockage</a> (formatés ou montés par le panel). En changeant, le panel propose aussi de déplacer les applications existantes : chacune est arrêtée pendant la copie, puis relancée.`)}</h2></div>
        <div class="card-body dirs-body">
          ${APP_GROUPS_DIRS.map(
            (g) => html`<div class="field">
              <label for="dir-${g.id}">${icon(g.icon)} ${g.label}</label>
              <select id="dir-${g.id}" name="${g.id}">
                ${locations.map((l) => html`<option value="${l.id === 'default' ? '' : l.path}" ${(settings.appDirs?.[g.id] || '') === (l.id === 'default' ? '' : l.path) ? 'selected' : ''}>${locLabel(l)}</option>`)}
              </select>
            </div>`,
          )}
          ${locations.length < 2 ? html`<div class="hint">${icon('info')} Un seul disque disponible : <a href="/storage">Stockage</a> pour en préparer un autre.</div>` : ''}
        </div>
      </form>

      <form class="card" id="sftp-form">
        <div class="card-header">
          <h2>${icon('server')} SFTP ${tip(html`Accès aux fichiers de chaque application avec FileZilla, WinSCP ou <code>sftp</code> : adresse dans l’onglet <b>Fichiers</b> de l’application (bouton « SFTP »). Identifiant : <code>pseudo.application</code>, mot de passe : celui du compte AstraPanel ; chacun ne voit que les applications auxquelles il a accès, et seulement leur dossier. Depuis Internet, ouvrez ce port dans Paramètres → Gestion de PORT (le tunnel Cloudflare ne transporte pas le SFTP).`)}</h2>
          <span class="spacer"></span>
          <label class="check inline">${toggle('enabled', sftp.enabled, { id: 'sftp-enabled', label: 'SFTP activé' })}</label>
        </div>
        <div class="card-body">
          <div class="form-grid">
            <div class="field">
              <label for="sftp-port">Port ${sftp.range ? tip(`Votre box (IPv4 partagée) n’ouvre que les ports ${sftp.range[0]} à ${sftp.range[1]} : le port SFTP en fait partie, comme celui des serveurs de jeux.`) : ''}</label>
              <input id="sftp-port" type="number" name="port" value="${sftp.port}" min="${sftp.range ? sftp.range[0] : 1024}" max="${sftp.range ? sftp.range[1] : 65535}" />
            </div>
            <div class="field"><label for="sftp-host">Adresse sur le réseau local ${tip('Adresse de la machine pour le SFTP depuis votre réseau (maison, bureau). Vide : son adresse IP sur le réseau local.')}</label><input type="text" id="sftp-host" name="host" class="mono" value="${sftp.host}" placeholder="${sftp.lanIp || '192.168.1.20'}" spellcheck="false" /></div>
            <div class="field domain-field">
              <label>Nom de domaine (Internet) <span class="faint">(optionnel)</span> ${tip('Pour se connecter de partout, pas seulement depuis votre réseau : par exemple sftp.mondomaine.fr. Comme pour un serveur de jeux, le domaine pointe sur l’adresse IP publique de votre box (« DNS uniquement », créé et tenu à jour par le panel si le tunnel Cloudflare est géré depuis le panel), et le port est ouvert dans la box (Paramètres → Gestion de PORT).')}</label>
              ${domainPickerHTML(sftp.domain, { placeholder: 'sftp', max: 1, kind: 'dns', forWhat: 'sftp' })}
            </div>
          </div>
          ${sftp.domain ? sftpRemote(sftp) : ''}
          <div class="sftp-state">
            ${!sftp.enabled
              ? html`<span class="badge plain">Désactivé</span>`
              : sftp.running
                ? html`<span class="badge st-running">En marche · port ${sftp.listenPort}</span>`
                : html`<span class="badge st-crashed">Arrêté</span><span class="text-err">${sftp.error || ''}</span>`}
            <span class="hint">Empreinte : <code>${sftp.fingerprint}</code></span>
          </div>
        </div>
        <div class="card-foot"><button class="btn" type="submit">${icon('save')} Enregistrer</button></div>
      </form>

      <div class="card" id="webdav-card">
        <div class="card-header">
          <h2>${icon('disk')} Lecteur réseau ${tip(html`Le dossier de chaque application comme un disque sur l’ordinateur, sans rien installer : Windows (Ce PC → Connecter un lecteur réseau), Mac (Finder → Se connecter au serveur), Linux. Adresse dans l’onglet <b>Fichiers</b> de l’application (bouton « Lecteur réseau »), identifiant et mot de passe du compte AstraPanel ; chacun ne voit que les applications auxquelles il a accès. Windows exige le HTTPS : le panel doit avoir un domaine, publié par le tunnel Cloudflare.`)}</h2>
          <span class="spacer"></span>
          <label class="check inline">${toggle('enabled', webdav.enabled, { id: 'webdav-enabled', label: 'Lecteur réseau activé' })}</label>
        </div>
        <div class="card-body">
          ${!webdav.enabled
            ? html`<span class="badge plain">Désactivé</span>`
            : webdav.url || webdav.direct
              ? html`<div class="sftp-state"><span class="badge st-running">Activé</span><code>${webdav.direct || webdav.url}&lt;application&gt;/</code></div>`
              : html`<div class="alert warn">${icon('alert')}<div>Windows exige le HTTPS : réglez le <b>Domaine du panel</b> (ci-dessus), publié par le <a href="/settings/tunnel">tunnel Cloudflare</a>, ou l’accès direct ci-dessous.</div></div>`}
          ${webdav.enabled && direct ? directDavHTML(direct) : ''}
        </div>
      </div>

      <div class="card">
        <div class="card-header"><h2>${icon('info')} À propos</h2></div>
        <table class="table kv-table">
          <tbody>
            <tr><td class="muted">Version</td><td>AstraPanel ${panel.version}</td></tr>
            <tr><td class="muted">Node.js</td><td>${panel.node}</td></tr>
            <tr><td class="muted">Port du panel</td><td>${panel.port}</td></tr>
            <tr><td class="muted">Données</td><td><code>${panel.dataDir}</code> <button class="btn btn-ghost btn-sm btn-icon" data-copy="${panel.dataDir}" title="Copier">${icon('copy')}</button></td></tr>
          </tbody>
        </table>
      </div>
    </div>`,
  );
  $('#domain-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    withBusy($('[type=submit]', e.target), async () => {
      const result = await api.patch('/settings', { panelDomain: e.target.panelDomain.value });
      if (routingWarnings(result)) toast('Domaine du panel enregistré');
    });
  });
  $('#ports-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    const values = Object.fromEntries(new FormData(e.target));
    withBusy($('[type=submit]', e.target), async () => {
      await api.patch('/settings', { portRange: { start: Number(values.start), end: Number(values.end) } });
      toast('Plage de ports enregistrée');
    });
  });
  el.querySelector('[data-copy]')?.addEventListener('click', (e) => copyText(e.currentTarget.dataset.copy));

  // SFTP : activé, port, adresse affichée (le serveur redémarre avec les nouveaux réglages)
  const saveSftp = (body, done) =>
    api
      .patch('/sftp', body)
      .then((s) => {
        if (routingWarnings(s)) toast(s.enabled ? (s.running ? done : `SFTP : ${s.error}`) : 'SFTP désactivé', s.enabled && !s.running ? 'err' : 'ok');
        generalTab(el, page);
      })
      .catch((err) => toast(err.message, 'err'));
  $('#sftp-enabled', el).addEventListener('change', (e) => saveSftp({ enabled: e.target.checked }, 'SFTP activé'));
  $('#webdav-enabled', el).addEventListener('change', (e) =>
    api
      .patch('/webdav', { enabled: e.target.checked })
      .then((s) => {
        toast(s.enabled ? 'Lecteur réseau activé' : 'Lecteur réseau désactivé');
        generalTab(el, page);
      })
      .catch((err) => toast(err.message, 'err')),
  );
  // lecteur réseau en accès direct : domaine, port ; certificat redemandé ; état suivi pendant la demande
  const davForm = $('#dav-direct-form', el);
  if (davForm) {
    mountDomainPicker($('.domain-picker', davForm));
    davForm.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!commitPendingDomains(davForm)) return;
      withBusy($('[type=submit]', davForm), async () => {
        const result = await api.patch('/webdav', { domain: davForm.domains.value, port: Number(davForm.port.value) });
        if (routingWarnings(result)) toast(result.directStatus?.domain ? 'Accès direct enregistré : demande du certificat…' : 'Accès direct retiré');
        generalTab(el, page);
      });
    });
    $('[data-dav-cert]', davForm)?.addEventListener('click', (e) =>
      withBusy(e.currentTarget, async () => {
        await api.post('/webdav/cert', {});
        toast('Demande du certificat lancée');
        generalTab(el, page);
      }),
    );
    if (direct?.issuing || direct?.cert?.status === 'pending') {
      const t = setTimeout(() => page.active && el.isConnected && generalTab(el, page), 5000);
      page.onCleanup(() => clearTimeout(t));
    }
  }
  mountDomainPicker($('#sftp-form .domain-picker', el));
  $('#sftp-form', el).addEventListener('submit', (e) => {
    e.preventDefault();
    if (!commitPendingDomains(e.target)) return;
    withBusy($('[type=submit]', e.target), () =>
      saveSftp({ port: Number(e.target.port.value), host: e.target.host.value, domain: e.target.domains.value }, 'Réglages SFTP enregistrés'),
    );
  });

  // Emplacement d'un type d'application : enregistré tout de suite, puis déplacement proposé pour les existantes
  $('#dirs-form', el).addEventListener('change', async (e) => {
    const select = e.target;
    const group = APP_GROUPS_DIRS.find((g) => g.id === select.name);
    if (!group) return;
    const base = select.value || null;
    try {
      await api.patch('/settings', { appDirs: { [group.id]: base } });
    } catch (err) {
      toast(err.message, 'err');
      return;
    }
    const target = locations.find((l) => (l.id === 'default' ? null : l.path) === base);
    toast(`${group.label} : nouvelles applications dans ${target?.label || 'le disque principal'}`);
    const elsewhere = state.apps.filter((a) => group.types.includes(a.type) && (a.base || null) !== base);
    if (!elsewhere.length) return;
    const ok = await confirmDialog(
      `Déplacer ${elsewhere.length > 1 ? `les ${elsewhere.length} applications` : 'l’application'} existante${elsewhere.length > 1 ? 's' : ''} ?`,
      html`${elsewhere.map((a) => html`<b>${a.name}</b>`).reduce((acc, x, i) => html`${acc}${i ? ', ' : ''}${x}`, '')} ${elsewhere.length > 1 ? 'seront copiées' : 'sera copiée'} vers <b>${target?.label || 'le disque principal'}</b>. Pendant la copie, ${elsewhere.length > 1 ? 'elles sont arrêtées puis relancées' : 'elle est arrêtée puis relancée'} ; suivez l’avancement dans la console.`,
      { confirmLabel: 'Déplacer' },
    );
    if (!ok) return;
    for (const a of elsewhere) {
      try {
        await api.post(`/apps/${a.id}/move`, { base });
      } catch (err) {
        toast(`${a.name} : ${err.message}`, 'err');
      }
    }
    toast('Déplacement lancé : suivez-le dans la console de chaque application');
  });
}

// ---- Gestion de PORT --------------------------------------------------------------------
const PORT_METHODS = { freebox: 'API Freebox', upnp: 'UPnP', manual: 'Manuel' };
const PORT_STATUS = {
  ok: ['st-running', 'Ouvert'],
  conflict: ['st-crashed', 'Conflit'],
  error: ['st-crashed', 'Erreur'],
  manual: ['st-restarting', 'À créer dans la box'],
  off: ['', 'Non géré'],
  closed: ['', 'Fermé'],
};
const PROTO_LABEL = { tcp: 'TCP', udp: 'UDP', both: 'TCP + UDP' };

async function portsTab(el, page) {
  let data = await api.get('/ports');
  if (!page.active) return;
  let fbx = null; // connexion du panel à la Freebox
  let poll = null;
  const openExtras = new Set(); // serveurs dont les ports attitrés sont dépliés
  page.onCleanup(() => clearTimeout(poll));
  const set = (next) => {
    data = next;
    draw();
  };

  function boxCard() {
    const d = data.detected;
    const op = d?.operator ? data.operators[d.operator] : null;
    const chip = (ok, label) => html`<span class="badge ${ok ? 'st-running' : 'plain'}">${icon(ok ? 'check' : 'x')} ${label}</span>`;
    return html`<section class="card">
      <div class="card-header">
        <h2>${icon('router')} Box internet ${tip(
          html`Le panel détecte votre box et votre opérateur, puis choisit comment ouvrir les ports :<br /><br />
            <b>API Freebox</b> : le panel crée les redirections dans la Freebox, après une autorisation à valider sur la box.<br />
            <b>UPnP</b> : la plupart des box (Livebox, Bbox, box SFR…) acceptent les demandes d’ouverture des machines du réseau, si l’option UPnP est activée dans la box.<br />
            <b>Manuel</b> : le panel indique les redirections à créer vous-même dans l’interface de la box.`,
        )}</h2>
        <span class="spacer"></span>
        <button class="btn btn-sm" data-detect>${icon('search')} Détecter</button>
      </div>
      <div class="card-body port-box-body">
        <div class="port-box">
          <span class="port-box-icon" aria-hidden="true">${icon('router')}</span>
          <div class="port-box-text">
            ${d
              ? html`<b>${op?.label || 'Opérateur inconnu'}</b>${d.box ? html` · ${d.box}` : ''}
                  <div class="hint">Détectée le ${formatDate(d.at)}${d.publicIp ? html` · IP publique <code>${d.publicIp}</code>` : ''}</div>
                  <div class="port-chips">${chip(d.freebox, 'API Freebox')} ${chip(d.upnp, 'UPnP')}</div>`
              : html`<b>Box pas encore détectée</b><div class="hint">Cliquez sur « Détecter » (quelques secondes)</div>`}
          </div>
        </div>
        <div class="port-settings">
          <label class="check port-auto">${toggle('enabled', data.enabled, { id: 'ports-enabled' })}<span>Ouvrir les ports automatiquement ${tip('Le panel ouvre lui-même, dans la box, les ports des serveurs de jeux et ceux ajoutés plus bas, vers cette machine. Il les tient à jour (toutes les 5 minutes) et retire ceux qui ne servent plus. Désactiver retire les redirections qu’il avait créées ; celles que vous avez faites vous-même ne sont jamais touchées.')}</span></label>
          <div class="field">
            <label for="port-method">Méthode</label>
            <select id="port-method" name="method">
              <option value="auto" ${data.method === 'auto' ? 'selected' : ''}>Automatique${d ? ` (${PORT_METHODS[d.method]})` : ''}</option>
              ${Object.entries(PORT_METHODS).map(([id, label]) => html`<option value="${id}" ${data.method === id ? 'selected' : ''}>${label}</option>`)}
            </select>
          </div>
        </div>
      </div>
    </section>`;
  }

  function freeboxBody() {
    if (!fbx) return html`<div class="card-body muted">${icon('refresh')} Vérification de la connexion…</div>`;
    if (fbx.pending) {
      return html`<div class="card-body">
        <div class="alert info">${icon('router')}<div><b>Validez la demande « AstraPanel » sur l’écran de la Freebox Server</b> (avec les boutons en façade). Cette page se met à jour toute seule.</div></div>
        <div class="row-actions"><button class="btn btn-ghost btn-sm" data-fbx-forget>Annuler</button></div>
      </div>`;
    }
    if (!fbx.connected) {
      return html`<div class="card-body">
        ${fbx.outcome === 'denied' ? html`<div class="alert err">${icon('alert')}<div>Demande refusée sur la Freebox.</div></div>` : ''}
        ${fbx.outcome === 'timeout' ? html`<div class="alert err">${icon('alert')}<div>La demande n’a pas été validée à temps sur la Freebox : recommencez.</div></div>` : ''}
        <ol class="guide">
          <li>Cliquez sur <b>Connecter le panel</b>.</li>
          <li>Sur l’écran de la Freebox Server, acceptez la demande <b>AstraPanel</b>.</li>
          <li>Dans Freebox OS (<a href="https://mafreebox.freebox.fr" target="_blank" rel="noopener">mafreebox.freebox.fr</a>) : <b>Paramètres de la Freebox → Gestion des accès → Applications → AstraPanel</b>, cochez <b>Modification des réglages de la Freebox</b>.</li>
        </ol>
        <div class="row-actions"><button class="btn btn-primary" data-fbx-connect>${icon('link')} Connecter le panel</button></div>
      </div>`;
    }
    return html`<div class="card-body">
      ${fbx.error ? html`<div class="alert err">${icon('alert')}<div>${fbx.error}</div></div>` : ''}
      ${fbx.rights === false ? html`<div class="alert warn">${icon('alert')}<div><b>Il manque un droit au panel.</b> ${fbx.rightsHelp}</div></div>` : ''}
      <div class="port-fbx">
        <span class="badge ${fbx.rights ? 'st-running' : fbx.rights === false ? 'st-restarting' : 'plain'}">${fbx.rights ? 'Connectée' : fbx.rights === false ? 'Droit manquant' : 'Connectée'}</span>
        <span class="muted">${fbx.model || 'Freebox'}</span>
        <span class="spacer"></span>
        <button class="btn btn-sm" data-fbx-check>${icon('refresh')} Vérifier</button>
        <button class="btn btn-ghost btn-sm" data-fbx-forget>${icon('logout')} Déconnecter</button>
      </div>
    </div>`;
  }

  function rowsHTML() {
    const routes = data.sync?.routes || [];
    if (!routes.length) {
      return html`<tr><td colspan="6" class="muted">Aucun port à ouvrir ${tip('Les serveurs de jeux apparaissent ici tout seuls. Pour un autre programme de cette machine, cliquez sur « Ajouter ».')}</td></tr>`;
    }
    // port fermé de force par un administrateur : l'utilisateur ne peut pas le rouvrir
    const forcedBadge = html`<span class="badge plain">${icon('lock')} Fermé de force</span> ${tip('Fermé par un administrateur : l’utilisateur ne peut pas le rouvrir depuis l’onglet Ports du serveur. Rouvrez-le avec l’interrupteur.')}`;
    // ports attitrés d'un serveur : repliés sous sa ligne, fermés tant qu'ils ne sont pas cochés
    const extrasOf = (appId) => routes.filter((x) => x.kind === 'extra' && x.appId === appId);
    const extraRow = (r) => {
      const [cls, label] = PORT_STATUS[r.status] || ['', r.status];
      const port = r.key.split(':').pop();
      return html`<tr class="port-extra-row">
        <td><span class="port-name">${icon('link')}<span>${r.label.split(' · ').slice(1).join(' · ') || `Port ${port}`}</span></span></td>
        <td class="hide-sm">${PROTO_LABEL[r.proto] || r.proto}</td>
        <td><b>${r.port}</b></td>
        <td class="hide-sm">${data.sync.lanIp ? html`<code>${data.sync.lanIp}:${r.lanPort}</code>` : r.lanPort}</td>
        <td>${r.blocked ? forcedBadge : html`<span class="badge ${cls}">${label}</span>`}${r.message && r.open && r.message !== data.sync.error ? html`<div class="hint">${r.message}</div>` : ''}</td>
        <td class="port-actions"><span title="${r.open ? 'Fermer de force (l’utilisateur ne pourra plus le rouvrir)' : 'Ouvrir sur Internet'}">${toggle(`extra-${r.appId}-${port}`, r.open, { sm: true, label: `Ouvrir le port ${r.port} sur Internet` })}</span></td>
      </tr>`;
    };
    return routes.filter((r) => r.kind !== 'extra').map((r) => {
      const [cls, label] = PORT_STATUS[r.status] || ['', r.status];
      const game = r.kind === 'game';
      const sftpRow = r.kind === 'sftp' || r.kind === 'webdav';
      const gameApp = game ? state.apps.find((a) => a.id === r.appId) : null;
      const extras = game ? extrasOf(r.appId) : [];
      const opened = extras.filter((x) => x.open).length;
      const extrasHTML = extras.length
        ? html`<tr class="port-extra-toggle"><td colspan="6"><button type="button" class="btn btn-ghost btn-sm" data-extras="${r.appId}" aria-expanded="${openExtras.has(r.appId)}">${icon(openExtras.has(r.appId) ? 'chevronDown' : 'chevronRight')} ${extras.length} ports attitrés · ${opened ? `${opened} ouvert${opened > 1 ? 's' : ''}` : 'tous fermés'}</button> ${tip('Ports réservés à ce serveur (plugins, voix, RCON, txAdmin…), décrits dans son onglet Ports. Cochez ceux à ouvrir dans la box.')}</td></tr>
            ${openExtras.has(r.appId) ? extras.map(extraRow) : ''}`
        : '';
      return html`<tr>
        <td>
          <span class="port-name">${icon(game ? (gameApp?.type === 'fivem' ? 'car' : 'cube') : sftpRow ? 'server' : 'link')}<b>${r.label}</b></span>
          <div class="hint">${game ? (gameApp?.type === 'fivem' ? 'Serveur FiveM' : 'Serveur Minecraft') : r.kind === 'webdav' ? 'Lecteur réseau en accès direct (HTTPS)' : sftpRow ? 'Accès aux fichiers (domaine réglé)' : 'Ajouté à la main'}</div>
        </td>
        <td class="hide-sm">${PROTO_LABEL[r.proto] || r.proto}</td>
        <td><b>${r.port}</b></td>
        <td class="hide-sm">${data.sync.lanIp ? html`<code>${data.sync.lanIp}:${r.lanPort}</code>` : r.lanPort}</td>
        <td>
          ${r.blocked ? forcedBadge : html`<span class="badge ${cls}">${label}</span>`}
          ${r.message && r.message !== data.sync.error ? html`<div class="hint">${r.message}</div>` : ''}
          ${r.status === 'conflict' ? html`<button class="btn btn-sm port-replace" data-replace="${r.key}" title="Remplacer la redirection existante par celle du panel">${icon('refresh')} Remplacer</button>` : ''}
          ${r.outOfRange && game ? html`<button class="btn btn-sm port-replace" data-move="${r.appId}" title="Donner au serveur un port libre de la plage ouverte par la box">${icon('refresh')} Port disponible</button>` : ''}
        </td>
        <td class="port-actions">
          ${game
            ? html`<span title="${r.open ? 'Fermer de force (l’utilisateur ne pourra plus le rouvrir)' : 'Ouvrir sur Internet'}">${toggle(`extra-${r.appId}-${r.port}`, r.open, { sm: true, label: `Ouvrir ${r.label} sur Internet` })}</span>`
            : sftpRow
            ? html`<span title="${r.open ? 'Fermer sur Internet' : 'Ouvrir sur Internet'}">${toggle(`open-${r.kind}`, r.open, { sm: true, label: `Ouvrir ${r.label} sur Internet` })}</span>`
            : html`<button class="btn btn-ghost btn-sm btn-icon" data-del-rule="${r.ruleId}" title="Retirer cette redirection" aria-label="Retirer ${r.label}">${icon('trash')}</button>`}
        </td>
      </tr>${extrasHTML}`;
    });
  }

  function portsCard() {
    const s = data.sync;
    const op = data.detected?.operator ? data.operators[data.detected.operator] : data.operators.other;
    return html`<section class="card">
      <div class="card-header">
        <h2>${icon('link')} Ports ouverts ${tip('Redirections de la box vers cette machine. Les sites n’en ont pas besoin : ils passent par le tunnel Cloudflare.')}</h2>
        <span class="spacer"></span>
        ${s && data.enabled && data.automatic ? html`<span class="hint hide-sm">Synchronisé à ${formatTime(s.at)}</span><button class="btn btn-sm" data-sync>${icon('refresh')} Synchroniser</button>` : ''}
        <button class="btn btn-sm btn-primary" data-add-rule>${icon('plus')} Ajouter</button>
      </div>
      ${s?.error ? html`<div class="alert err port-alert">${icon('alert')}<div>${s.error}</div></div>` : ''}
      ${data.enabled && !data.automatic && s?.routes.some((r) => r.status === 'manual')
        ? html`<div class="alert info port-alert">${icon('info')}<div>
            Créez ces redirections dans l’interface de votre box${op.admin ? html` (<a href="${op.admin}" target="_blank" rel="noopener">${op.admin.replace(/^https?:\/\//, '')}</a>)` : ''}, menu <b>${op.where}</b> : protocole, port public, puis l’adresse de cette machine et son port (colonne « Vers »).
          </div></div>`
        : ''}
      <div class="ports-machine">
        <span>${icon('server')} Cette machine : <code>${s?.lanIp || '—'}</code> ${tip('Donnez-lui une adresse fixe dans la box (bail DHCP statique) : si elle change, le panel corrige ses redirections, mais une adresse fixe évite toute coupure.')}</span>
        ${s?.publicIp ? html`<span>${icon('globe')} IP publique : <code>${s.publicIp}</code></span>` : ''}
        ${data.range ? html`<span class="text-warn">${icon('alert')} IPv4 partagée : ports ${data.range[0]} à ${data.range[1]} ${tip('Votre box ne peut ouvrir que ces ports : les serveurs de jeux et les redirections ajoutées ici les utilisent. Pour tous les ports, demandez une IPv4 « full-stack » (gratuite) dans votre espace abonné Free.')}</span>` : ''}
      </div>
      <div class="fm-scroll">
        <table class="table compact ports-table">
          <thead><tr><th>Nom</th><th class="hide-sm">Protocole</th><th>Port</th><th class="hide-sm">Vers</th><th>État</th><th></th></tr></thead>
          <tbody>${rowsHTML()}</tbody>
        </table>
      </div>
    </section>`;
  }

  function draw() {
    if (!page.active) return;
    setHTML(
      el,
      html`<div class="ports-page">
        ${boxCard()}
        ${data.effective === 'freebox'
          ? html`<section class="card" id="fbx-card">
              <div class="card-header"><h2>${icon('key')} Connexion à la Freebox ${tip('Une seule fois : la Freebox demande de valider l’accès du panel sur son écran. Le jeton reçu reste sur cette machine.')}</h2></div>
              <div id="fbx-body">${freeboxBody()}</div>
            </section>`
          : ''}
        ${portsCard()}
      </div>`,
    );
  }

  const drawFbx = () => {
    const body = $('#fbx-body', el);
    if (body) setHTML(body, freeboxBody());
  };
  async function loadFbx() {
    clearTimeout(poll);
    if (data.effective !== 'freebox' || !page.active) return;
    try {
      fbx = await api.get('/ports/freebox');
    } catch (err) {
      fbx = { connected: false, error: err.message };
    }
    if (!page.active) return;
    drawFbx();
    // validation sur l'écran de la box : on surveille ; une fois acceptée, les ports sont ouverts tout de suite
    if (fbx.pending) poll = setTimeout(loadFbx, 2000);
    else if (fbx.connected && data.enabled && !data.sync?.ok) set(await api.post('/ports/sync', {}));
  }

  const patch = (body, done) =>
    api
      .patch('/ports', body)
      .then((next) => {
        set(next);
        loadFbx();
        if (done) toast(done);
      })
      .catch((err) => {
        toast(err.message, 'err');
        draw();
      });

  el.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'enabled') patch({ enabled: t.checked }, t.checked ? 'Ouverture automatique des ports activée' : 'Ouverture automatique des ports désactivée');
    else if (t.name === 'method') patch({ method: t.value }, 'Méthode enregistrée');
    else if (t.name?.startsWith('extra-')) {
      // port attitré d'un serveur : ouvert ou fermé dans la box
      const [, appId, port] = /^extra-(.+)-(\d+)$/.exec(t.name) || [];
      withBusy(t, async () => {
        set(await api.patch('/ports/extra', { appId, port: Number(port), open: t.checked }));
        toast(t.checked ? `Port ${port} ouvert` : `Port ${port} fermé`);
      });
    } else if (t.name?.startsWith('open-')) {
      const id = t.name.slice(5);
      const skip = new Set(data.skip);
      if (t.checked) skip.delete(id);
      else skip.add(id);
      patch({ skip: [...skip] });
    }
  });

  el.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.matches('[data-extras]')) {
      const id = b.dataset.extras;
      if (openExtras.has(id)) openExtras.delete(id);
      else openExtras.add(id);
      draw();
      return;
    }
    if (b.matches('[data-detect]')) {
      await withBusy(b, async () => {
        b.textContent = 'Détection…';
        const next = await api.post('/ports/detect', {});
        set(next);
        toast(next.detected.label ? `Box détectée : ${next.detected.label}${next.detected.box ? ` · ${next.detected.box}` : ''}` : 'Aucune box reconnue : méthode « Manuel »');
        loadFbx();
      });
      draw();
    } else if (b.matches('[data-sync]')) {
      await withBusy(b, async () => set(await api.post('/ports/sync', {})));
    } else if (b.matches('[data-replace]')) {
      const route = data.sync.routes.find((r) => r.key === b.dataset.replace);
      const ok = await confirmDialog('Remplacer la redirection existante ?', html`${route?.message}.<br />Le panel la supprime de la box et la remplace par celle de <b>${route?.label}</b>.`, {
        confirmLabel: 'Remplacer',
        danger: true,
      });
      if (ok) await withBusy(b, async () => set(await api.post('/ports/sync', { replace: [b.dataset.replace] })));
    } else if (b.matches('[data-del-rule]')) {
      const rule = data.rules.find((r) => r.id === b.dataset.delRule);
      const ok = await confirmDialog(`Retirer « ${rule?.name} » ?`, 'La redirection est aussi retirée de la box.', { confirmLabel: 'Retirer', danger: true });
      if (ok) await withBusy(b, async () => set(await api.del(`/ports/rules/${b.dataset.delRule}`)));
    } else if (b.matches('[data-move]')) {
      const app = state.apps.find((a) => a.id === b.dataset.move);
      const ok = await confirmDialog(
        `Changer le port de « ${app?.name || 'ce serveur'} » ?`,
        html`Le panel lui donne un port libre de la plage ouverte par votre box (${data.range[0]} à ${data.range[1]}), puis l’ouvre.${app?.runtime.status === 'running' ? ' Le serveur redémarre.' : ''}${app?.domains?.length ? ' Le domaine suit tout seul s’il est géré par le panel.' : ''}`,
        { confirmLabel: 'Changer le port' },
      );
      if (ok) {
        await withBusy(b, async () => {
          const { app: moved } = await api.patch(`/apps/${b.dataset.move}`, { port: null });
          if (app?.runtime.status === 'running') await api.post(`/apps/${b.dataset.move}/restart`);
          set(await api.post('/ports/sync', {}));
          toast(`${moved.name} : port ${moved.port}`);
        });
      }
    } else if (b.matches('[data-add-rule]')) {
      addRule();
    } else if (b.matches('[data-fbx-connect]')) {
      await withBusy(b, async () => {
        fbx = await api.post('/ports/freebox/authorize', {});
        drawFbx();
        poll = setTimeout(loadFbx, 2000);
      });
    } else if (b.matches('[data-fbx-check]')) {
      // nouvelle session : un droit accordé entre-temps dans Freebox OS est pris en compte
      await withBusy(b, async () => {
        fbx = await api.post('/ports/freebox/check', {});
        drawFbx();
        set(await api.get('/ports'));
        if (data.enabled && fbx.rights) set(await api.post('/ports/sync', {}));
      });
    } else if (b.matches('[data-fbx-forget]')) {
      const ok =
        fbx?.pending ||
        (await confirmDialog('Déconnecter la Freebox ?', 'Le panel retire les redirections qu’il avait créées dans la Freebox, puis oublie son autorisation.', { confirmLabel: 'Déconnecter', danger: true }));
      if (ok) {
        await withBusy(b, async () => {
          clearTimeout(poll);
          set(await api.del('/ports/freebox'));
          fbx = null;
          loadFbx();
        });
      }
    }
  });

  function addRule() {
    modal({
      title: 'Ouvrir un port',
      confirmLabel: 'Ajouter',
      body: html`<div class="field"><label for="rule-name">Nom</label><input type="text" id="rule-name" name="name" maxlength="40" placeholder="Serveur vocal" required /></div>
        <div class="form-grid">
          <div class="field">
            <label for="rule-proto">Protocole</label>
            <select id="rule-proto" name="proto"><option value="tcp">TCP</option><option value="udp">UDP</option><option value="both">TCP + UDP</option></select>
          </div>
          <div class="field"><label for="rule-port">Port public ${tip('Le port que l’on joint depuis Internet (adresse IP publique ou domaine).')}</label><input id="rule-port" name="port" type="number" min="${data.range ? data.range[0] : 1}" max="${data.range ? data.range[1] : 65535}" placeholder="${data.range ? `${data.range[0]} à ${data.range[1]}` : ''}" required /></div>
        </div>
        <div class="field"><label for="rule-lan">Port de la machine ${tip('Le port sur lequel le programme écoute sur cette machine. Vide : le même que le port public.')}</label><input id="rule-lan" name="lanPort" type="number" min="1" max="65535" placeholder="Même port" /></div>`,
      onConfirm: async (v) => {
        const next = await api.post('/ports/rules', { name: v.name, proto: v.proto, port: Number(v.port), lanPort: v.lanPort ? Number(v.lanPort) : null });
        set(next);
        const route = next.sync?.routes.find((r) => r.kind === 'custom' && r.label === v.name.trim());
        if (route && (route.status === 'error' || route.status === 'conflict')) toast(`${v.name} : ${route.message}`, 'err');
        else toast(`Port ${v.port} ajouté`);
      },
    });
  }

  draw();
  loadFbx();
}

// ---- Hardware ---------------------------------------------------------------------------
// Tous les disques branchés (onglet Hardware), y compris ceux que Linux ne voit pas ; le détail est dans Stockage
const HW_KIND = { usb: 'Disque USB', sd: 'Carte SD', nvme: 'SSD NVMe', ssd: 'SSD', hdd: 'Disque dur', virtual: 'Disque virtuel' };
function hwDisks(info) {
  const hidden = info.hiddenDisks || [];
  const rst = hidden.filter((h) => h.reason === 'rst').reduce((n, h) => n + h.count, 0);
  const lines = [
    ...(info.disks || []).map(
      (d) => html`<div class="hw-disk">${d.model || HW_KIND[d.kind] || d.name} <span class="muted">· ${d.model ? `${HW_KIND[d.kind] || 'Disque'} · ` : ''}${d.noCapacity ? 'capacité nulle' : formatBytes(d.size)}${d.system ? ' · système' : ''}</span></div>`,
    ),
    ...hidden.filter((h) => h.reason === 'no-namespace').map((h) => html`<div class="hw-disk">${h.model || 'SSD NVMe'} <span class="text-warn">· sans espace de stockage</span></div>`),
    ...(rst ? [html`<div class="hw-disk text-warn">${rst > 1 ? `${rst} SSD NVMe cachés` : 'Un SSD NVMe caché'} par le mode RAID du BIOS</div>`] : []),
    ...(!rst && hidden.some((h) => h.reason === 'rst-maybe') ? [html`<div class="hw-disk text-warn">Mode RAID du BIOS : un SSD NVMe peut être caché</div>`] : []),
    ...hidden.filter((h) => h.reason === 'no-driver').map((h) => html`<div class="hw-disk text-warn">Contrôleur de stockage sans pilote (${h.pci})</div>`),
  ];
  return html`${lines.length ? lines : html`<span class="muted">Aucun</span>`}<a class="hw-disk-link" href="/storage">${icon('disk')} Stockage</a>`;
}

async function hardwareTab(el, page) {
  let info = await api.get('/hardware');
  if (!page.active) return;
  let powering = false; // redémarrage ou extinction demandé
  const refresh = setInterval(async () => {
    if (powering) return;
    const next = await api.get('/hardware').catch(() => null);
    if (next && page.active && !powering) {
      info = next;
      draw();
    }
  }, 15_000);
  page.onCleanup(() => clearInterval(refresh));

  const power = () => {
    const t = info.throttling;
    if (t.underVoltage) return html`<span class="badge st-crashed">Sous-tension en ce moment</span>`;
    if (t.throttled) return html`<span class="badge st-restarting">Processeur ralenti</span>`;
    if (t.underVoltageOccurred) return html`<span class="badge st-restarting">Sous-tension depuis le démarrage</span>`;
    return html`<span class="badge st-running">Correcte</span>`;
  };

  function draw() {
    const r = info.reboot;
    const can = r.available && !r.pending && !powering;
    setHTML(
      el,
      html`<div class="card">
        <div class="card-header hw-head">
          <h2>${icon('cpu')} Machine ${tip(html`<b>Redémarrer</b> : le panel et le tunnel Cloudflare repartent tout seuls, ainsi que les applications dont l'option
            <b>Démarrer avec la machine</b> est activée (une à deux minutes hors ligne).<br /><b>Éteindre</b> : tout s'arrête jusqu'à ce que la machine soit
            rallumée à la main (bouton d'alimentation, ou en la débranchant puis la rebranchant).`)}</h2>
          <span class="spacer"></span>
          <div class="hw-power">
            <button class="btn btn-sm btn-danger" data-power="poweroff" ${can ? '' : 'disabled'}>${icon('power')} Éteindre</button>
            <button class="btn btn-sm" data-power="reboot" ${can ? '' : 'disabled'}>${icon('restart')} Redémarrer</button>
          </div>
        </div>
        ${r.available
          ? ''
          : html`<div class="card-body"><div class="alert warn">${icon('alert')}<div>Le service de redémarrage et d'extinction n'est pas encore installé sur la machine : il le sera à la prochaine mise à jour du panel (ou en relançant <code>sudo ./install.sh</code>).</div></div></div>`}
        ${r.pending ? html`<div class="card-body"><div class="alert info">${icon('info')}<div>Un redémarrage ou une extinction est en cours.</div></div></div>` : ''}
        <table class="table kv-table">
          <tbody>
            <tr><td class="muted">Nom</td><td><b>${info.hostname}</b></td></tr>
            <tr><td class="muted">Modèle</td><td><b>${info.model}</b></td></tr>
            <tr><td class="muted">Processeur</td><td>${[info.cpuModel, `${info.cpus} cœurs`, info.cpuMaxMHz ? `${(info.cpuMaxMHz / 1000).toLocaleString('fr-FR')} GHz max.` : ''].filter(Boolean).join(' · ')}</td></tr>
            <tr><td class="muted">Mémoire vive</td><td>${formatBytes(info.memory?.total)} <span class="muted">· ${formatBytes(info.memory?.available)} disponibles</span></td></tr>
            <tr><td class="muted">Stockage du panel</td><td>${info.disk ? html`${formatBytes(info.disk.total)} <span class="muted">· ${formatBytes(info.disk.free)} libres</span>` : '—'}</td></tr>
            <tr><td class="muted">Disques</td><td>${hwDisks(info)}</td></tr>
            <tr><td class="muted">Température</td><td>${info.temperature != null ? `${info.temperature.toFixed(1).replace('.', ',')} °C` : html`<span class="muted">Capteur indisponible</span>`}${info.fan != null ? html` <span class="muted">· ventilateur ${info.fan.toLocaleString('fr-FR')} tr/min</span>` : ''}</td></tr>
            ${info.throttling ? html`<tr><td class="muted">Alimentation</td><td>${power()}</td></tr>` : ''}
            <tr><td class="muted">Système</td><td>${info.os} <span class="muted">· noyau ${info.kernel} · ${info.arch}</span></td></tr>
            <tr><td class="muted">Adresse IP</td><td>${info.addresses?.length ? info.addresses.map((a) => a.address).join(', ') : '—'}</td></tr>
            <tr><td class="muted">Allumée depuis</td><td>${formatDuration(info.uptime * 1000)} <span class="muted">· démarrée le ${formatDate(info.bootedAt)}</span></td></tr>
          </tbody>
        </table>
      </div>`,
    );
    el.querySelectorAll('[data-power]').forEach((b) => b.addEventListener('click', confirmPower));
  }

  async function confirmPower(e) {
    const action = e.currentTarget.dataset.power;
    const host = `${info.model} (${info.hostname})`;
    const ok = await confirmDialog(
      action === 'poweroff' ? 'Éteindre la machine ?' : 'Redémarrer la machine ?',
      action === 'poweroff'
        ? `${host} va s'éteindre maintenant. Le panel, vos sites et vos bots resteront hors ligne jusqu'à ce que la machine soit rallumée à la main.`
        : `${host} va redémarrer maintenant. Le panel, vos sites et vos bots seront indisponibles pendant une à deux minutes.`,
      { danger: true, confirmLabel: action === 'poweroff' ? 'Valider l’extinction' : 'Valider le redémarrage' },
    );
    if (!ok) return;
    await withBusy(e.target.closest('button'), async () => {
      const { bootId } = await api.post(action === 'poweroff' ? '/hardware/poweroff' : '/hardware/reboot', { confirm: true });
      powering = true;
      // même écran flouté que pour une mise à jour (il suit le redémarrage, ou annonce la machine éteinte)
      openRebootOverlay({ bootId: bootId || info.bootId, host, action });
    });
  }

  draw();
}

// ---- Shell : terminal de la machine, avec le compte du panel ------------------------------------
async function shellTab(el, page) {
  const status = await api.get('/terminal');
  if (!page.active) return;
  let ws = null;
  let state = 'off'; // off | connecting | on

  setHTML(
    el,
    html`<div class="card term-card">
      <div class="card-header">
        <h2>${icon('terminal')} Shell ${tip(html`Un terminal sur la machine, ouvert avec le compte du panel (<code>${status.panelUser}</code>), comme une connexion SSH.
          ${status.sudo ? html`<br /><code>sudo</code> fonctionne sans mot de passe : <code>sudo su</code> pour passer en root.` : ''}<br />Copier : sélectionnez le texte.
          Coller : <kbd>Ctrl</kbd>+<kbd>V</kbd>. Lignes précédentes : <kbd>Maj</kbd>+<kbd>Page haut</kbd>.`)}</h2>
        <span class="spacer"></span>
        <span class="badge" data-term-state></span>
        <button class="btn btn-sm" data-term-connect hidden>${icon('refresh')} Reconnecter</button>
      </div>
      ${status.sudo
        ? ''
        : html`<div class="card-body term-alert"><div class="alert warn">${icon('alert')}<div><code>sudo</code> n'est pas disponible : le service du Shell n'est pas encore installé sur la machine. Il le sera à la prochaine mise à jour du panel (ou en relançant <code>sudo ./install.sh</code>).</div></div></div>`}
      <div class="term-host"></div>
    </div>`,
  );
  const card = $('.term-card', el);
  const connectBtn = $('[data-term-connect]', card);
  const stateBadge = $('[data-term-state]', card);

  const send = (msg) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const term = new Terminal($('.term-host', card), {
    onInput: (d) => send({ t: 'i', d }),
    onResize: (c, r) => send({ t: 'r', c, r }),
  });

  function setState(next) {
    state = next;
    const labels = { off: ['Déconnecté', ''], connecting: ['Connexion…', 'st-restarting'], on: ['Connecté', 'st-running'] };
    stateBadge.className = `badge ${labels[state][1]}`;
    stateBadge.textContent = labels[state][0];
    connectBtn.hidden = state !== 'off';
  }

  function connect() {
    term.clear();
    term.fit();
    setState('connecting');
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/terminal/ws`);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    sock.addEventListener('open', () => {
      sock.send(JSON.stringify({ t: 'start', cols: term.cols, rows: term.rows }));
      setState('on');
      term.focus();
    });
    sock.addEventListener('message', (ev) => {
      if (typeof ev.data !== 'string') return term.write(new Uint8Array(ev.data));
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return undefined;
      }
      if (msg.t === 'exit') term.write(`\r\n\x1b[2m[Session terminée${msg.code ? ` : code ${msg.code}` : ''}]\x1b[0m\r\n`);
      else if (msg.t === 'error') term.write(`\r\n\x1b[31m${msg.message}\x1b[0m\r\n`);
      return undefined;
    });
    sock.addEventListener('close', (ev) => {
      if (ws !== sock) return;
      ws = null;
      if (state === 'connecting' && ev.code === 1006) term.write('\x1b[31mConnexion au Shell impossible\x1b[0m\r\n');
      setState('off');
    });
  }

  // La page ne défile pas : le terminal prend exactement la hauteur qui reste dans la fenêtre (seul lui défile). Sur un
  // écran trop petit, il garde une hauteur minimale et la page défile.
  const host = $('.term-host', card);
  const scroller = el.closest('.window-body');
  const MIN_HEIGHT = 160;
  const fitHeight = () => {
    if (!scroller || !host.isConnected) return;
    scroller.scrollTop = 0;
    const padBottom = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
    const bottom = scroller.getBoundingClientRect().top + scroller.clientTop + scroller.clientHeight - padBottom;
    const hostBox = host.getBoundingClientRect();
    const below = card.getBoundingClientRect().bottom - hostBox.bottom; // bordure de la carte
    const h = Math.floor(bottom - hostBox.top - below);
    host.style.height = `${Math.max(MIN_HEIGHT, h)}px`;
    scroller.classList.toggle('no-scroll', h >= MIN_HEIGHT);
  };
  const sizer = scroller ? new ResizeObserver(fitHeight) : null;
  sizer?.observe(scroller);
  fitHeight();

  connectBtn.addEventListener('click', connect);
  page.onCleanup(() => {
    const sock = ws;
    ws = null;
    sock?.close(1000, 'fin');
    term.dispose();
    sizer?.disconnect();
    scroller?.classList.remove('no-scroll');
  });
  setState('off');
  // ouvert tout de suite, à la taille de la zone du terminal
  requestAnimationFrame(() => {
    if (page.active) connect();
  });
}

// ---- Journal d'activité ---------------------------------------------------------------
const CATEGORIES = { application: 'Applications', fichiers: 'Fichiers', compte: 'Comptes et connexions', tunnel: 'Tunnel Cloudflare', ports: 'Gestion de PORT', panel: 'Panel', machine: 'Machine' };
const CATEGORY_ICONS = { application: 'box', fichiers: 'folder', compte: 'user', tunnel: 'cloud', ports: 'router', panel: 'sliders', machine: 'cpu' };

async function journalTab(el, page, userFilter = '') {
  const filters = { user: userFilter, app: '', category: '', q: '' };
  let data = null;
  let entries = [];
  let searchTimer = null;
  page.onCleanup(() => clearTimeout(searchTimer));

  async function load({ append = false } = {}) {
    const params = { ...filters, limit: 100 };
    if (append && entries.length) params.before = entries[entries.length - 1].at;
    const next = await api.get(`/audit?${qs(params)}`);
    if (!page.active) return;
    data = next;
    entries = append ? [...entries, ...next.entries] : next.entries;
    drawList();
  }

  const who = (e) =>
    e.user
      ? html`<div class="user-cell">${avatar({ ...e.user, avatar: data.users.find((u) => u.id === e.user.id)?.avatar }, 'sm')}<span class="truncate">${e.user.username}</span></div>`
      : html`<span class="muted">Anonyme</span>`;

  function drawList() {
    const box = $('#journal-list', el);
    // « Afficher plus » : la liste garde sa position de défilement
    const scrolled = box.querySelector('tbody')?.scrollTop || 0;
    const userOptions = data.users.map((u) => html`<option value="${u.id}" ${u.id === filters.user ? 'selected' : ''}>${u.username}</option>`);
    const appOptions = data.apps.map((a) => html`<option value="${a.id}" ${a.id === filters.app ? 'selected' : ''}>${a.name}</option>`);
    setHTML($('#f-user', el), html`<option value="">Tous les comptes</option><option value="-" ${filters.user === '-' ? 'selected' : ''}>Anonyme (échecs de connexion)</option>${userOptions}`);
    setHTML($('#f-app', el), html`<option value="">Toutes les applications</option>${appOptions}`);
    setHTML(
      box,
      entries.length
        ? html`<table class="table journal-table">
            <thead><tr><th>Date</th><th>Compte</th><th>Action</th><th class="hide-sm">Adresse IP</th></tr></thead>
            <tbody>
              ${entries.map(
                (e) => html`<tr>
                  <td class="nowrap muted">${formatDate(e.at)}</td>
                  <td>${who(e)}</td>
                  <td>
                    <div class="journal-action">${icon(CATEGORY_ICONS[e.category] || 'info')}<b>${e.label}</b>${e.app ? html`<a class="journal-app" href="/apps/${e.app.id}">${e.app.name}</a>` : ''}</div>
                    ${e.detail ? html`<div class="hint journal-detail">${e.detail}</div>` : ''}
                  </td>
                  <td class="hide-sm mono muted">${e.ip || '—'}</td>
                </tr>`,
              )}
            </tbody>
          </table>
          ${data.more ? html`<div class="card-foot"><button class="btn btn-sm" data-more>${icon('chevronDown')} Afficher plus</button></div>` : ''}`
        : html`<div class="empty-small muted">${filters.user || filters.app || filters.category || filters.q ? 'Aucune action ne correspond à ces filtres.' : 'Aucune action enregistrée pour l’instant.'}</div>`,
    );
    $('[data-more]', box)?.addEventListener('click', (e) => withBusy(e.target.closest('button'), () => load({ append: true })));
    const tbody = box.querySelector('tbody');
    if (tbody) {
      tbody.scrollTop = scrolled;
      // l'en-tête reste aligné sur les colonnes, barre de défilement des lignes comprise
      box.style.setProperty('--journal-sb', `${tbody.offsetWidth - tbody.clientWidth}px`);
    }
  }

  setHTML(
    el,
    html`<div class="card journal-card">
      <div class="card-header">
        <h2>${icon('clock')} Journal d'activité ${tip('Chaque action faite dans le panel est enregistrée : connexions, applications, fichiers, comptes, tunnel, mises à jour, redémarrages. Les mots de passe, jetons et valeurs des variables ne sont jamais enregistrés. Les 10 000 dernières actions sont conservées.')}</h2>
        <span class="spacer"></span>
        <button class="btn btn-sm btn-ghost" data-reload>${icon('refresh')} Actualiser</button>
      </div>
      <div class="card-body journal-filters">
        <select id="f-user" aria-label="Compte"></select>
        <select id="f-app" aria-label="Application"></select>
        <select id="f-category" aria-label="Type d'action">
          <option value="">Toutes les actions</option>
          ${Object.entries(CATEGORIES).map(([id, label]) => html`<option value="${id}">${label}</option>`)}
        </select>
        <input type="search" id="f-q" placeholder="Rechercher (fichier, domaine, IP…)" aria-label="Rechercher" />
      </div>
      <div id="journal-list"><div class="empty-small muted">Chargement…</div></div>
    </div>`,
  );
  const onFilter = (key) => (e) => {
    filters[key] = e.target.value;
    if (key === 'user') history.replaceState(null, '', `/settings/journal${filters.user ? `/${filters.user}` : ''}`);
    load();
  };
  $('#f-user', el).addEventListener('change', onFilter('user'));
  $('#f-app', el).addEventListener('change', onFilter('app'));
  $('#f-category', el).addEventListener('change', onFilter('category'));
  $('#f-q', el).addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => onFilter('q')(e), 300);
  });
  $('[data-reload]', el).addEventListener('click', (e) => withBusy(e.target.closest('button'), () => load()));

  // La carte remplit la fenêtre : seules les lignes du journal défilent, pas la page
  const card = $('.journal-card', el);
  const fit = () => {
    const body = document.getElementById('window-body');
    if (!body || !card.isConnected) return;
    const pad = parseFloat(getComputedStyle(body).paddingBottom) || 0;
    const room = body.getBoundingClientRect().bottom - pad - card.getBoundingClientRect().top + body.scrollTop;
    card.style.height = `${Math.max(window.innerWidth < 600 ? 480 : 400, Math.floor(room))}px`;
    const tbody = card.querySelector('tbody');
    if (tbody) card.querySelector('#journal-list').style.setProperty('--journal-sb', `${tbody.offsetWidth - tbody.clientWidth}px`);
  };
  requestAnimationFrame(fit);
  window.addEventListener('resize', fit);
  page.onCleanup(() => window.removeEventListener('resize', fit));
  await load();
  fit();
}
