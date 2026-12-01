#!/usr/bin/env node
// Formate ou monte un disque à la demande du panel (onglet Stockage). Lancé en root par astrapanel-disk.service,
// lui-même déclenché par astrapanel-disk.path quand le panel crée data/disk-request.
//
// La demande vient d'un fichier que le panel (sans privilèges) écrit : elle est donc vérifiée ici, entièrement, avec
// lsblk. Jamais de disque « système » (celui de /, /boot, /home…, ou de la mémoire d'échange) : seuls les disques
// de données (non montés, ou montés sous /mnt ou /media) peuvent être formatés.
//
// Formater : table GPT + une partition (disque entier) ou partition seule, système de fichiers ext4, montage
// permanent (/etc/fstab, par UUID, « nofail » : la machine démarre même sans le disque) dans /mnt/astrapanel/<nom>,
// puis un dossier « astrapanel » appartenant au panel à la racine du disque.
// Monter : même chose pour une partition Linux (ext4, xfs, btrfs) déjà formatée, sans rien effacer.
import { execFile } from 'node:child_process';
import { closeSync, constants, copyFileSync, existsSync, fchmodSync, fchownSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASTRA_DIR, ASTRA_MOUNT_ROOT, LINUX_FS, classifyDisks, cleanLabel, dataMountRoots, findVolume, readLsblk } from '../src/disks.js';

const DEVICE_RE = /^\/dev\/[A-Za-z0-9]+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class DiskError extends Error {}

export function runCommand(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: 30 * 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new DiskError(`${cmd} : ${(stderr || err.message).trim().split('\n').slice(-2).join(' ')}`));
      else resolve({ stdout });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

// /etc/fstab réécrit d'un coup (fichier temporaire puis renommage), après une copie de l'original la première fois
function writeFstab(file, text) {
  const backup = `${file}.avant-astrapanel`;
  if (!existsSync(backup) && existsSync(file)) copyFileSync(file, backup);
  const tmp = `${file}.astrapanel-tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { flag: 'wx', mode: 0o644 });
  renameSync(tmp, file);
}

// Lignes de /etc/fstab sans celles qui visent ce disque (UUID) ou ces points de montage
function fstabWithout(text, { uuids = [], mounts = [] }) {
  return text
    .split('\n')
    .filter((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return true;
      const [spec, mnt] = t.split(/\s+/);
      return !uuids.some((u) => u && (spec === `UUID=${u}` || spec === `/dev/disk/by-uuid/${u}`)) && !mounts.includes(mnt);
    })
    .join('\n')
    .replace(/\n*$/, '\n');
}

// Point de montage déjà inscrit dans /etc/fstab pour ce disque (UUID), dans /mnt/astrapanel, et libre (rien n'y est monté)
function knownMountPoint(fstab, uuid, root) {
  for (const line of fstab.split('\n')) {
    const [spec, mnt] = line.trim().split(/\s+/);
    if (spec !== `UUID=${uuid}` || !mnt || !mnt.startsWith(`${root}/`) || mnt.includes('..')) continue;
    try {
      const a = statSync(mnt);
      const b = statSync(path.dirname(mnt));
      if (a.dev !== b.dev) return null; // un autre disque y est monté
    } catch {
      // le dossier n'existe plus : il sera recréé
    }
    return mnt;
  }
  return null;
}

// Point de montage libre dans /mnt/astrapanel : <nom>, <nom>-2…
function freeMountPoint(root, label) {
  for (let i = 1; i < 100; i++) {
    const dir = path.join(root, i === 1 ? label : `${label}-${i}`);
    if (!existsSync(dir)) return dir;
    try {
      if (statSync(dir).isDirectory() && readdirSync(dir).length === 0) return dir;
    } catch {
      // inaccessible : suivant
    }
  }
  throw new DiskError('Aucun point de montage libre');
}

/**
 * Traite une demande { action: 'format' | 'mount', device: '/dev/sdb' | '/dev/sdb1', label }.
 * env : { exec(cmd, args, { input }), lsblk(), fstab, mountRoot, owner: { uid, gid }, step(text), allowLoop }
 * Retourne { device, uuid, mount, fstype }.
 */
export async function handle(request, env) {
  const { action, device } = request || {};
  if (action !== 'format' && action !== 'mount') throw new DiskError('Action inconnue');
  if (typeof device !== 'string' || !DEVICE_RE.test(device)) throw new DiskError('Disque invalide');
  const label = cleanLabel(request.label);
  const disks = classifyDisks(await env.lsblk(), { allowLoop: env.allowLoop });
  const found = findVolume(disks, device);
  if (!found) throw new DiskError(`${device} introuvable`);
  const { disk, volume } = found;

  if (action === 'format') {
    // disque système : ni le disque, ni aucune de ses partitions
    if (disk.system || !disk.canFormat || (volume && !volume.canFormat)) throw new DiskError(`${device} fait partie du disque système : il ne peut pas être formaté`);
  } else if (!volume?.canMount) {
    throw new DiskError(`${device} ne peut pas être monté (système de fichiers Linux attendu : ext4, xfs ou btrfs)`);
  }

  const targets = volume ? [volume] : disk.partitions;
  let fstab = readFileSync(env.fstab, 'utf8');

  if (action === 'format') {
    // 1. démonter ce qui est monté (sous /mnt ou /media uniquement, vérifié plus haut)
    for (const v of targets) {
      for (const m of v.mounts) {
        env.step(`Démontage de ${m}`);
        await env.exec('umount', [m]);
      }
    }
    fstab = fstabWithout(fstab, { uuids: targets.map((v) => v.uuid), mounts: targets.flatMap((v) => v.mounts) });
    writeFstab(env.fstab, fstab);

    // 2. disque entier : nouvelle table de partitions GPT avec une seule partition
    let part = device;
    if (!volume) {
      env.step('Effacement du disque');
      await env.exec('wipefs', ['-a', device]);
      env.step('Création de la partition');
      await env.exec('sfdisk', ['--quiet', device], { input: 'label: gpt\n,,L\n' });
      // le noyau relit la nouvelle table, puis udev crée /dev/…1 (sans udev, partx s'en charge)
      await env.exec('partx', ['-u', device]).catch(() => {});
      await env.exec('udevadm', ['settle']).catch(() => {});
      part = null;
      for (let i = 0; i < 20 && !part; i++) {
        const again = findVolume(classifyDisks(await env.lsblk(), { allowLoop: env.allowLoop }), device);
        part = again?.disk.partitions.find((p) => p.path !== device)?.path || null;
        if (!part) await sleep(500);
      }
      if (!part) throw new DiskError('La nouvelle partition n’apparaît pas : débranchez puis rebranchez le disque et recommencez');
    } else {
      await env.exec('wipefs', ['-a', device]);
    }

    // 3. système de fichiers ext4
    env.step('Formatage en ext4 (peut prendre quelques minutes)');
    await env.exec('mkfs.ext4', ['-F', '-q', '-m', '1', '-L', label, part]);
    return mountVolume({ device: part, fstype: 'ext4', label }, env);
  }

  // Monter : partition Linux existante (déjà montée sous /mnt ou /media : on garde ce montage)
  const already = volume.mounts.find((m) => dataMountRoots().some((root) => m.startsWith(root)));
  if (already) return prepare({ device, uuid: volume.uuid, mount: already, fstype: volume.fstype }, env);
  return mountVolume({ device, fstype: volume.fstype, label: cleanLabel(request.label || volume.label) }, env);
}

async function mountVolume({ device, fstype, label }, env) {
  if (!LINUX_FS.includes(fstype)) throw new DiskError(`Système de fichiers ${fstype} non pris en charge`);
  const uuid = String((await env.exec('blkid', ['-s', 'UUID', '-o', 'value', device])).stdout).trim();
  if (!/^[A-Za-z0-9-]{4,}$/.test(uuid)) throw new DiskError(`${device} : identifiant (UUID) introuvable`);
  env.step('Montage du disque');
  mkdirSync(env.mountRoot, { recursive: true });
  // disque déjà connu (rebranché) : remonté exactement au même endroit, pour que les applications le retrouvent,
  // même si son point de montage n'est plus vide (fichiers écrits pendant qu'il était débranché : cachés)
  const known = knownMountPoint(readFileSync(env.fstab, 'utf8'), uuid, env.mountRoot);
  const mount = known || freeMountPoint(env.mountRoot, label);
  mkdirSync(mount, { recursive: true });
  // montage permanent ; « nofail » : la machine démarre même si le disque est débranché
  const fstab = fstabWithout(readFileSync(env.fstab, 'utf8'), { uuids: [uuid], mounts: [mount] });
  writeFstab(env.fstab, `${fstab}UUID=${uuid} ${mount} ${fstype} defaults,nofail,x-systemd.device-timeout=10s 0 2\n`);
  await env.exec('systemctl', ['daemon-reload']).catch(() => {});
  await env.exec('mount', ['-t', fstype, device, mount]);
  return prepare({ device, uuid, mount, fstype }, env);
}

// Dossier du panel à la racine du disque, qui lui appartient
// (ouvert sans suivre de lien symbolique : jamais de changement de propriétaire sur un autre fichier)
function prepare(result, env) {
  env.step('Préparation du dossier du panel');
  const dir = path.join(result.mount, ASTRA_DIR);
  if (!existsSync(dir)) mkdirSync(dir, { mode: 0o750 });
  let fd;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch {
    throw new DiskError(`${dir} n’est pas un dossier`);
  }
  try {
    fchownSync(fd, env.owner.uid, env.owner.gid);
    fchmodSync(fd, 0o750);
  } finally {
    closeSync(fd);
  }
  return { ...result, dir };
}

// ---- Lancement par systemd ---------------------------------------------------------------------------
async function main() {
  const dataDir = process.env.ASTRA_DATA_DIR || '/opt/astrapanel/data';
  const requestFile = path.join(dataDir, 'disk-request');
  const statusFile = path.join(dataDir, 'disk-status.json');
  // le dossier data appartient au panel (et donc aux applications) : la demande est lue sans suivre de lien
  // symbolique, et l'état est écrit dans un fichier neuf (O_EXCL ne suit pas les liens), puis renommé
  let request = null;
  let fd;
  try {
    fd = openSync(requestFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    rmSync(requestFile, { force: true });
    return; // plus de demande (ou un lien symbolique : ignoré)
  }
  try {
    const info = fstatSync(fd);
    if (info.isFile() && info.size <= 4096) {
      const buf = Buffer.alloc(info.size);
      readSync(fd, buf, 0, info.size, 0);
      request = JSON.parse(buf.toString('utf8'));
    }
  } catch {
    // illisible : ignorée
  } finally {
    closeSync(fd);
  }
  rmSync(requestFile, { force: true });
  if (!request) return;
  const owner = statSync(dataDir);
  const write = (status) => {
    const tmp = `${statusFile}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, JSON.stringify({ id: String(request.id || ''), action: request.action, device: request.device, at: Date.now(), ...status }), { flag: 'wx', mode: 0o644 });
    renameSync(tmp, statusFile);
  };
  write({ state: 'running', step: 'Vérification du disque' });
  try {
    const result = await handle(request, {
      exec: runCommand,
      lsblk: readLsblk,
      fstab: '/etc/fstab',
      mountRoot: ASTRA_MOUNT_ROOT,
      owner: { uid: owner.uid, gid: owner.gid },
      step: (step) => {
        console.log(step);
        write({ state: 'running', step });
      },
    });
    console.log(`Terminé : ${result.device} monté dans ${result.mount}`);
    write({ state: 'done', step: 'Terminé', ...result });
  } catch (err) {
    console.error(`Échec : ${err.message}`);
    write({ state: 'error', step: 'Échec', message: err.message });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
