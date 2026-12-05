// Lecteur réseau (WebDAV) d'une application, à connecter dans Windows (Ce PC → Connecter un lecteur réseau), macOS ou
// Linux sans rien installer. Adresses : accès direct en HTTPS (chez soi et depuis Internet, sans limite de taille), ou
// par le tunnel Cloudflare (https://<domaine du panel>/dav/<application>/, 100 Mo par fichier au plus).
import { api } from './api.js';
import { isAdmin, state } from './state.js';
import { copyText, html, icon, modal, tip } from './ui.js';

// Par le tunnel : Windows n'accepte un lecteur réseau web qu'en HTTPS : l'adresse du navigateur si le panel est ouvert
// en HTTPS (tunnel Cloudflare), sinon le domaine du panel ; aucune sans domaine
export function driveAddress(status, app) {
  const origin = location.protocol === 'https:' ? location.origin : status.panelDomain ? `https://${status.panelDomain}` : null;
  return origin ? `${origin}/dav/${encodeURIComponent(app.id)}/` : null;
}

export async function openDriveInfo(app) {
  const status = await api.get('/webdav');
  const id = encodeURIComponent(app.id);
  const home = status.directLocal ? `${status.directLocal}${id}/` : null;
  const direct = status.direct ? `${status.direct}${id}/` : null;
  // sans accès direct : par le tunnel Cloudflare
  const tunnel = direct ? null : driveAddress(status, app);
  const copy = (text, label) => html`<button type="button" class="btn btn-ghost btn-sm btn-icon" data-copy="${text}" title="Copier ${label}" aria-label="Copier ${label}">${icon('copy')}</button>`;
  const row = (label, value, what) => html`<tr><td class="muted">${label}</td><td><code>${value}</code></td><td class="sftp-copy">${copy(value, what)}</td></tr>`;
  const directHint = status.directPending
    ? html`<div class="alert info drive-limit">${icon('info')}<div>Accès direct en préparation : certificat HTTPS en cours de demande.</div></div>`
    : '';
  let body;
  if (!status.enabled) {
    body = html`<div class="alert info">${icon('info')}<div>Le lecteur réseau est désactivé.${isAdmin() ? html` Activez-le dans <a href="/settings/general">Paramètres → Général</a>.` : ' Demandez à un administrateur de l’activer.'}</div></div>`;
  } else if (!direct && !tunnel) {
    body = html`${directHint}<div class="alert warn">${icon('alert')}<div>Windows ne connecte un lecteur réseau qu’en HTTPS : il faut un domaine.${
      isAdmin()
        ? html` Réglez l’<b>accès direct</b> du lecteur réseau, ou le <b>Domaine du panel</b> publié par le <a href="/settings/tunnel">tunnel Cloudflare</a>, dans <a href="/settings/general">Paramètres → Général</a>.`
        : ' Demandez à un administrateur de le régler.'
    }</div></div>`;
  } else {
    body = html`<table class="table kv-table sftp-table">
        <tbody>
          ${home ? row(html`Chez vous ${tip('Sur le même réseau que la machine (maison, bureau) : directement vers elle, en HTTPS, rapide et sans limite de taille.')}`, home, 'l’adresse à utiliser chez vous') : ''}
          ${direct ? row(html`Internet ${tip('Partout ailleurs : en HTTPS par votre box, sans limite de taille.')}`, direct, 'l’adresse Internet') : ''}
          ${tunnel ? row(html`Internet ${tip('Partout : en HTTPS par le tunnel Cloudflare. Cloudflare (offre gratuite) refuse les fichiers de plus de 100 Mo.')}`, tunnel, 'l’adresse Internet') : ''}
          ${row('Identifiant', state.user.username, 'l’identifiant')}
          <tr><td class="muted">Mot de passe</td><td>celui de votre compte AstraPanel</td><td></td></tr>
        </tbody>
      </table>
      ${tunnel ? html`<div class="alert warn drive-limit">${icon('alert')}<div>Par le tunnel Cloudflare, les fichiers de plus de <b>100 Mo</b> sont refusés : pour les gros fichiers, utilisez le <b>SFTP</b>${isAdmin() ? html` ou réglez l’<b>accès direct</b> (<a href="/settings/general">Paramètres → Général</a>)` : ''}.</div></div>` : ''}
      ${directHint}
      <div class="drive-os"><b>${icon('monitor')} Windows</b> ${tip('Sur Mac : Finder → Aller → Se connecter au serveur, collez la même adresse. Sous Linux : dans le gestionnaire de fichiers, la même adresse avec davs:// au lieu de https://.')}</div>
      <ol class="guide">
        <li>Une seule fois par ordinateur : téléchargez le <b>réglage Windows</b> ci-dessous, ouvrez-le, acceptez, puis redémarrez l’ordinateur.</li>
        <li>Explorateur de fichiers : clic droit sur <b>Ce PC</b> → <b>Connecter un lecteur réseau</b>.</li>
        <li>Choisissez une lettre, collez l’adresse dans <b>Dossier</b>${home ? ' (celle de « Chez vous » si l’ordinateur reste chez vous, celle d’« Internet » s’il sort)' : ''}, cochez <b>Se reconnecter lors de la connexion</b>, puis <b>Terminer</b>.</li>
        <li>Tapez votre identifiant et votre mot de passe, cochez <b>Mémoriser mes informations d’identification</b>.</li>
      </ol>
      <div class="drive-extra">
        <a class="btn btn-sm" href="/lecteur-reseau-windows.reg" download>${icon('download')} Réglage Windows</a>
        ${tip('Deux réglages du lecteur réseau de Windows : fichiers jusqu’à 4 Go (au lieu de 50 Mo), et une heure pour envoyer ou recevoir un fichier (au lieu de 60 secondes, trop court pour un gros fichier). À faire une seule fois par ordinateur, puis redémarrez-le.')}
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
