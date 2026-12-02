import { api } from '../api.js';
import { renderLineChart } from '../chart.js';
import { $, formatBytes, formatPercent, html, icon, pageHero, setHTML, tip } from '../ui.js';

// Statistiques de la machine : historique du processeur, de la température, de la mémoire et du trafic réseau
// (anciennement en bas du tableau de bord).

const RANGES = [
  { id: '1h', label: '1 h', refresh: 10_000 },
  { id: '12h', label: '12 h', refresh: 60_000 },
  { id: '24h', label: '24 h', refresh: 60_000 },
  { id: '3j', label: '3 j', refresh: 120_000 },
  { id: '7j', label: '7 j', refresh: 120_000 },
];
const num = (v, d = 1) => v.toFixed(d).replace('.', ',');
const rate = (v) => `${formatBytes(v)}/s`;

// index : position de la valeur dans un point [t, cpu, temp, mem, reçu, envoyé] ; index2 : seconde courbe
const SERIES = [
  { id: 'cpu', title: 'Processeur', icon: 'cpu', index: 1, format: (v, tick) => (tick ? `${v} %` : formatPercent(v)), domain: () => [0, 100] },
  {
    id: 'temp',
    title: 'Température',
    icon: 'thermo',
    index: 2,
    format: (v, tick) => (tick ? `${v}°` : `${num(v)} °C`),
    domain: (values) => {
      if (!values.length) return [20, 80];
      const lo = Math.max(0, Math.floor((Math.min(...values) - 5) / 10) * 10);
      let hi = Math.ceil((Math.max(...values) + 5) / 10) * 10;
      if (hi - lo < 20) hi = lo + 20;
      return [lo, hi];
    },
  },
  {
    id: 'mem',
    title: 'Mémoire vive',
    icon: 'memory',
    index: 3,
    scale: 1 / 1024, // points en Mo, graphique en Go
    format: (v, tick) => `${num(v, tick && Number.isInteger(v) ? 0 : 1)} Go`,
    domain: (values, data) => [0, data.memTotal ? data.memTotal / 1024 : Math.max(1, ...values)],
  },
  {
    id: 'net',
    title: 'Trafic réseau',
    icon: 'activity',
    index: 4,
    index2: 5,
    names: ['↓', '↑'],
    legend: ['Reçu', 'Envoyé'],
    format: (v, tick) => (tick ? formatBytes(v) : rate(v)),
    domain: (values) => [0, Math.max(1024, ...values) * 1.15],
  },
];

function savedRange() {
  try {
    const r = localStorage.getItem('astra.range');
    return RANGES.some((x) => x.id === r) ? r : '1h';
  } catch {
    return '1h';
  }
}

export function renderStats(view, page) {
  const root = document.createElement('div');
  view.replaceChildren(root);
  let range = savedRange();
  let data = null;

  setHTML(
    root,
    html`${pageHero({
        icon: 'activity',
        tone: 'blue',
        title: 'Statistiques',
        info: 'Mesures de la machine toutes les 10 secondes, regroupées selon la période (moyennes). Conservées 7 jours. Trafic réseau : interfaces physiques et Wi-Fi de la machine (sans les interfaces virtuelles).',
      })}
      <div class="grid stats app-stats" id="stat-tiles"></div>
      <div class="section-title">
        <h2>Historique ${tip('Survolez une courbe pour lire la valeur à un instant précis (flèches du clavier aussi).')}</h2>
        <div class="segmented" role="group" aria-label="Période affichée">
          ${RANGES.map((r) => html`<button type="button" data-range="${r.id}" aria-pressed="${r.id === range}">${r.label}</button>`)}
        </div>
      </div>
      <div class="grid charts" id="charts">
        ${SERIES.map(
          (s) => html`<div class="card chart-card" data-series="${s.id}">
            <div class="chart-head">
              <h3>${icon(s.icon)} ${s.title}</h3>
              ${s.legend ? html`<span class="chart-legend"><i class="k-a"></i>${s.legend[0]} <i class="k-b"></i>${s.legend[1]}</span>` : ''}
              <span class="chart-summary"></span>
            </div>
            <div class="chart-body"></div>
          </div>`,
        )}
      </div>`,
  );

  const chartsBox = $('#charts', root);
  const valuesAt = (s, index) => data.points.map((p) => [p[0], p[index] === null || p[index] === undefined ? null : p[index] * (s.scale || 1)]);
  const list = (points) => points.map((p) => p[1]).filter((v) => v !== null && v !== undefined);

  function drawTiles() {
    const last = (index) => {
      for (let i = data.points.length - 1; i >= 0; i--) if (data.points[i][index] !== null && data.points[i][index] !== undefined) return data.points[i][index];
      return null;
    };
    const avg = (index) => {
      const v = data.points.map((p) => p[index]).filter((x) => x !== null && x !== undefined);
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const label = RANGES.find((r) => r.id === range).label;
    const tile = (ic, title, value, detail) => html`<div class="card stat"><div class="label">${icon(ic)} ${title}</div><div class="value">${value}</div><div class="detail">${detail}</div></div>`;
    const cpu = last(1);
    const mem = last(3);
    const rx = last(4);
    const tx = last(5);
    setHTML($('#stat-tiles', root), [
      tile('cpu', 'Processeur', cpu === null ? '—' : formatPercent(cpu), avg(1) === null ? '' : `moyenne ${formatPercent(avg(1))} sur ${label}`),
      tile('memory', 'Mémoire vive', mem === null ? '—' : `${num(mem / 1024)} Go`, data.memTotal ? `sur ${num(data.memTotal / 1024)} Go` : ''),
      tile('download', 'Réception', rx === null ? '—' : rate(rx), avg(4) === null ? '' : `moyenne ${rate(avg(4))}`),
      tile('upload', 'Envoi', tx === null ? '—' : rate(tx), avg(5) === null ? '' : `moyenne ${rate(avg(5))}`),
    ]);
  }

  function drawCharts() {
    if (!data || !page.active) return;
    chartsBox.classList.remove('loading');
    const end = data.now;
    const start = end - data.span;
    for (const s of SERIES) {
      const card = chartsBox.querySelector(`[data-series="${s.id}"]`);
      const points = valuesAt(s, s.index);
      const points2 = s.index2 ? valuesAt(s, s.index2) : null;
      const values = list(points);
      const all = points2 ? [...values, ...list(points2)] : values;
      const summary = card.querySelector('.chart-summary');
      summary.textContent = values.length
        ? s.index2
          ? `↓ max ${s.format(Math.max(...values))} · ↑ max ${s.format(Math.max(...list(points2), 0))}`
          : `Actuel ${s.format(values.at(-1))} · moy. ${s.format(values.reduce((a, b) => a + b, 0) / values.length)} · max ${s.format(Math.max(...values))}`
        : '';
      renderLineChart(card.querySelector('.chart-body'), {
        points,
        points2,
        names: s.names,
        start,
        end,
        step: data.step,
        domain: s.domain(all, data),
        format: s.format,
        label: `${s.title} sur ${RANGES.find((r) => r.id === range).label}`,
      });
    }
    drawTiles();
  }

  let timer = null;
  async function load() {
    clearTimeout(timer);
    const asked = range;
    try {
      const result = await api.get(`/system/metrics?range=${asked}`);
      if (!page.active || asked !== range) return;
      data = result;
      drawCharts();
    } catch (err) {
      if (err.status === 403) {
        setHTML(root, html`<div class="card empty"><h2>${icon('lock')} Statistiques indisponibles</h2><p>${err.message}</p></div>`);
        return;
      }
    }
    if (page.active) timer = setTimeout(load, RANGES.find((r) => r.id === range).refresh);
  }

  root.querySelector('.segmented').addEventListener('click', (e) => {
    const button = e.target.closest('[data-range]');
    if (!button || button.dataset.range === range) return;
    range = button.dataset.range;
    try {
      localStorage.setItem('astra.range', range);
    } catch {
      // stockage indisponible
    }
    root.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === range)));
    chartsBox.classList.add('loading');
    load();
  });

  let resizeTimer = null;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(drawCharts, 150);
  };
  window.addEventListener('resize', onResize);
  page.onCleanup(() => {
    clearTimeout(timer);
    window.removeEventListener('resize', onResize);
  });
  load();
}
