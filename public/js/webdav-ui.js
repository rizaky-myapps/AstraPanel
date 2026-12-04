// Lecteur réseau (WebDAV) d'une application : https://<domaine du panel>/dav/<application>/, à connecter dans Windows
// (Ce PC → Connecter un lecteur réseau), macOS ou Linux sans rien installer
import { api } from './api.js';
import { isAdmin, state } from './state.js';
import { copyText, html, icon, modal, tip } from './ui.js';

// Windows n'accepte un lecteur réseau web qu'en HTTPS : l'adresse du navigateur si le panel est ouvert en HTTPS
// (tunnel Cloudflare), sinon le domaine du panel ; aucune sans domaine
export function driveAddress(status, app) {
  const origin = location.protocol === 'https:' ? location.origin : status.panelDomain ? `https://${status.panelDomain}` : null;
  return origin ? `${origin}/dav/${encodeURIComponent(app.id)}/` : null;
}

export async function openDriveInfo(app) {
  const status = await api.get('/webdav');
  // deux adresses : réseau local (directement vers la machine : rapide, sans limite de taille) et Internet (HTTPS par le
  // tunnel Cloudflare, qui refuse les envois de plus de 100 Mo)
  const url = driveAddress(status, app);
  const local = status.local ? `${status.local}${encodeURIComponent(app.id)}/` : null;
  const copy = (text, label) => html`<button type="button" class="btn btn-ghost btn-sm btn-icon" data-copy="${text}" title="Copier ${label}" aria-label="Copier ${label}">${icon('copy')}</button>`;
  const row = (label, value, what) => html`<tr><td class="muted">${label}</td><td><code>${value}</code></td><td class="sftp-copy">${copy(value, what)}</td></tr>`;
  let body;
  if (!status.enabled) {
    body = html`<div class="alert info">${icon('info')}<div>Le lecteur réseau est désactivé.${isAdmin() ? html` Activez-le dans <a href="/settings/general">Paramètres → Général</a>.` : ' Demandez à un administrateur de l’activer.'}</div></div>`;
  } else if (!url && !local) {
    body = html`<div class="alert warn">${icon('alert')}<div>Windows ne connecte un lecteur réseau qu’en HTTPS : il faut un domaine pour le panel.${
      isAdmin()
        ? html` Réglez le <b>Domaine du panel</b> dans <a href="/settings/general">Paramètres → Général</a>, publié par le <a href="/settings/tunnel">tunnel Cloudflare</a>.`
        : ' Demandez à un administrateur de régler le domaine du panel.'
    }</div></div>`;
  } else {
    body = html`<table class="table kv-table sftp-table">
        <tbody>
          ${local ? row(html`Réseau local ${tip('Chez vous (même réseau que la machine) : directement vers la machine, rapide et sans limite de taille. Le mot de passe y passe sans chiffrement, sur votre réseau seulement. Windows demande le réglage ci-dessous.')}`, local, 'l’adresse du réseau local') : ''}
          ${url ? row(html`Internet ${tip('Partout : en HTTPS par le tunnel Cloudflare. Cloudflare (offre gratuite) refuse les fichiers de plus de 100 Mo.')}`, url, 'l’adresse Internet') : ''}
          ${row('Identifiant', state.user.username, 'l’identifiant')}
          <tr><td class="muted">Mot de passe</td><td>celui de votre compte AstraPanel</td><td></td></tr>
        </tbody>
      </table>
      ${url ? html`<div class="alert warn drive-limit">${icon('alert')}<div>Depuis Internet, Cloudflare refuse les fichiers de plus de <b>100 Mo</b>.${local ? ' Chez vous, utilisez l’adresse du réseau local ;' : ''} pour les gros fichiers à distance, utilisez le <b>SFTP</b>.</div></div>` : ''}
      <div class="drive-os"><b>${icon('monitor')} Windows</b> ${tip('Sur Mac : Finder → Aller → Se connecter au serveur, collez la même adresse. Sous Linux : dans le gestionnaire de fichiers, la même adresse avec davs:// (Internet) ou dav:// (réseau local) au lieu de https:// ou http://.')}</div>
      <ol class="guide">
        <li>Une seule fois par ordinateur : téléchargez le <b>réglage Windows</b> ci-dessous, ouvrez-le, acceptez, puis redémarrez l’ordinateur.</li>
        <li>Explorateur de fichiers : clic droit sur <b>Ce PC</b> → <b>Connecter un lecteur réseau</b>.</li>
        <li>Choisissez une lettre, collez l’adresse dans <b>Dossier</b>${local && url ? ' (celle du réseau local chez vous, celle d’Internet ailleurs)' : ''}, cochez <b>Se reconnecter lors de la connexion</b>, puis <b>Terminer</b>.</li>
        <li>Tapez votre identifiant et votre mot de passe, cochez <b>Mémoriser mes informations d’identification</b>.</li>
      </ol>
      <div class="drive-extra">
        <a class="btn btn-sm" href="/lecteur-reseau-windows.reg" download>${icon('download')} Réglage Windows</a>
        ${tip('Trois réglages du lecteur réseau de Windows : fichiers jusqu’à 4 Go (au lieu de 50 Mo), une heure pour envoyer ou recevoir un fichier (au lieu de 60 secondes, trop court pour un gros fichier), et l’adresse du réseau local acceptée (connexion http). À faire une seule fois par ordinateur, puis redémarrez-le.')}
      </div>`;
  }
  modal({
    title: html`Lecteur réseau · ${app.name}`,
    body,
    confirmLabel: 'Fermer',
    cancelLabel: '',
    cls: 'sftp-modal',
    onOpen: (form) => {
      form.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-copy]');
        if (!b) return;
        e.preventDefault();
        await copyText(b.dataset.copy);
      });
    },
  });
}
