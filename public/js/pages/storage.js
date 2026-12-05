import { api, qs } from '../api.js';
import { isAdmin } from '../state.js';
import { navigate } from '../router.js';
import { $, APP_GROUPS, appGroup, formatBytes, formatDate, html, icon, modal, pageHero, setHTML, tip, toast } from '../ui.js';

// Onglet Stockage : les disques de la machine (double-clic pour ouvrir), leurs partitions, puis le contenu d'une
// partition montée (dossiers et fichiers du plus lourd au plus léger). Formatage et montage passent par le service
// root astrapanel-disk (voir deploy/disk.mjs).

function usageBar(ratio) {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  const cls = pct > 90 ? 'err' : pct > 75 ? 'warn' : '';
  return html`<div class="bar ${cls}"><i style="width:${pct.toFixed(1)}%"></i></div>`;
}

const storageHref = (p) => `/storage/${encodeURIComponent(p)}`;
const diskHref = (name) => `/storage/disque/${encodeURIComponent(name)}`;

// Barre de navigation du Stockage, comme un explorateur de fichiers : précédent / suivant (historique du navigateur),
// remonter d'un niveau (dossier parent, ou liste des disques), retour à la liste des disques, et où l'on est.
// up : adresse du niveau au-dessus (null : déjà tout en haut) ; where : texte affiché (chemin, nom du disque).
function navBar(up, where) {
  return html`<nav class="storage-nav" aria-label="Navigation dans le stockage">
    <button type="button" class="btn btn-ghost btn-sm btn-icon" data-nav="back" title="Précédent (Alt + ←)" aria-label="Précédent">${icon('back')}</button>
    <button type="button" class="btn btn-ghost btn-sm btn-icon" data-nav="forward" title="Suivant (Alt + →)" aria-label="Suivant">${icon('chevronRight')}</button>
    ${up
      ? html`<a class="btn btn-ghost btn-sm btn-icon" href="${up}" data-nav="up" title="Remonter d’un niveau (Retour arrière)" aria-label="Remonter d’un niveau">${icon('up')}</a>`
      : html`<button type="button" class="btn btn-ghost btn-sm btn-icon" disabled aria-label="Remonter d’un niveau">${icon('up')}</button>`}
    <a class="btn btn-ghost btn-sm btn-icon" href="/storage" title="Tous les disques" aria-label="Tous les disques">${icon('disk')}</a>
    <span class="storage-where mono truncate" title="${where}">${where}</span>
  </nav>`;
}

// Boutons et raccourcis de la barre (une fois par page) : précédent / suivant, Retour arrière pour remonter
function wireNav(root, page) {
  root.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-nav]');
    if (!b) return;
    if (b.dataset.nav === 'back') history.back();
    if (b.dataset.nav === 'forward') history.forward();
  });
  const onKey = (e) => {
    if (!root.isConnected) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable]')) return;
    if (e.altKey && e.key === 'ArrowLeft') history.back();
    else if (e.altKey && e.key === 'ArrowRight') history.forward();
    else if (e.key === 'Backspace' && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const up = root.querySelector('a[data-nav="up"]');
      if (up) {
        e.preventDefault();
        navigate(up.getAttribute('href'));
      }
    }
  };
  document.addEventListener('keydown', onKey);
  page.onCleanup(() => document.removeEventListener('keydown', onKey));
}
const KIND = {
  usb: ['usb', 'Disque USB'],
  sd: ['sdcard', 'Carte SD'],
  nvme: ['disk', 'SSD NVMe'],
  ssd: ['disk', 'SSD'],
  hdd: ['disk', 'Disque dur'],
  virtual: ['disk', 'Disque virtuel'],
};
const STATE = {
  system: ['st-busy', 'Système'],
  mounted: ['st-running', 'Monté'],
  'mounted-foreign': ['st-restarting', 'Monté · format non Linux'],
  unmounted: ['', 'Non monté'],
  foreign: ['st-restarting', 'À formater'],
  empty: ['st-restarting', 'Non formaté'],
  container: ['', 'LVM / chiffré'],
};

// Somme de ce qui est monté sur un disque (pour la barre d'occupation de sa tuile)
function diskUsage(disk) {
  const mounted = disk.partitions.filter((p) => p.total);
  if (!mounted.length) return null;
  return { used: mounted.reduce((s, p) => s + (p.used || 0), 0), total: mounted.reduce((s, p) => s + p.total, 0) };
}
// Types d'applications présentes sur un disque (Bots, Sites, Serveurs), avec leur nombre
function appTags(disk) {
  const all = disk.partitions.flatMap((p) => p.apps || []);
  return APP_GROUPS.map((g) => ({ g, n: all.filter((a) => appGroup(a) === g).length }))
    .filter((x) => x.n)
    .map(({ g, n }) => html`<span class="badge app-tag tag-${g.id}" title="${n} application${n > 1 ? 's' : ''} : ${g.label.toLowerCase()}">${icon(g.icon)} ${g.label} · ${n}</span>`);
}
const needsFormat = (disk) => !disk.noCapacity && (disk.blank || disk.partitions.some((p) => p.state === 'empty' || p.state === 'foreign' || p.state === 'mounted-foreign'));

// Disques branchés que Linux ne voit pas, ou sans espace de stockage (lus dans /sys par le panel)
const BIOS_STEPS = html`<ol class="guide">
  <li>Redémarrez la machine et entrez dans le BIOS (touche <kbd>Suppr</kbd>, <kbd>F2</kbd> ou <kbd>F10</kbd> au démarrage).</li>
  <li>Dans la partie stockage (<b>SATA Configuration</b>, <b>Storage</b>), passez <b>SATA Mode</b> de <b>RAID</b> / <b>Intel RST</b> à <b>AHCI</b>.</li>
  <li>Si une option <b>Intel Optane</b> ou <b>PCIe Storage Dev on Port… : Remapped</b> existe, désactivez-la.</li>
  <li>Enregistrez et redémarrez : le disque apparaît ici, prêt à être formaté.</li>
</ol>`;
function hiddenAlerts(hidden) {
  const out = [];
  const rst = hidden.filter((h) => h.reason === 'rst');
  const count = rst.reduce((n, h) => n + h.count, 0);
  if (count) {
    out.push(html`<div class="alert warn disk-hidden">${icon('alert')}<div>
      <b>${count > 1 ? `${count} SSD NVMe sont cachés` : 'Un SSD NVMe est caché'} par le BIOS</b> (Intel Optane…) : le contrôleur de stockage est en mode RAID (Intel RST), Linux ne ${count > 1 ? 'les' : 'le'} voit pas.
      ${tip('Passer en AHCI est sans risque pour Linux, sauf si le disque système fait partie d’un volume RAID Intel (rare) : dans ce cas, ne changez rien.')}
      ${BIOS_STEPS}</div></div>`);
  } else if (hidden.some((h) => h.reason === 'rst-maybe')) {
    out.push(html`<div class="alert warn disk-hidden">${icon('alert')}<div>
      <b>Le contrôleur de stockage est en mode RAID (Intel RST)</b> : un SSD NVMe (Intel Optane…) peut y être caché, Linux ne le voit pas.
      ${tip('Passer en AHCI est sans risque pour Linux, sauf si le disque système fait partie d’un volume RAID Intel (rare) : dans ce cas, ne changez rien.')}
      ${BIOS_STEPS}</div></div>`);
  }
  for (const h of hidden.filter((x) => x.reason === 'no-driver')) {
    out.push(html`<div class="alert warn disk-hidden">${icon('alert')}<div><b>Contrôleur de stockage sans pilote</b> (<span class="mono">${h.pci}</span>) : les disques branchés dessus sont invisibles.
      ${tip(h.nvme ? 'Contrôleur NVMe que Linux n’a pas pris en charge : mettez le système à jour, ou essayez un autre emplacement M.2.' : 'Contrôleur Intel VMD : désactivez « VMD » dans le BIOS (partie stockage), ou mettez le système à jour.')}</div></div>`);
  }
  return out;
}
// SSD NVMe qui répond mais n'a aucun espace de stockage : montré comme un disque, à réparer dans le Shell
function noNamespaceCard(h) {
  return html`<div class="card disk-card disk-card-off" title="${h.path}">
    <div class="disk-card-head">
      <span class="disk-icon kind-nvme">${icon('disk')}</span>
      <div class="disk-card-name"><b class="truncate">${h.model || 'SSD NVMe'}</b><span class="hint">SSD NVMe · <span class="mono">${h.path}</span></span></div>
    </div>
    <div class="disk-card-size">—</div>
    <div class="bar"><i style="width:0"></i></div><div class="hint">Aucun espace de stockage</div>
    <div class="disk-badges">
      <span class="badge st-crashed">Sans espace de stockage</span>
      ${tip(html`Le SSD répond mais n’a plus d’espace de stockage (« namespace » NVMe), souvent après une réinitialisation. Pour le recréer, dans <a href="/settings/shell">Paramètres → Shell</a> :<br />
        1. <code>sudo apt install nvme-cli</code><br />
        2. <code>sudo nvme id-ctrl ${h.path} | grep -E "tnvmcap|cntlid"</code><br />
        3. <code>sudo nvme create-ns ${h.path} --nsze=N --ncap=N --flbas=0</code>, avec N = tnvmcap ÷ 512<br />
        4. <code>sudo nvme attach-ns ${h.path} -n 1 -c CNTLID</code><br />
        5. <code>sudo nvme ns-rescan ${h.path}</code> : le disque apparaît, à formater.`)}
    </div>
  </div>`;
}
const diskTitle = (disk) => disk.model || KIND[disk.kind]?.[1] || disk.name;

export async function renderStorage(view, page, param) {
  if (!isAdmin()) {
    setHTML(view, html`<div class="alert warn">${icon('shield')}<div>Cette page est réservée aux administrateurs.</div></div>`);
    return;
  }
  let decoded = null;
  try {
    decoded = param ? decodeURIComponent(param) : null;
  } catch {
    decoded = null;
  }
  const root = document.createElement('div');
  view.replaceChildren(root);
  wireNav(root, page);
  if (decoded?.startsWith('disque/')) return diskView(root, page, decoded.slice('disque/'.length));
  if (decoded) return explorer(root, page, decoded);
  return disksView(root, page);
}

// ---- Suivi d'une opération (formatage, montage) ------------------------------------------------------------
function watchJob(page, box, onDone) {
  let timer = null;
  page.onCleanup(() => clearTimeout(timer));
  const tick = async () => {
    const { job } = await api.get('/disks/job').catch(() => ({ job: null }));
    if (!page.active || !box.isConnected) return;
    if (!job) return setHTML(box, '');
    const verb = job.action === 'format' ? 'Formatage' : 'Montage';
    if (job.state === 'pending' || job.state === 'running') {
      setHTML(box, html`<div class="alert info disk-job"><div class="spinner sm"></div><div><b>${verb} de ${job.device}</b> · ${job.step}…</div></div>`);
      timer = setTimeout(tick, 1500);
      return;
    }
    await api.del('/disks/job').catch(() => {});
    if (job.state === 'done') {
      toast(`${job.device} est prêt : ${job.mount}`);
      setHTML(box, '');
    } else {
      setHTML(box, html`<div class="alert err disk-job">${icon('alert')}<div><b>${verb} de ${job.device} impossible.</b> ${job.message || ''}</div></div>`);
    }
    onDone?.();
  };
  tick();
}

// ---- Liste des disques ------------------------------------------------------------------------------------
async function disksView(root, page) {
  setHTML(
    root,
    html`${navBar(null, 'Tous les disques')}
      ${pageHero({
        icon: 'disk',
        tone: 'blue',
        title: 'Stockage',
        info: 'Tous les disques de la machine. Double-cliquez sur un disque pour voir ses partitions et ce qu’elles contiennent. Un disque qui n’est pas au format Linux peut être formaté pour qu’AstraPanel l’utilise.',
        actions: html`<a class="btn btn-sm" href="/storage/" data-apps-dir>${icon('folder')} Dossier des applications</a>`,
      })}
      <div id="disk-job"></div>
      <div id="disk-hidden"></div>
      <div class="disk-grid" id="disks"><div class="card stat"><div class="spinner sm"></div></div></div>`,
  );
  const load = async () => {
    const info = await api.get('/disks');
    if (!page.active) return;
    $('[data-apps-dir]', root).setAttribute('href', storageHref(info.appsDir));
    const hidden = info.hidden || [];
    setHTML($('#disk-hidden', root), hiddenAlerts(hidden));
    const offCards = hidden.filter((h) => h.reason === 'no-namespace').map(noNamespaceCard);
    setHTML(
      $('#disks', root),
      info.disks.length || offCards.length
        ? [...info.disks.map((d) => {
            const [ic, kindLabel] = KIND[d.kind] || KIND.hdd;
            const usage = diskUsage(d);

            return html`<div class="card disk-card" role="button" tabindex="0" data-disk="${d.name}" title="Double-cliquez pour ouvrir">
              <div class="disk-card-head">
                <span class="disk-icon kind-${d.kind}">${icon(ic)}</span>
                <div class="disk-card-name"><b class="truncate">${diskTitle(d)}</b><span class="hint">${d.model ? html`${kindLabel} · ` : ''}<span class="mono">${d.path}</span></span></div>
              </div>
              <div class="disk-card-size">${formatBytes(d.size)}</div>
              ${usage ? html`${usageBar(usage.used / usage.total)}<div class="hint">${formatBytes(usage.used)} utilisés sur ${formatBytes(usage.total)}</div>` : html`<div class="bar"><i style="width:0"></i></div><div class="hint">${d.partitions.length ? 'Rien de monté' : 'Aucune partition'}</div>`}
              <div class="disk-badges">
                ${d.system ? html`<span class="badge st-busy">Système</span>` : ''}
                ${d.noCapacity ? html`<span class="badge st-crashed">Capacité nulle</span>${tip('Le disque répond mais annonce une capacité nulle : disque verrouillé (mot de passe du BIOS), espace de stockage NVMe vide ou disque défaillant.')}` : ''}
                ${needsFormat(d) && !d.system ? html`<span class="badge st-restarting">À formater</span>` : ''}
                ${appTags(d)}
                <span class="badge plain">${d.partitions.length} partition${d.partitions.length > 1 ? 's' : ''}</span>
              </div>
            </div>`;
          }), ...offCards]
        : html`<div class="card empty"><div class="app-icon lg">${icon('disk')}</div><h2>Aucun disque trouvé</h2></div>`,
    );
  };
  // double-clic (ou Entrée) pour ouvrir ; sur écran tactile, un simple appui suffit
  const box = $('#disks', root);
  const open = (card) => card && navigate(diskHref(card.dataset.disk));
  box.addEventListener('dblclick', (e) => open(e.target.closest('[data-disk]')));
  box.addEventListener('click', (e) => {
    const card = e.target.closest('[data-disk]');
    if (!card) return;
    box.querySelectorAll('.disk-card.selected').forEach((c) => c.classList.remove('selected'));
    card.classList.add('selected');
    if (matchMedia('(pointer: coarse)').matches) open(card);
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') open(e.target.closest('[data-disk]'));
  });
  watchJob(page, $('#disk-job', root), load);
  await load();
}

// ---- Un disque : ses partitions -------------------------------------------------------------------------------
async function diskView(root, page, name) {
  setHTML(root, html`${navBar('/storage', `Disque ${name}`)}<div id="disk-body"><div class="card stat"><div class="spinner sm"></div></div></div>`);
  let info = null;
  let disk = null;
  const body = $('#disk-body', root);

  function partRow(p) {
    const [cls, label] = STATE[p.state] || ['', p.state];
    const usage = p.total ? html`${usageBar(p.used / p.total)}<div class="hint">${formatBytes(p.used)} utilisés sur ${formatBytes(p.total)} · ${formatBytes(p.free)} libres</div>` : '';
    const prepare = p.state === 'mounted' && !p.ready && !p.system;
    return html`<div class="card part-card ${p.mount ? 'openable' : ''}" data-mount="${p.mount || ''}" ${p.mount ? html`title="Double-cliquez pour voir le contenu" tabindex="0"` : ''}>
      <div class="part-head">
        <span class="part-icon">${icon(p.mount ? 'folder' : 'disk')}</span>
        <div class="part-name">
          <b>${p.label || p.name}</b>
          <span class="hint"><span class="mono">${p.path}</span> · ${formatBytes(p.size)}${p.fstype ? html` · <span class="mono">${p.fstype}</span>` : ''}${p.mount ? html` · <span class="mono">${p.mount}</span>` : ''}</span>
        </div>
        <span class="badge ${cls}">${label}</span>
      </div>
      ${usage}
      ${p.apps?.length ? html`<div class="part-apps">${p.apps.map((a) => html`<a class="part-app" href="/apps/${a.id}">${icon(appGroup(a).icon)} ${a.name}</a>`)}</div>` : ''}
      <div class="part-actions">
        ${p.mount ? html`<a class="btn btn-sm" href="${storageHref(p.mount)}">${icon('folder')} Contenu</a>` : ''}
        ${p.state === 'unmounted' && p.canMount ? html`<button class="btn btn-sm btn-primary" data-mount-dev="${p.path}" data-label="${p.label || ''}">${icon('link')} Monter</button>` : ''}
        ${prepare && p.canMount ? html`<button class="btn btn-sm" data-mount-dev="${p.path}" data-label="${p.label || ''}" title="Crée le dossier « astrapanel » sur ce disque, pour y mettre des applications">${icon('folderPlus')} Préparer pour AstraPanel</button>` : ''}
        ${p.canFormat && !disk.system ? html`<button class="btn btn-sm ${['empty', 'foreign', 'mounted-foreign'].includes(p.state) ? 'btn-primary' : 'btn-ghost'}" data-format="${p.path}" data-name="${p.name}">${icon('refresh')} Formater</button>` : ''}
      </div>
    </div>`;
  }

  function draw() {
    const [ic, kindLabel] = KIND[disk.kind] || KIND.hdd;
    setHTML(
      body,
      html`${pageHero({
          icon: ic,
          tone: 'blue',
          title: diskTitle(disk),
          info: 'Les partitions de ce disque. Double-cliquez sur une partition montée pour voir son contenu. « Formater » efface tout et prépare la partition (ou le disque entier) au format Linux ext4, montée automatiquement à chaque démarrage dans /mnt/astrapanel.',
          meta: html`<span>${kindLabel}</span><span class="mono">${disk.path}</span><span>${formatBytes(disk.size)}</span>${disk.system ? html`<span class="badge st-busy">Système</span>` : ''}${appTags(disk)}`,
          actions: disk.canFormat && !disk.system ? html`<button class="btn btn-danger btn-sm" data-format="${disk.path}" data-name="${disk.name}">${icon('refresh')} Formater le disque</button>` : '',
        })}
        <div id="disk-job"></div>
        ${disk.system ? html`<div class="alert info">${icon('shield')}<div>Disque système : il contient le système de la machine, il ne peut être ni formaté ni démonté.</div></div>` : ''}
        ${!info.helper && !disk.system ? html`<div class="alert warn">${icon('alert')}<div>Le service de gestion des disques n’est pas installé : mettez à jour le panel (<code>sudo astrapanel-update</code>) pour formater ou monter un disque.</div></div>` : ''}
        <div class="part-list">
          ${disk.partitions.length
            ? disk.partitions.map(partRow)
            : html`<div class="card empty"><div class="app-icon lg">${icon('disk')}</div><h2>Ce disque n’est pas formaté</h2>${disk.canFormat ? html`<button class="btn btn-primary" data-format="${disk.path}" data-name="${disk.name}">${icon('refresh')} Formater</button>` : ''}</div>`}
        </div>`,
    );
    watchJob(page, $('#disk-job', body), load);
  }

  async function load() {
    info = await api.get('/disks');
    if (!page.active) return;
    disk = info.disks.find((d) => d.name === name);
    if (!disk) return setHTML(body, html`<div class="alert err">${icon('alert')}<div>Disque ${name} introuvable (débranché ?).</div></div>`);
    draw();
  }

  body.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.part-card.openable');
    if (card && !e.target.closest('button, a')) navigate(storageHref(card.dataset.mount));
  });
  body.addEventListener('keydown', (e) => {
    const card = e.target.closest?.('.part-card.openable');
    if (e.key === 'Enter' && card === e.target) navigate(storageHref(card.dataset.mount));
  });
  body.addEventListener('click', async (e) => {
    const fmt = e.target.closest('[data-format]');
    const mnt = e.target.closest('[data-mount-dev]');
    if (fmt) {
      const target = fmt.dataset.format;
      const whole = target === disk.path;
      const part = disk.partitions.find((p) => p.path === target);
      await modal({
        title: whole ? `Formater le disque ${disk.name} ?` : `Formater ${part?.label || part?.name} ?`,
        confirmLabel: 'Formater',
        danger: true,
        body: html`<div class="alert err">${icon('alert')}<div><b>Toutes les données de ${target}</b> (${diskTitle(disk)}, ${formatBytes(whole ? disk.size : part?.size)}) seront effacées définitivement.</div></div>
          <div class="field"><label for="fmt-label">Nom du disque ${tip('Il sera monté dans /mnt/astrapanel/<nom>, à chaque démarrage de la machine. Lettres, chiffres et tirets.')}</label><input type="text" id="fmt-label" name="label" maxlength="16" value="${part?.label || 'donnees'}" /></div>
          <div class="field"><label for="fmt-confirm">Pour confirmer, tapez <b class="mono">${fmt.dataset.name}</b></label><input type="text" id="fmt-confirm" name="confirm" autocomplete="off" spellcheck="false" required /></div>`,
        onConfirm: async (v) => {
          await api.post('/disks/format', { device: target, label: v.label, confirm: v.confirm.trim() });
        },
      }).then((done) => done && draw());
    } else if (mnt) {
      await modal({
        title: `Monter ${mnt.dataset.label || mnt.dataset.mountDev} ?`,
        confirmLabel: 'Monter',
        body: html`<p>La partition est montée dans <span class="mono">/mnt/astrapanel/&lt;nom&gt;</span>, à chaque démarrage de la machine, et un dossier <span class="mono">astrapanel</span> y est créé pour les applications. Rien n’est effacé.</p>
          <div class="field"><label for="mnt-label">Nom</label><input type="text" id="mnt-label" name="label" maxlength="16" value="${mnt.dataset.label || 'donnees'}" /></div>`,
        onConfirm: async (v) => {
          await api.post('/disks/mount', { device: mnt.dataset.mountDev, label: v.label });
        },
      }).then((done) => done && draw());
    }
  });
  await load();
}

// ---- Contenu d'un dossier (du plus lourd au plus léger) -----------------------------------------------------------
async function explorer(root, page, current) {
  setHTML(
    root,
    html`${navBar(current === '/' ? '/storage' : storageHref(current.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/'), current)}
      ${pageHero({ icon: 'folder', tone: 'blue', title: 'Contenu', info: 'Dossiers et fichiers, du plus lourd au plus léger (taille réelle sur le disque, sous-dossiers compris).' })}
      <div id="analysis"></div>`,
  );
  const box = $('#analysis', root);
  const analyze = async (refresh = false) => {
    setHTML(
      box,
      html`<div class="card">
        <div class="card-body row"><div class="spinner sm"></div><span class="muted">Analyse de <span class="mono">${current}</span>… (jusqu'à une minute sur un disque lent)</span></div>
      </div>`,
    );
    let result;
    try {
      result = await api.get(`/storage/analyze?${qs({ path: current, refresh: refresh ? '1' : '0' })}`);
    } catch (err) {
      if (page.active) setHTML(box, html`<div class="alert err">${icon('alert')}<div>${err.message}</div></div>`);
      return;
    }
    if (!page.active) return;
    const parts = current.split('/').filter(Boolean);
    const biggest = result.entries[0]?.size || 1;
    setHTML(
      box,
      html`<div class="card">
        <div class="card-header">
          <div class="crumbs">
            <a href="${storageHref('/')}">${icon('disk')} /</a>
            ${parts.map((p, i) => html`<span class="sep">/</span><a href="${storageHref(`/${parts.slice(0, i + 1).join('/')}`)}">${p}</a>`)}
          </div>
          <span class="spacer"></span>
          <span class="muted nowrap hide-sm">Total : <b>${formatBytes(result.total)}</b></span>
          <button class="btn btn-ghost btn-sm" data-refresh title="Analysé le ${formatDate(result.at)}">${icon('refresh')} Actualiser</button>
        </div>
        ${result.denied
          ? html`<div class="alert warn" style="margin:14px 18px 0">${icon('shield')}<div>${result.denied} dossier(s) système ne sont pas lisibles par le panel : leur taille n'est pas comptée.</div></div>`
          : ''}
        <div class="usage-list">
          ${result.parent ? html`<a class="usage-row" href="${storageHref(result.parent)}"><span class="usage-name">${icon('up')} ..</span></a>` : ''}
          ${result.entries.length ? '' : html`<div class="usage-row muted">Dossier vide.</div>`}
          ${result.entries.map((e) => {
            const content = html`<span class="usage-name ${e.type}">${icon(e.type === 'dir' ? 'folder' : 'file')}<span class="truncate">${e.name}</span></span>
              <span class="usage-bar"><i style="width:${Math.max(0.5, (e.size / biggest) * 100).toFixed(1)}%"></i></span>
              <span class="usage-size">${formatBytes(e.size)}</span>
              <span class="usage-pct hide-sm">${result.total ? `${((e.size / result.total) * 100).toFixed(1).replace('.', ',')} %` : ''}</span>`;
            return e.type === 'dir'
              ? html`<a class="usage-row" href="${storageHref(e.path)}">${content}</a>`
              : html`<div class="usage-row">${content}</div>`;
          })}
          ${result.hidden ? html`<div class="usage-row muted">… et ${result.hidden} autres éléments (${formatBytes(result.hiddenSize)})</div>` : ''}
        </div>
      </div>`,
    );
    box.querySelector('[data-refresh]').addEventListener('click', () => analyze(true));
  };
  analyze();
}
