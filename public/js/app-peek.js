// Aperçu d'une application au survol (barre latérale, tuiles du tableau de bord) : après 500 ms sur son nom, une bulle
// montre son état et ses courbes de processeur et de mémoire de la dernière heure.
import { api } from './api.js';
import { state } from './state.js';
import { TYPE_INFO, formatBytes, formatPercent, html, icon, setHTML, statusOf, typeLabel } from './ui.js';

const DELAY = 500;
const CACHE_FOR = 15_000;
const cache = new Map(); // id -> { at, data }
let timer = null;
let current = null; // lien survolé
let box = null;

function spark(points, kind, max) {
  const valid = points.filter((p) => p[1] !== null && p[1] !== undefined);
  if (valid.length < 2) return html`<div class="peek-empty">Pas encore de mesure</div>`;
  const t0 = valid[0][0];
  const t1 = valid.at(-1)[0] || t0 + 1;
  const W = 220;
  const H = 46;
  const top = max || Math.max(...valid.map((p) => p[1]), 1);
  const xy = (p) => `${(((p[0] - t0) / (t1 - t0 || 1)) * W).toFixed(1)},${(H - 2 - (Math.min(p[1], top) / top) * (H - 4)).toFixed(1)}`;
  const line = valid.map((p, i) => `${i ? 'L' : 'M'}${xy(p)}`).join('');
  return html`<svg class="peek-spark ${kind}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><path class="area" d="${line}L${W},${H}L0,${H}Z"></path><path class="line" d="${line}"></path></svg>`;
}

function render(app, data) {
  const type = TYPE_INFO[app.type] || { icon: 'box', label: app.type };
  const s = statusOf(app);
  const rt = app.runtime;
  const cpu = data ? data.points.map((p) => [p[0], p[1]]) : [];
  const mem = data ? data.points.map((p) => [p[0], p[2]]) : [];
  return html`<div class="peek-head"><span class="app-icon ${app.type}">${icon(type.icon)}</span><div><b>${app.name}</b><div class="peek-type">${typeLabel(app)}</div></div><span class="badge ${s.cls}">${s.label}</span></div>
    <div class="peek-row"><span>${icon('cpu')} Processeur</span><b>${rt.status === 'running' && rt.cpu !== null ? formatPercent(rt.cpu) : '—'}</b></div>
    ${data ? spark(cpu, 'cpu') : html`<div class="peek-empty">Chargement…</div>`}
    <div class="peek-row"><span>${icon('memory')} Mémoire</span><b>${rt.status === 'running' && rt.memory ? formatBytes(rt.memory) : '—'}</b></div>
    ${data ? spark(mem.map((p) => [p[0], p[1] === null || p[1] === undefined ? null : p[1]]), 'mem') : ''}
    <div class="peek-foot">Dernière heure</div>`;
}

function place(link) {
  const r = link.getBoundingClientRect();
  const b = box.getBoundingClientRect();
  const side = link.closest('.side-app');
  let left = side ? r.right + 10 : r.left + r.width / 2 - b.width / 2;
  let top = side ? r.top + r.height / 2 - b.height / 2 : r.bottom + 8;
  if (!side && top + b.height > innerHeight - 8) top = r.top - b.height - 8;
  left = Math.max(8, Math.min(left, innerWidth - b.width - 8));
  top = Math.max(8, Math.min(top, innerHeight - b.height - 8));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

function hide() {
  clearTimeout(timer);
  current = null;
  box?.classList.remove('show');
}

async function show(link, app) {
  box ??= Object.assign(document.createElement('div'), { className: 'app-peek', role: 'tooltip' });
  if (!box.isConnected) document.body.appendChild(box);
  const hit = cache.get(app.id);
  const fresh = hit && Date.now() - hit.at < CACHE_FOR ? hit.data : null;
  setHTML(box, render(app, fresh));
  box.classList.add('show');
  place(link);
  if (fresh) return;
  try {
    const data = await api.get(`/apps/${app.id}/metrics?range=1h`);
    cache.set(app.id, { at: Date.now(), data });
    if (current !== link) return;
    setHTML(box, render(state.apps.find((a) => a.id === app.id) || app, data));
    place(link);
  } catch {
    // pas le droit de voir ses statistiques, ou panel injoignable : l'aperçu garde l'état seul
  }
}

export function initAppPeek() {
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return;
  document.addEventListener('pointerover', (e) => {
    const link = e.target.closest?.('.side-app a[href^="/apps/"], a.side-app[href^="/apps/"], .dash-app[href^="/apps/"]');
    if (link === current) return;
    hide();
    if (!link) return;
    const id = /^\/apps\/([^/?#]+)/.exec(link.getAttribute('href'))?.[1];
    const app = state.apps.find((a) => a.id === id);
    // un NAS n'a ni processeur ni mémoire à montrer ; sans le droit « statistiques », pas d'aperçu
    if (!app || app.type === 'nas' || app.access?.perms?.stats === false) return;
    current = link;
    timer = setTimeout(() => current === link && show(link, app), DELAY);
  });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('scroll', hide, true);
  window.addEventListener('blur', hide);
}
