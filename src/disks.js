import path from 'node:path';
import { execFile } from 'node:child_process';
import { readFile, readdir, readlink } from 'node:fs/promises';

// Disques de la machine, lus avec lsblk (sans privilèges). Ce module est aussi utilisé par l'outil root
// deploy/disk.mjs (formatage, montage) : la même règle décide de ce qui peut être formaté.
//
// Règle de sécurité : une partition montée ailleurs que sous /mnt ou /media (/, /boot, /home, /opt…) ou utilisée
// comme mémoire d'échange est « système » ; le disque qui la contient aussi. Rien de « système » n'est jamais
// formaté ni démonté par le panel.

export const LINUX_FS = ['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'f2fs'];
// ASTRA_DATA_MOUNT_ROOTS : autres dossiers « de données » (tests)
export const dataMountRoots = () => (process.env.ASTRA_DATA_MOUNT_ROOTS ? process.env.ASTRA_DATA_MOUNT_ROOTS.split(',') : ['/mnt/', '/media/']);
export const ASTRA_MOUNT_ROOT = '/mnt/astrapanel';
export const ASTRA_DIR = 'astrapanel'; // dossier du panel à la racine d'un disque de données
const COLUMNS = 'NAME,PATH,TYPE,SIZE,MODEL,VENDOR,SERIAL,TRAN,RM,RO,ROTA,FSTYPE,LABEL,UUID,PARTLABEL,MOUNTPOINTS,FSAVAIL,FSUSED,FSSIZE';
const IGNORED_TYPES = new Set(['loop', 'rom']);
const IGNORED_NAMES = /^(zram|ram|nbd|fd)\d*/;

const execJson = (args) =>
  new Promise((resolve, reject) => {
    execFile('lsblk', args, { maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
  });

// Arbre lsblk brut. ASTRA_LSBLK_JSON : fichier JSON à la place de lsblk (tests).
export async function readLsblk() {
  if (process.env.ASTRA_LSBLK_JSON) return JSON.parse(await readFile(process.env.ASTRA_LSBLK_JSON, 'utf8'));
  try {
    return await execJson(['-J', '-b', '-o', COLUMNS]);
  } catch {
    // util-linux d'avant 2.37 : pas de colonne MOUNTPOINTS
    return execJson(['-J', '-b', '-o', COLUMNS.replace('MOUNTPOINTS', 'MOUNTPOINT')]);
  }
}

const mountsOf = (dev) => [...(dev.mountpoints || []), dev.mountpoint].filter((m) => typeof m === 'string' && m);
const isDataMount = (m) => dataMountRoots().some((root) => m.startsWith(root));
const isSystemMount = (m) => m === '[SWAP]' || !isDataMount(m);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const bool = (v) => v === true || v === '1' || v === 1;

// Nature d'un disque, pour l'icône et le libellé
function kindOf(d) {
  const tran = String(d.tran || '').toLowerCase();
  if (tran === 'usb') return 'usb';
  if (tran === 'nvme' || d.name.startsWith('nvme')) return 'nvme';
  if (tran === 'mmc' || d.name.startsWith('mmcblk')) return 'sd';
  if (tran === 'virtio' || d.name.startsWith('vd') || d.name.startsWith('xvd')) return 'virtual';
  return bool(d.rota) ? 'hdd' : 'ssd';
}

// État d'une partition (ou d'un disque formaté sans table de partitions)
function classifyVolume(v) {
  const mounts = mountsOf(v);
  const nested = v.children || [];
  const fstype = v.fstype || null;
  const system = mounts.some(isSystemMount) || fstype === 'swap' || nested.some((c) => mountsOf(c).some(isSystemMount) || c.fstype === 'swap');
  let state;
  if (system) state = 'system';
  else if (nested.length) state = 'container'; // LVM, chiffrement… : laissé tel quel
  else if (mounts.length) state = LINUX_FS.includes(fstype) ? 'mounted' : 'mounted-foreign';
  else if (!fstype) state = 'empty';
  else if (LINUX_FS.includes(fstype)) state = 'unmounted';
  else state = 'foreign';
  const mount = mounts.find(isDataMount) || mounts[0] || null;
  return {
    name: v.name,
    path: v.path || `/dev/${v.name}`,
    type: v.type,
    size: num(v.size),
    fstype,
    label: v.label || v.partlabel || null,
    uuid: v.uuid || null,
    mounts,
    mount,
    total: num(v.fssize),
    free: num(v.fsavail),
    used: num(v.fsused) ?? (num(v.fssize) !== null && num(v.fsavail) !== null ? num(v.fssize) - num(v.fsavail) : null),
    readOnly: bool(v.ro),
    state,
    system,
    // ce que l'on peut faire : formater (tout sauf système / conteneur), monter (Linux, pas encore utilisable)
    canFormat: !system && state !== 'container' && !bool(v.ro),
    canMount: !system && !bool(v.ro) && LINUX_FS.includes(fstype) && state !== 'container',
  };
}

// Liste des disques : [{ name, path, size, model, kind, system, partitions: [...] }]
export function classifyDisks(tree, { allowLoop = false } = {}) {
  const out = [];
  for (const d of tree.blockdevices || []) {
    if ((IGNORED_TYPES.has(d.type) && !(allowLoop && d.type === 'loop')) || IGNORED_NAMES.test(d.name)) continue;
    // capacité nulle : lecteur de cartes vide (amovible), ignoré ; un autre disque est montré, inutilisable
    // (disque verrouillé, espace de stockage NVMe vide…)
    const empty = !num(d.size);
    if (empty && bool(d.rm)) continue;
    const parts = d.children?.length ? d.children.map(classifyVolume) : d.fstype || mountsOf(d).length ? [classifyVolume({ ...d, children: [] })] : [];
    const system = parts.some((p) => p.system) || mountsOf(d).some(isSystemMount);
    out.push({
      name: d.name,
      path: d.path || `/dev/${d.name}`,
      size: num(d.size),
      model: [d.vendor, d.model].map((x) => String(x || '').trim()).filter(Boolean).join(' ') || null,
      serial: d.serial || null,
      tran: d.tran || null,
      kind: kindOf(d),
      removable: bool(d.rm),
      readOnly: bool(d.ro),
      system,
      // disque sans table de partitions ni système de fichiers : à formater en entier
      blank: !d.children?.length && !d.fstype && !mountsOf(d).length,
      wholeDiskFs: !d.children?.length && Boolean(d.fstype),
      canFormat: !system && !bool(d.ro) && !empty,
      // capacité nulle : le disque répond mais rien n'y est utilisable
      noCapacity: empty,
      partitions: parts,
    });
  }
  return out;
}

// Volume (disque ou partition) désigné par son chemin /dev/…, avec le disque qui le contient
export function findVolume(disks, devicePath) {
  for (const disk of disks) {
    if (disk.path === devicePath) return { disk, volume: null };
    const volume = disk.partitions.find((p) => p.path === devicePath);
    if (volume) return { disk, volume };
  }
  return null;
}

// Nom de montage sûr : lettres, chiffres, tiret, souligné (16 caractères)
export function cleanLabel(label) {
  const clean = String(label || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 16);
  return clean || 'donnees';
}

// ---- Disques que lsblk ne montre pas ------------------------------------------------------------------------------
// Lus dans /sys (sans privilèges). ASTRA_SYSFS : autre racine (tests).
//  - « rst » : contrôleur SATA Intel en mode RAID (Intel RST / Optane) qui cache des SSD NVMe à Linux (le noyau les
//    compte dans remapped_nvme ; sans ce fichier, noyau ancien : « rst-maybe ») ;
//  - « no-namespace » : SSD NVMe qui répond mais n'a aucun espace de stockage (namespace), par exemple après une
//    réinitialisation : aucun /dev/nvmeXnY ;
//  - « no-driver » : contrôleur NVMe (ou Intel VMD) sans pilote chargé : ses disques sont invisibles.
const sysRoot = () => process.env.ASTRA_SYSFS || '/sys';
const readSys = (file) => readFile(file, 'utf8').then((v) => v.trim(), () => null);
const INTEL = '0x8086';

export async function hiddenDisks() {
  const out = [];
  const sys = sysRoot();
  // SSD NVMe sans espace de stockage
  const nvmeDir = path.join(sys, 'class', 'nvme');
  for (const ctrl of (await readdir(nvmeDir).catch(() => [])).filter((n) => /^nvme\d+$/.test(n)).sort()) {
    const dir = path.join(nvmeDir, ctrl);
    const entries = await readdir(dir).catch(() => []);
    if (entries.some((e) => /^nvme\d+(c\d+)?n\d+$/.test(e))) continue;
    const [model, serial, state] = await Promise.all(['model', 'serial', 'state'].map((f) => readSys(path.join(dir, f))));
    out.push({ reason: 'no-namespace', name: ctrl, path: `/dev/${ctrl}`, kind: 'nvme', model: model || null, serial: serial || null, state: state || null });
  }
  // contrôleurs PCI : mode RAID Intel (RST), NVMe ou VMD sans pilote
  const pciDir = path.join(sys, 'bus', 'pci', 'devices');
  for (const addr of (await readdir(pciDir).catch(() => [])).sort()) {
    const dir = path.join(pciDir, addr);
    const [cls, vendor] = await Promise.all([readSys(path.join(dir, 'class')), readSys(path.join(dir, 'vendor'))]);
    if (!cls) continue;
    const driver = await readlink(path.join(dir, 'driver')).then((l) => path.basename(l), () => null);
    const raid = cls.startsWith('0x0104');
    if (driver === 'ahci') {
      const remapped = await readSys(path.join(dir, 'remapped_nvme'));
      if (remapped !== null && Number(remapped) > 0) out.push({ reason: 'rst', pci: addr, count: Number(remapped) });
      else if (remapped === null && raid && vendor === INTEL) out.push({ reason: 'rst-maybe', pci: addr });
    } else if (!driver && (cls.startsWith('0x0108') || (raid && vendor === INTEL))) {
      out.push({ reason: 'no-driver', pci: addr, nvme: cls.startsWith('0x0108') });
    }
  }
  return out;
}
