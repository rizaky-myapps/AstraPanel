// Champs d'un serveur FiveM (création et onglet Paramètres) : gestion (txAdmin ou server.cfg), version de FXServer,
// clé de licence, nom du serveur, joueurs.
import { api } from './api.js';
import { html, tip } from './ui.js';

export const FIVEM_MODE_LABELS = { txadmin: 'txAdmin (recommandé)', direct: 'server.cfg (sans txAdmin)' };
export const FIVEM_BUILD_LABELS = { recommended: 'Recommandée', latest: 'Dernière' };

let info = null;
// FiveM disponible sur cette machine ? (FXServer n'existe que pour x86-64)
export function fivemInfo() {
  info ??= api.get('/fivem').catch((err) => {
    info = null;
    throw err;
  });
  return info;
}

// f : { mode, build, licenseKey, hostname, maxClients }
export function fivemFieldsHTML(f) {
  const direct = f.mode === 'direct';
  return html`<div class="field">
      <label for="fx-mode">Gestion ${tip(html`<b>txAdmin</b> : interface web fournie avec FiveM pour installer le serveur (recettes ESX, QBCore…), gérer les joueurs et les redémarrages. Au premier démarrage, un code à 4 chiffres s'affiche dans la console : ouvrez txAdmin (bouton en haut de la page) et liez votre compte Cfx.re.<br /><b>server.cfg</b> : FXServer seul, configuré par le fichier <code>server-data/server.cfg</code> (onglet Fichiers).`)}</label>
      <select id="fx-mode" name="fxMode">
        ${Object.entries(FIVEM_MODE_LABELS).map(([id, label]) => html`<option value="${id}" ${id === f.mode ? 'selected' : ''}>${label}</option>`)}
      </select>
    </div>
    <div class="field">
      <label for="fx-build">Version de FXServer ${tip('« Recommandée » : la version stable conseillée par Cfx.re. « Dernière » : la plus récente, moins testée. Elle est téléchargée à chaque « Mettre à jour le serveur ».')}</label>
      <select id="fx-build" name="fxBuild">
        ${Object.entries(FIVEM_BUILD_LABELS).map(([id, label]) => html`<option value="${id}" ${id === f.build ? 'selected' : ''}>${label}</option>`)}
      </select>
    </div>
    <div class="field full">
      <label for="fx-key">Clé de licence ${direct ? '' : html`<span class="faint">(optionnel)</span>`} ${tip(html`Clé gratuite <code>cfxk_…</code> à créer sur <a href="https://portal.cfx.re/servers/registration-keys" target="_blank" rel="noopener">portal.cfx.re</a> (Server Registration Keys). Obligatoire sans txAdmin ; avec txAdmin, elle pré-remplit son assistant.`)}</label>
      <input id="fx-key" type="text" name="fxKey" class="mono" value="${f.licenseKey}" placeholder="cfxk_…" autocomplete="off" spellcheck="false" />
    </div>
    ${direct
      ? html`<div class="field">
          <label for="fx-name">Nom du serveur ${tip('Nom affiché dans la liste des serveurs de FiveM (sv_hostname).')}</label>
          <input id="fx-name" type="text" name="fxHostname" value="${f.hostname}" maxlength="100" placeholder="Serveur FiveM" />
        </div>`
      : ''}
    <div class="field">
      <label for="fx-slots">Joueurs maximum ${tip('48 sans OneSync ; jusqu’à 2048 avec OneSync activé dans server.cfg.')}</label>
      <input id="fx-slots" type="number" name="fxMaxClients" value="${f.maxClients}" min="1" max="2048" />
    </div>`;
}

export function readFivemFields(form, current = {}) {
  const val = (name) => form.querySelector(`[name=${name}]`)?.value;
  return {
    mode: val('fxMode') || 'txadmin',
    build: val('fxBuild') || 'recommended',
    licenseKey: (val('fxKey') || '').trim(),
    hostname: val('fxHostname') ?? current.hostname ?? '',
    maxClients: Number(val('fxMaxClients')) || 48,
  };
}
