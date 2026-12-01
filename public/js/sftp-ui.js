// Adresse SFTP d'une application : sftp://<pseudo>.<application>@<adresse>:<port>
import { api } from './api.js';
import { isAdmin, state } from './state.js';
import { copyText, html, icon, modal, tip, toast } from './ui.js';

const isLocalHost = (h) => /^(\d{1,3}\.){3}\d{1,3}$/.test(h) || h.includes(':') || h.endsWith('.local') || h === 'localhost';

// Adresse donnée à l'utilisateur : le domaine (Internet) s'il est réglé ; sinon l'adresse sur le réseau local (réglée
// dans Paramètres → Général, ou celle du navigateur si c'est une adresse locale, ou celle de la machine)
export function sftpAddress(status, app) {
  const host = status.domain || status.host || (isLocalHost(location.hostname) ? location.hostname : status.lanIp || location.hostname);
  const login = `${state.user.username}.${app.id}`;
  const hostPart = host.includes(':') ? `[${host}]` : host;
  return { host: `sftp://${hostPart}`, login, port: status.port, url: `sftp://${login}@${hostPart}:${status.port}`, internet: Boolean(status.domain) };
}

export async function openSftpInfo(app) {
  const status = await api.get('/sftp');
  const a = sftpAddress(status, app);
  const copy = (text, label) => html`<button type="button" class="btn btn-ghost btn-sm btn-icon" data-copy="${text}" title="Copier ${label}" aria-label="Copier ${label}">${icon('copy')}</button>`;
  const row = (label, value, what) => html`<tr><td class="muted">${label}</td><td><code>${value}</code></td><td class="sftp-copy">${copy(String(value), what)}</td></tr>`;
  const body = !status.enabled
    ? html`<div class="alert info">${icon('info')}<div>Le SFTP est désactivé.${isAdmin() ? html` Activez-le dans <a href="/settings/general">Paramètres → Général</a>.` : ' Demandez à un administrateur de l’activer.'}</div></div>`
    : html`${!status.running ? html`<div class="alert err">${icon('alert')}<div>Serveur SFTP arrêté : ${status.error || 'erreur inconnue'}</div></div>` : ''}
        <div class="sftp-direct">
          <a class="btn btn-primary" href="${a.url}/" data-direct>${icon('external')} Connexion directe</a>
          ${tip('Ouvre cette adresse dans le logiciel SFTP de votre ordinateur (WinSCP sous Windows, Cyberduck sous macOS, le gestionnaire de fichiers sous Linux) : il ne vous demande plus que votre mot de passe. Le navigateur peut d’abord demander l’autorisation d’ouvrir le logiciel. Sans logiciel associé aux adresses sftp://, rien ne s’ouvre : utilisez les informations ci-dessous.')}
        </div>
        <table class="table kv-table sftp-table">
          <tbody>
            ${row('Adresse', a.url, 'l’adresse')}
            ${row('Hôte', a.host, 'l’hôte')}
            ${row('Port', a.port, 'le port')}
            ${row('Identifiant', a.login, 'l’identifiant')}
            <tr><td class="muted">Mot de passe</td><td>celui de votre compte AstraPanel</td><td></td></tr>
            ${row('Empreinte', status.fingerprint, 'l’empreinte de la clé')}
          </tbody>
        </table>
        <ol class="guide">
          <li>FileZilla : <b>Fichier → Gestionnaire de Sites → Nouveau site</b>, collez l’hôte (avec <code>sftp://</code>), puis le port, l’identifiant et votre mot de passe.</li>
          <li>WinSCP : protocole <b>SFTP</b>, mêmes informations.</li>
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
