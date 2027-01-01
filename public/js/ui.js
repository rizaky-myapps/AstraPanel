// Petits utilitaires d'interface : gabarits HTML échappés, icônes, notifications, fenêtres modales.

export class Safe {
  constructor(value) {
    this.value = value;
  }
  toString() {
    return this.value;
  }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);

function renderValue(value) {
  if (value instanceof Safe) return value.value;
  if (Array.isArray(value)) return value.map(renderValue).join('');
  if (value === null || value === undefined || value === false) return '';
  return esc(value);
}

// html`<p>${texte}</p>` : toutes les valeurs insérées sont échappées, sauf celles déjà « Safe ».
export function html(strings, ...values) {
  let out = strings[0];
  values.forEach((value, i) => {
    out += renderValue(value) + strings[i + 1];
  });
  return new Safe(out);
}

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

// Accepte un fragment html`` ou un tableau de fragments (une chaîne brute serait échappée).
export function setHTML(el, content) {
  el.innerHTML = renderValue(content);
  return el;
}

const ICONS = {
  logo: '', // dessiné par logoSvg()
  grid: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" x2="9" y1="12" y2="12"/>',
  menu: '<line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  minus: '<path d="M5 12h14"/>',
  maximize: '<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>',
  minimize: '<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>',
  command: '<path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  monitor: '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
  palette: '<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.83-.44-1.12-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z"/>',
  camera: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  eyeOff: '<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" x2="22" y1="2" y2="22"/>',
  devices: '<path d="M18 8V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h8"/><path d="M10 19v-3.96"/><path d="M7 19h5"/><rect width="6" height="10" x="16" y="12" rx="2"/>',
  atSign: '<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>',
  activity: '<path d="M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"/>',
  panelClose: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m16 15-3-3 3-3"/>',
  panelOpen: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/><path d="m14 9 3 3-3 3"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  restart: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  folderPlus: '<path d="M12 10v6M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  filePlus: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M9 15h6M12 12v6"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  edit: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  up: '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" x2="20" y1="19" y2="19"/>',
  power: '<path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/>',
  key: '<circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
  git: '<line x1="6" x2="6" y1="3" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  layers: '<path d="m12 2 10 5-10 5L2 7l10-5Z"/><path d="m2 17 10 5 10-5"/><path d="m2 12 10 5 10-5"/>',
  cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
  thermo: '<path d="M14 4v10.54a4 4 0 1 1-4 0V4a2 2 0 0 1 4 0Z"/>',
  memory: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10v4M10 10v4M14 10v4M18 10v4"/>',
  car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
  crown: '<path d="M11.56 3.27a.5.5 0 0 1 .88 0l2.95 5.61a1 1 0 0 0 1.52.29l4.27-3.66a.5.5 0 0 1 .8.52l-2.83 10.25a1 1 0 0 1-.96.72H5.82a1 1 0 0 1-.96-.72L2.03 6.03a.5.5 0 0 1 .8-.52l4.27 3.66a1 1 0 0 0 1.52-.29z"/><path d="M5 21h14"/>',
  disk: '<line x1="22" x2="2" y1="12" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" x2="6.01" y1="16" y2="16"/><line x1="10" x2="10.01" y1="16" y2="16"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/>',
  server: '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  package: '<path d="M16.5 9.4 7.55 4.24"/><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.29 7 12 12 20.71 7"/><line x1="12" x2="12" y1="22" y2="12"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  sparkles: '<path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3Z"/>',
  box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
  image: '<rect width="18" height="18" x="3" y="3" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.09-3.09a2 2 0 0 0-2.82 0L6 21"/>',
  film: '<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  nodejs: '<path d="M9 9v8.44c0 1.08-1.27 1.8-2.25 1.2L4.5 17.2c-.33-.2-.5-.52-.5-.88V7.68c0-.36.17-.68.5-.88l6.75-3.96c.33-.2.67-.2 1 0L19 6.8c.33.2.5.52.5.88v8.64c0 .36-.17.68-.5.88l-6.75 3.96c-.33.2-.67.2-1 0L9.5 20.16"/><path d="M17 10c0-.55-.45-1-1-1h-2c-.55 0-1 .45-1 1v1.5c0 .55.45 1 1 1h2c.55 0 1 .45 1 1V15c0 .55-.45 1-1 1h-2c-.55 0-1-.45-1-1"/>',
  python: '<path d="M12 9H5a2 2 0 0 0-2 2v4a2 2 0 0 0 2 2h3"/><path d="M12 15h7a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3"/><path d="M8 9V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-4a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2h4a2 2 0 0 0 2-2v-4"/><path d="M11 6v.01M13 18v.01"/>',
  fileCode: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="m10 13-2 2 2 2M14 17l2-2-2-2"/>',
  fileArchive: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 8h1M10 11h1M10 14h1M10 17h1"/>',
  fileText: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8M16 17H8M10 9H8"/>',
  move: '<path d="M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  chevronUp: '<path d="m18 15-6-6-6 6"/>',
  // disques : clé / disque USB, carte SD
  usb: '<circle cx="10" cy="7" r="1"/><circle cx="4" cy="20" r="1"/><path d="M4.7 19.3 19 5"/><path d="m21 3-3 1 2 2Z"/><path d="M9.26 7.68 5 12l2 5"/><path d="m10 14 5 2 3.5-3.5"/><path d="m18 12 1-1 1 1-1 1Z"/>',
  sdcard: '<path d="M6 22a2 2 0 0 1-2-2V6l4-4h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2Z"/><path d="M8 10V7"/><path d="M12 6v4"/><path d="M16 6v4"/>',
  // box internet (gestion des ports)
  router: '<rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6.01 18H6"/><path d="M10.01 18H10"/><path d="M15 10v4"/><path d="M17.84 7.17a4 4 0 0 0-5.66 0"/><path d="M20.66 4.34a8 8 0 0 0-11.31 0"/>',
  // bloc façon Minecraft (cube vu en perspective, face du dessus marquée)
  database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
  leaf: '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/>',
  waves: '<path d="M2 6c.6.5 1.2 1 2.5 1C7 7 7 5 9.5 5c2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 12c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 18c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/>',
  cube: '<path d="M12 2.5 3 7.25v9.5L12 21.5l9-4.75v-9.5z"/><path d="M3 7.25 12 12l9-4.75"/><path d="M12 12v9.5"/><path d="m7.5 9.6 0 2.2M16.5 9.6v2.2"/>',
  arrowUpCircle: '<circle cx="12" cy="12" r="10"/><path d="m16 12-4-4-4 4M12 16V8"/>',
  user: '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
  userPlus: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/>',
  wrap: '<path d="M3 6h18M3 12h15a3 3 0 1 1 0 6h-4"/><path d="m16 16-2 2 2 2"/><path d="M3 18h7"/>',
  fan: '<path d="M10.83 2.38C17.73.47 20.56 7.03 18.65 10H12z"/><path d="M21.62 10.83c1.91 6.9-4.65 9.73-7.62 7.82V12z"/><path d="M13.17 21.62C6.27 23.53 3.44 16.97 5.35 14H12z"/><path d="M2.38 13.17C.47 6.27 7.03 3.44 10 5.35V12z"/>',
};

// Logo : une planète et son anneau d'orbite, avec une étoile, sur une tuile en dégradé (couleurs de l'accent).
let logoCount = 0;
function logoSvg() {
  const id = `astra-logo-${++logoCount}`;
  return `<defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" style="stop-color:var(--accent)"/><stop offset="1" style="stop-color:var(--accent-2)"/></linearGradient></defs>`
    + `<rect x="1.5" y="1.5" width="21" height="21" rx="6.5" fill="url(#${id})" stroke="none"/>`
    + '<ellipse cx="12" cy="12.6" rx="8" ry="3.1" transform="rotate(-22 12 12.6)" fill="none" stroke="#fff" stroke-width="1.4" stroke-opacity=".55"/>'
    + '<circle cx="12" cy="12.6" r="3.6" fill="#fff" stroke="none"/>'
    + '<path d="M4.58 15.6A8 3.1 -22 0 0 19.42 9.6" fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/>'
    + '<path d="M17.4 3.9l.5 1.4 1.4.5-1.4.5-.5 1.4-.5-1.4-1.4-.5 1.4-.5z" fill="#fff" stroke="none"/>';
}

export function icon(name) {
  const body = ICONS[name] || '';
  return new Safe(`<svg class="icon${name === 'logo' ? ' logo' : ''}" viewBox="0 0 24 24" aria-hidden="true">${name === 'logo' ? logoSvg() : body}</svg>`);
}

// Interrupteur ON / OFF : une vraie case à cocher (formulaires, accessibilité) habillée en curseur.
// Bouton « i » : le texte d'aide s'affiche dans une bulle au survol (après un court délai), au focus clavier ou au
// toucher. contenu : texte simple ou fragment html`` (déjà échappé).
export function tip(content, label = 'Plus d’informations') {
  const markup = content instanceof Safe ? String(content) : esc(content);
  const plain = markup.replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/&[a-z]+;|&#\d+;/g, (e) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" })[e] || ' ');
  return html`<button type="button" class="info-tip" data-tip="${markup}" aria-label="${label} : ${plain}">${icon('info')}</button>`;
}

const TIP_DELAY = 350;
let tipBox = null;
let tipFor = null;
let tipTimer = null;
let hideTimer = null;

function placeTip(trigger) {
  const r = trigger.getBoundingClientRect();
  const w = tipBox.offsetWidth;
  const h = tipBox.offsetHeight;
  const above = r.top - h - 10 >= 8;
  tipBox.dataset.side = above ? 'top' : 'bottom';
  tipBox.style.top = `${Math.round(above ? r.top - h - 10 : r.bottom + 10)}px`;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
  tipBox.style.left = `${Math.round(left)}px`;
  tipBox.style.setProperty('--arrow', `${Math.round(r.left + r.width / 2 - left)}px`);
}

function showTip(trigger) {
  clearTimeout(hideTimer);
  if (!tipBox) {
    tipBox = document.createElement('div');
    tipBox.className = 'tooltip';
    tipBox.id = 'astra-tooltip';
    tipBox.setAttribute('role', 'tooltip');
    tipBox.addEventListener('pointerenter', () => clearTimeout(hideTimer));
    tipBox.addEventListener('pointerleave', () => hideTip(120));
    document.body.append(tipBox);
  }
  tipFor?.removeAttribute('aria-describedby');
  tipFor = trigger;
  tipBox.innerHTML = trigger.dataset.tip; // fragment déjà échappé par tip()
  tipBox.classList.add('show');
  trigger.setAttribute('aria-describedby', 'astra-tooltip');
  placeTip(trigger);
}

function hideTip(delay = 0) {
  clearTimeout(tipTimer);
  clearTimeout(hideTimer);
  const hide = () => {
    tipBox?.classList.remove('show');
    tipFor?.removeAttribute('aria-describedby');
    tipFor = null;
  };
  if (delay) hideTimer = setTimeout(hide, delay);
  else hide();
}

export function initTooltips() {
  const triggerOf = (e) => e.target.closest?.('.info-tip');
  document.addEventListener('pointerover', (e) => {
    const t = triggerOf(e);
    if (!t || e.pointerType === 'touch') return;
    clearTimeout(hideTimer);
    if (tipFor === t) return;
    clearTimeout(tipTimer);
    tipTimer = setTimeout(() => showTip(t), TIP_DELAY);
  });
  document.addEventListener('pointerout', (e) => {
    const t = triggerOf(e);
    if (!t || t.contains(e.relatedTarget)) return;
    clearTimeout(tipTimer);
    if (tipFor === t) hideTip(150);
  });
  // toucher (téléphone) ou clic : ouvre ou ferme tout de suite, sans activer ce qui entoure le bouton
  document.addEventListener('click', (e) => {
    const t = triggerOf(e);
    if (t) {
      e.preventDefault();
      e.stopPropagation();
      if (tipFor === t) hideTip();
      else showTip(t);
      return;
    }
    if (tipFor && !tipBox.contains(e.target)) hideTip();
  }, true);
  document.addEventListener('focusin', (e) => {
    const t = triggerOf(e);
    if (t && t.matches(':focus-visible')) {
      clearTimeout(tipTimer);
      tipTimer = setTimeout(() => showTip(t), TIP_DELAY);
    }
  });
  document.addEventListener('focusout', (e) => {
    if (triggerOf(e) && tipFor === triggerOf(e) && !tipBox.contains(e.relatedTarget)) hideTip(150);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tipFor) hideTip();
  });
  window.addEventListener('scroll', () => tipFor && hideTip(), true);
  window.addEventListener('resize', () => tipFor && hideTip());
  window.addEventListener('astra:navigate', () => hideTip());
}

// Champ « fichier » en français (le bouton natif du navigateur s'affiche dans la langue du système).
export function filePicker({ name = '', id = '', accept = '', label = 'Choisir un fichier…', current = '' } = {}) {
  return html`<label class="file-picker">
    <input type="file" ${name ? html`name="${name}"` : ''} ${id ? html`id="${id}"` : ''} accept="${accept}" data-file-picker />
    <span class="btn btn-sm">${icon('upload')} ${label}</span>
    <span class="file-name ${current ? '' : 'muted'}">${current || 'Aucun fichier choisi'}</span>
  </label>`;
}

export function toggle(name, checked = false, { id = '', disabled = false, sm = false, label = '' } = {}) {
  return html`<span class="switch ${sm ? 'sm' : ''}"
    ><input type="checkbox" name="${name}" ${id ? html`id="${id}"` : ''} ${checked ? 'checked' : ''} ${disabled ? 'disabled' : ''}
      ${label ? html`aria-label="${label}"` : ''} /><span class="slider" aria-hidden="true"></span
  ></span>`;
}

// Affiche les erreurs éventuelles de publication des domaines par le tunnel Cloudflare.
export function routingWarnings(result = {}) {
  let ok = true;
  if (result.tunnel && !result.tunnel.ok && !result.tunnel.skipped) {
    ok = false;
    toast(`Tunnel Cloudflare : ${result.tunnel.error}`, 'err');
  }
  return ok;
}

export const ROLE_LABEL = { admin: 'Administrateur', user: 'Utilisateur' };
// Grade affiché : « Master » pour le compte créé à l'installation (administrateur protégé)
export const roleLabel = (u) => (u?.master ? 'Master' : ROLE_LABEL[u?.role] || '');

// Bandeau de titre d'une page, dans le style du tableau de bord : tuile d'icône en dégradé, titre, indicateurs.
// tone : couleur de la tuile (accent, vert, bleu, cyan, ou le type d'une application : bot, node, static).
export function pageHero({ icon: name, tone = 'accent', title, info = '', badge = '', meta = '', actions = '', cls = '' }) {
  return html`<section class="page-hero ${cls}">
    <span class="hero-icon tone-${tone}" aria-hidden="true">${icon(name)}</span>
    <div class="hero-text">
      <h1><span class="hero-title">${title}</span>${info ? tip(info) : ''}${badge}</h1>
      ${meta ? html`<div class="hero-meta">${meta}</div>` : ''}
    </div>
    ${actions ? html`<div class="hero-actions">${actions}</div>` : ''}
  </section>`;
}

// Avatar d'un compte : sa photo de profil, sinon l'initiale de son pseudo. cls : taille (sm, lg, xl…).
export const avatarUrl = (user) => (user?.avatar ? `/api/users/${encodeURIComponent(user.id)}/avatar?v=${user.avatar}` : null);
export function avatar(user, cls = '') {
  const url = avatarUrl(user);
  return url
    ? html`<span class="avatar has-photo ${cls}"><img src="${url}" alt="" loading="lazy" decoding="async" /></span>`
    : html`<span class="avatar ${cls}" aria-hidden="true">${(user?.username || '?').slice(0, 1).toUpperCase()}</span>`;
}

export const TYPE_INFO = {
  bot: { label: 'Bot Discord', icon: 'bot' },
  node: { label: 'Site Node.js', icon: 'globe' },
  static: { label: 'Site statique', icon: 'layers' },
  minecraft: { label: 'Serveur Minecraft', icon: 'cube' },
  fivem: { label: 'Serveur FiveM', icon: 'car' },
  nas: { label: 'NAS', icon: 'disk' },
  mongodb: { label: 'Base MongoDB', icon: 'leaf' },
  mysql: { label: 'Base MySQL', icon: 'database' },
  mariadb: { label: 'Base MariaDB', icon: 'waves' },
};
// Libellé du type d'une application (bot : avec son langage s'il est écrit en Python)
export const typeLabel = (app) => (app?.type === 'bot' && app.lang === 'python' ? 'Bot Discord · Python' : TYPE_INFO[app?.type]?.label || app?.type || '');
// serveurs de jeux (port ouvert dans la box, domaine « DNS uniquement », 15 ports attitrés)
export const isGame = (type) => type === 'minecraft' || type === 'fivem';
// bases de données (programme téléchargé par le panel, accès réservé à la machine ou au réseau local)
export const isDatabase = (type) => type === 'mongodb' || type === 'mysql' || type === 'mariadb';
// MySQL et MariaDB : bases SQL (port 3306, mêmes chaînes de connexion, création des bases depuis le panel)
export const isSqlDb = (type) => type === 'mysql' || type === 'mariadb';
export const DB_ENGINES = { mongodb: 'MongoDB', mysql: 'MySQL', mariadb: 'MariaDB' };

// Catégories de la liste des applications, dans l'ordre d'affichage
export const APP_GROUPS = [
  { id: 'bots', label: 'Bots', icon: 'bot', types: ['bot'] },
  { id: 'sites', label: 'Sites', icon: 'globe', types: ['node', 'static'] },
  { id: 'servers', label: 'Serveurs', icon: 'cube', types: ['minecraft', 'fivem'] },
  { id: 'databases', label: 'Bases de données', icon: 'database', types: ['mongodb', 'mysql', 'mariadb'] },
  { id: 'nas', label: 'NAS', icon: 'disk', types: ['nas'] },
];
const OTHER_GROUP = { id: 'other', label: 'Autres', icon: 'box', types: [] };
export const appGroup = (app) => APP_GROUPS.find((g) => g.types.includes(app.type)) || OTHER_GROUP;

// Applications rangées par créateur (un dossier par compte) : [{ id, owner, apps }], le compte connecté d'abord, puis
// les autres par pseudo, les comptes supprimés à la fin. L'ordre des applications est gardé.
export function groupByOwner(apps, me) {
  const folders = new Map();
  for (const app of apps) {
    const id = app.owner?.id || '';
    if (!folders.has(id)) folders.set(id, { id, owner: app.owner || null, apps: [] });
    folders.get(id).apps.push(app);
  }
  const rank = (f) => (f.id && f.id === me?.id ? 0 : f.owner?.username ? 1 : 2);
  return [...folders.values()].sort((a, b) => rank(a) - rank(b) || (a.owner?.username || '').localeCompare(b.owner?.username || '', 'fr', { sensitivity: 'base' }));
}
export const ownerName = (owner) => owner?.username || (owner?.deleted ? 'Compte supprimé' : 'Sans créateur');
export const ownerAvatar = (owner, cls = '') => (owner?.username ? avatar(owner, cls) : html`<span class="avatar ${cls}" aria-hidden="true">${icon('user')}</span>`);

// Applications rangées par catégorie : [{ group, apps }], sans les catégories vides
export function groupApps(apps) {
  return [...APP_GROUPS, OTHER_GROUP].map((group) => ({ group, apps: apps.filter((a) => appGroup(a) === group) })).filter((g) => g.apps.length);
}

const STATUS = {
  running: 'En ligne',
  stopped: 'Arrêté',
  crashed: 'Planté',
  restarting: 'Redémarrage…',
  stopping: 'Arrêt…',
};

const BUSY = {
  deploy: 'Déploiement…',
  install: 'Installation…',
  build: 'Build…',
  archive: 'Import…',
  move: 'Déplacement…',
};

export function statusOf(app) {
  const { status, busy, paused } = app.runtime;
  if (busy) return { cls: 'st-busy', label: BUSY[busy] || 'Tâche en cours…' };
  if (paused) return { cls: 'st-paused', label: 'En pause · disque absent' };
  // NAS : pas de processus, ses fichiers sont toujours là
  if (app.type === 'nas') return { cls: 'st-running', label: 'Disponible' };
  return { cls: `st-${status}`, label: STATUS[status] || status };
}

export function statusBadge(app) {
  const s = statusOf(app);
  return html`<span class="badge ${s.cls}">${s.label}</span>`;
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return '—';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value.toFixed(value >= 100 || i === 0 ? 0 : 1).replace('.', ',')} ${units[i]}`;
}

export function formatDuration(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} j ${h} h`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return `${s} s`;
}

export function formatPercent(value) {
  return value === null || value === undefined ? '—' : `${value.toFixed(value < 10 ? 1 : 0).replace('.', ',')} %`;
}

export function formatDate(ts) {
  return ts ? new Date(ts).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
}

// Horodatage des consoles : [jj/mm/aa-hh:mm:ss]
export function formatLogTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `[${p(d.getDate())}/${p(d.getMonth() + 1)}/${p(d.getFullYear() % 100)}-${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}]`;
}

export function formatTime(ts) {
  return new Date(ts).toLocaleTimeString('fr-FR');
}

// URL locale d'un site : http://<adresse du panel>:<port> (les applis servent du HTTP simple)
export function localUrl(app) {
  return app.port ? `http://${location.hostname}:${app.port}` : null;
}

export function domainUrl(domain) {
  return /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
}

// ---- Notifications --------------------------------------------------------
export function toast(message, type = 'ok') {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  setHTML(el, html`${icon(type === 'err' ? 'alert' : type === 'info' ? 'info' : 'check')}<div>${message}</div>`);
  box.appendChild(el);
  setTimeout(() => el.remove(), type === 'err' ? 7000 : 3500);
}

// ---- Fenêtres modales -----------------------------------------------------
// onOpen(form) : appelé une fois la fenêtre affichée (pour préparer un aperçu, un canevas…).
export function modal({ title, body = '', confirmLabel = 'Confirmer', cancelLabel = 'Annuler', danger = false, onConfirm, onOpen, cls = '' }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    setHTML(
      backdrop,
      html`<form class="modal ${cls}" novalidate>
        <div class="modal-head"><h2>${title}</h2></div>
        <div class="modal-body">${body}</div>
        <div class="error-text" style="padding: 0 20px"></div>
        <div class="modal-foot">
          ${cancelLabel ? html`<button type="button" class="btn btn-ghost" data-cancel>${cancelLabel}</button>` : ''}
          <button type="submit" class="btn ${danger ? 'btn-danger' : 'btn-primary'}">${confirmLabel}</button>
        </div>
      </form>`,
    );
    const form = backdrop.querySelector('form');
    const close = (value) => {
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
      resolve(value);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('mousedown', (e) => {
      if (e.target === backdrop) close(null);
    });
    backdrop.querySelector('[data-cancel]')?.addEventListener('click', () => close(null));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const values = Object.fromEntries(new FormData(form));
      if (!onConfirm) return close(values);
      const button = form.querySelector('[type=submit]');
      button.disabled = true;
      try {
        const result = await onConfirm(values, form);
        close(result === undefined ? values : result);
      } catch (err) {
        form.querySelector('.error-text').textContent = err.message;
        button.disabled = false;
      }
    });
    document.body.appendChild(backdrop);
    (form.querySelector('input, textarea, select') || form.querySelector('[type=submit]')).focus();
    if (onOpen) {
      Promise.resolve(onOpen(form)).catch((err) => {
        form.querySelector('.error-text').textContent = err.message;
        form.querySelector('[type=submit]').disabled = true;
      });
    }
  });
}

export async function confirmDialog(title, message, { confirmLabel = 'Confirmer', danger = false } = {}) {
  const result = await modal({ title, body: html`<p>${message}</p>`, confirmLabel, danger });
  return result !== null;
}

export async function promptDialog(title, { label, value = '', placeholder = '', confirmLabel = 'Valider' } = {}) {
  const result = await modal({
    title,
    confirmLabel,
    body: html`<div class="field"><label>${label}</label><input type="text" name="value" value="${value}" placeholder="${placeholder}" autocomplete="off" /></div>`,
  });
  return result ? result.value.trim() : null;
}

// Met un bouton en attente pendant une action asynchrone et affiche l'erreur éventuelle.
export async function withBusy(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (err) {
    toast(err.message, 'err');
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

// Copie dans le presse-papiers, avec une seule notification (message au choix)
export async function copyText(text, message = 'Copié dans le presse-papiers') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  toast(message);
}

// ---- Menu contextuel (clic droit) ----------------------------------------------------------------
// openContextMenu(x, y, items) ; un élément : { label, icon, hint (raccourci), danger, disabled, onClick } ; '-' = séparateur.
let ctxMenu = null;

export function closeContextMenu() {
  ctxMenu?.remove();
  ctxMenu = null;
}

export function openContextMenu(x, y, items) {
  listenForClose();
  closeContextMenu();
  // pas de séparateur en début, en fin ou en double
  const list = [];
  for (const item of items.filter(Boolean)) {
    if (item === '-' && (!list.length || list.at(-1) === '-')) continue;
    list.push(item);
  }
  while (list.at(-1) === '-') list.pop();
  if (!list.length) return;
  const el = document.createElement('div');
  el.className = 'ctx-menu';
  el.setAttribute('role', 'menu');
  setHTML(
    el,
    list.map((item, i) =>
      item === '-'
        ? html`<div class="ctx-sep" role="separator"></div>`
        : html`<button type="button" role="menuitem" class="ctx-item ${item.danger ? 'danger' : ''}" data-i="${i}" ${item.disabled ? 'disabled' : ''}>
            ${item.icon ? icon(item.icon) : html`<span class="ctx-noicon"></span>`}<span class="ctx-label">${item.label}</span>${item.hint ? html`<kbd>${item.hint}</kbd>` : ''}
          </button>`,
    ),
  );
  document.body.append(el);
  const r = el.getBoundingClientRect();
  el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
  el.style.top = `${y + r.height > window.innerHeight - 8 ? Math.max(8, y - r.height) : y}px`;
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-i]');
    if (!b || b.disabled) return;
    const item = list[Number(b.dataset.i)];
    closeContextMenu();
    Promise.resolve()
      .then(() => item.onClick?.())
      .catch((err) => toast(err.message, 'err'));
  });
  el.addEventListener('keydown', (e) => {
    const buttons = [...el.querySelectorAll('.ctx-item:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      closeContextMenu();
    }
  });
  ctxMenu = el;
  el.querySelector('.ctx-item:not(:disabled)')?.focus({ preventScroll: true });
}

// fermeture : clic ailleurs, défilement, redimensionnement, perte du focus de la fenêtre (écouteurs posés une fois)
let ctxListeners = false;
function listenForClose() {
  if (ctxListeners) return;
  ctxListeners = true;
  document.addEventListener('mousedown', (e) => {
    if (ctxMenu && !ctxMenu.contains(e.target)) closeContextMenu();
  });
  window.addEventListener('scroll', () => ctxMenu && closeContextMenu(), true);
  window.addEventListener('resize', () => ctxMenu && closeContextMenu());
  window.addEventListener('blur', () => ctxMenu && closeContextMenu());
  window.addEventListener('astra:navigate', () => ctxMenu && closeContextMenu());
}
