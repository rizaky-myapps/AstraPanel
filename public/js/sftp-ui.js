// Adresse SFTP d'une application : sftp://<pseudo>.<application>@<adresse>:<port>
import { api } from './api.js';
import { isAdmin, state } from './state.js';
import { copyText, html, icon, modal, toast } from './ui.js';

const isLocalHost = (h) => /^(\d{1,3}\.){3}\d{1,3}$/.test(h) || h.includes(':') || h.endsWith('.local') || h === 'localhost';

// Adresse affichée : celle réglée dans Paramètres → Général, sinon celle du navigateur si c'est une adresse du
// réseau local, sinon l'adresse de la machine sur le réseau local (un domaine passant par Cloudflare ne transporte pas le SFTP)
// (et, si un domaine est réglé, l'adresse pour se connecter depuis Internet)
export function sftpAddress(status, app) {
  const host = status.host || (isLocalHost(location.hostname) ? location.hostname : status.lanIp || location.hostname);
  const login = `${state.user.username}.${app.id}`;
  const url = (h) => `sftp://${login}@${h.includes(':') ? `[${h}]` : h}:${status.port}`;
  return { host, login, port: status.port, url: url(host), domain: status.domain || '', remoteUrl: status.domain ? url(status.domain) : '' };
}

export async function openSftpInfo(app) {
  const status = await api.get('/sftp');
  const a = sftpAddress(status, app);
  const copy = (text, label) => html`<button type="button" class="btn btn-ghost btn-sm btn-icon" data-copy="${text}" title="Copier ${label}" aria-label="Copier ${label}">${icon('copy')}</button>`;
  const body = !status.enabled
    ? html`<div class="alert info">${icon('info')}<div>Le SFTP est désactivé.${isAdmin() ? html` Activez-le dans <a href="/settings/general">Paramètres → Général</a>.` : ' Demandez à un administrateur de l’activer.'}</div></div>`
    : html`${!status.running ? html`<div class="alert err">${icon('alert')}<div>Serveur SFTP arrêté : ${status.error || 'erreur inconnue'}</div></div>` : ''}
        ${a.domain
          ? html`<div class="sftp-label">${icon('globe')} Depuis Internet</div>
              <div class="sftp-url"><code>${a.remoteUrl}</code>${copy(a.remoteUrl, 'l’adresse Internet')}</div>
              <div class="sftp-label">${icon('router')} Sur le réseau local</div>`
          : ''}
        <div class="sftp-url"><code>${a.url}</code>${copy(a.url, 'l’adresse')}</div>
        <table class="table kv-table sftp-table">
          <tbody>
            <tr><td class="muted">Hôte</td><td>${a.domain ? html`<code>${a.domain}</code> (Internet) · ` : ''}<code>${a.host}</code>${a.domain ? ' (réseau local)' : ''}</td></tr>
            <tr><td class="muted">Port</td><td><code>${a.port}</code></td></tr>
            <tr><td class="muted">Identifiant</td><td><code>${a.login}</code> ${copy(a.login, 'l’identifiant')}</td></tr>
            <tr><td class="muted">Mot de passe</td><td>celui de votre compte AstraPanel</td></tr>
            <tr><td class="muted">Empreinte</td><td><code class="sftp-fp">${status.fingerprint}</code></td></tr>
          </tbody>
        </table>
        <ol class="guide">
          <li>FileZilla : <b>Fichier → Gestionnaire de Sites → Nouveau site</b>, protocole <b>SFTP</b>, puis l’hôte, le port, l’identifiant et votre mot de passe.</li>
          <li>WinSCP : protocole <b>SFTP</b>, mêmes informations.</li>
          <li>Terminal : <code>sftp -P ${a.port} ${a.login}@${a.domain || a.host}</code></li>
        </ol>`;
  modal({
    title: `Accès SFTP · ${app.name}`,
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
        toast('Copié');
      });
    },
  });
}
