import { HttpError } from './http/util.js';

// Nom d'hôte publié par le tunnel Cloudflare : « monsite.fr », « api.monsite.fr », « *.monsite.fr »
const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

// Accepte une liste ou une chaîne (« a.fr, www.a.fr ») ; « https://a.fr/ » est ramené à « a.fr ».
export function normalizeDomains(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(/[\s,]+/);
  const out = [];
  for (const raw of list) {
    const domain = String(raw).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!domain) continue;
    if (domain.length > 253 || !HOST_RE.test(domain)) {
      throw new HttpError(400, `Domaine invalide : ${domain} (exemple attendu : monsite.fr ou api.monsite.fr)`);
    }
    if (!out.includes(domain)) out.push(domain);
  }
  if (out.length > 20) throw new HttpError(400, '20 domaines maximum par application');
  return out;
}

// Qui utilise ce domaine ? Le panel, le SFTP, une application (ses domaines, ou le sous-domaine web d'un port attitré
// de serveur de jeu, par exemple txAdmin). null : libre. exceptAppId : l'application qu'on modifie.
export function domainOwner(store, domain, exceptAppId = null, { exceptSftp = false, exceptWebdav = false } = {}) {
  const { apps, settings } = store.data;
  if (settings.panelDomain && settings.panelDomain === domain) return { kind: 'panel', label: 'le panel' };
  if (!exceptSftp && settings.sftp?.domain && settings.sftp.domain === domain) return { kind: 'sftp', label: 'le SFTP' };
  // lecteur réseau en accès direct : son domaine et son nom local (local.<domaine>)
  if (!exceptWebdav && settings.webdav?.domain && (settings.webdav.domain === domain || `local.${settings.webdav.domain}` === domain)) return { kind: 'webdav', label: 'le lecteur réseau' };
  for (const a of apps) {
    if (a.id === exceptAppId) continue;
    if (a.domains?.includes(domain)) return { kind: 'app', app: a, label: `« ${a.name} »` };
    const x = a.extraPorts?.find((e) => e.web === domain);
    if (x) return { kind: 'web', app: a, label: `« ${a.name} » (port ${x.port})` };
  }
  return null;
}

// Un domaine ne peut appartenir qu'à une seule application (ou au panel).
export function assertDomainsFree(store, domains, exceptAppId = null, { exceptSftp = false, exceptWebdav = false } = {}) {
  for (const domain of domains) {
    const owner = domainOwner(store, domain, exceptAppId, { exceptSftp, exceptWebdav });
    if (owner) throw new HttpError(409, `Le domaine ${domain} est déjà utilisé par ${owner.label}`);
  }
}

// Zone probable d'un nom d'hôte, sans Cloudflare : les deux derniers éléments (« rp.astra.fr » → « astra.fr »)
export const guessZone = (hostname) => hostname.split('.').slice(-2).join('.');

// Sous-domaine web d'un port de serveur, par défaut : « txadmin-rp.astra.fr » pour un serveur sur « rp.astra.fr »
// (le certificat gratuit de Cloudflare ne couvre qu'un niveau de sous-domaine : « txadmin.rp.astra.fr » serait refusé en
// HTTPS), « txadmin.astra.fr » pour un serveur sur le domaine lui-même.
export function webHostFor(prefix, domain, zone = guessZone(domain)) {
  if (!domain) return '';
  if (domain === zone || !domain.endsWith(`.${zone}`)) return `${prefix}.${domain}`;
  return `${prefix}-${domain.slice(0, -(zone.length + 1)).replace(/\./g, '-')}.${zone}`;
}

// Le certificat gratuit (Universal SSL) couvre la zone et un seul niveau de sous-domaine
export const deepSubdomain = (hostname, zone = guessZone(hostname)) => hostname.endsWith(`.${zone}`) && hostname.slice(0, -(zone.length + 1)).includes('.');
