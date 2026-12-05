import path from 'node:path';
import { constants, existsSync } from 'node:fs';
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';
import { HttpError } from '../http/util.js';
import { ASTRA_DIR, cleanLabel, classifyDisks, findVolume, hiddenDisks, readLsblk } from '../disks.js';

// Disques de la machine (onglet Stockage) : liste, formatage et montage. Le formatage et le montage demandent les
// droits root : le panel écrit une demande (data/disk-request), que l'outil root deploy/disk.mjs vérifie et exécute
// (astrapanel-disk.path / .service, installés par install.sh), puis il suit son avancement (data/disk-status.json).
const allowLoop = () => process.env.ASTRA_DISK_ALLOW_LOOP === '1';
const helperInstalled = () => process.env.ASTRA_DISK_HELPER === '1' || existsSync('/etc/systemd/system/astrapanel-disk.path');
const STUCK_AFTER = 20_000;

export async function listDisks() {
  return classifyDisks(await readLsblk(), { allowLoop: allowLoop() });
}

// Emplacements utilisables pour les dossiers des applications : le disque principal (dossier de données du panel),
// et chaque disque de données monté dont le dossier « astrapanel » est accessible en écriture au panel
export async function appLocations(config, disks = null) {
  const out = [{ id: 'default', path: config.appsDir, label: 'Disque principal', detail: config.appsDir }];
  for (const disk of disks || (await listDisks().catch(() => []))) {
    for (const p of disk.partitions) {
      if (!p.mount || p.system || !['mounted'].includes(p.state)) continue;
      const dir = path.join(p.mount, ASTRA_DIR);
      if (!(await access(dir, constants.W_OK).then(() => true, () => false))) continue;
      out.push({
        id: p.uuid || p.path,
        path: path.join(dir, 'apps'),
        label: p.label || disk.model || p.name,
        detail: `${p.mount} · ${disk.model || disk.name}`,
        free: p.free,
        total: p.total,
      });
    }
  }
  return out;
}

// Opérations du service root (formatage, montage) : demande, suivi, et remontage automatique d'un disque rebranché
const fstabPath = () => process.env.ASTRA_FSTAB || '/etc/fstab';
export function diskJobs(config) {
  const requestFile = path.join(config.dataDir, 'disk-request');
  const statusFile = path.join(config.dataDir, 'disk-status.json');

  async function job() {
    const status = JSON.parse(await readFile(statusFile, 'utf8').catch(() => 'null'));
    if (!status) return null;
    // demande déposée mais jamais prise en charge : le service root n'est pas installé ou ne répond pas
    if (status.state === 'pending' && Date.now() - status.at > STUCK_AFTER && existsSync(requestFile)) {
      return { ...status, state: 'error', message: 'Le service de gestion des disques ne répond pas : mettez à jour le panel (sudo astrapanel-update), puis recommencez.' };
    }
    return status;
  }

  async function submit(request) {
    const current = await job();
    if (current && (current.state === 'pending' || current.state === 'running') && Date.now() - current.at < 30 * 60_000) {
      throw new HttpError(409, 'Une opération sur un disque est déjà en cours');
    }
    if (!helperInstalled()) throw new HttpError(503, 'Le service de gestion des disques n’est pas installé : mettez à jour le panel (sudo astrapanel-update), puis recommencez.');
    const id = crypto.randomBytes(6).toString('hex');
    const status = { id, action: request.action, device: request.device, state: 'pending', step: 'En attente du service de gestion des disques', at: Date.now() };
    await writeFile(`${statusFile}.tmp`, JSON.stringify(status));
    await rename(`${statusFile}.tmp`, statusFile);
    await writeFile(`${requestFile}.tmp`, JSON.stringify({ id, ...request, at: Date.now() }), { mode: 0o600 });
    await rename(`${requestFile}.tmp`, requestFile);
    return status;
  }

  // Disque d'applications absent (débranché) : s'il est de nouveau là (même UUID que dans /etc/fstab, pas monté), le
  // service root le remonte au même endroit. Une tentative par minute au plus.
  const lastTry = new Map();
  async function remount(root) {
    if (!helperInstalled() || Date.now() - (lastTry.get(root) || 0) < 60_000) return false;
    lastTry.set(root, Date.now());
    const fstab = await readFile(fstabPath(), 'utf8').catch(() => '');
    const line = fstab.split('\n').map((l) => l.trim().split(/\s+/)).find(([spec, mnt]) => mnt === root && /^UUID=/.test(spec || ''));
    const uuid = line?.[0].slice(5);
    if (!uuid) return false;
    const volume = (await listDisks().catch(() => [])).flatMap((d) => d.partitions).find((p) => p.uuid === uuid);
    if (!volume || volume.mounts.length || !volume.canMount) return false;
    const current = await job();
    if (current && (current.state === 'pending' || current.state === 'running')) return false;
    await submit({ action: 'mount', device: volume.path, label: cleanLabel(path.basename(root)) });
    return true;
  }

  return { job, submit, remount, statusFile };
}

export function diskRoutes(router, { config, apps, diskJobs: jobs = diskJobs(config) }) {
  const admin = { admin: true };
  const { job, submit, statusFile } = jobs;

  // Partition qui contient le dossier de chaque application : le point de montage le plus précis
  // (une application dans data/apps est sur la partition de « / » ; une autre sur /mnt/astrapanel/… sur ce disque)
  function placeApps(disks) {
    const mounts = disks.flatMap((d) => d.partitions.flatMap((p) => p.mounts.filter((m) => m.startsWith('/')).map((m) => ({ m, p }))));
    const where = new Map();
    for (const a of apps.apps) {
      const dir = apps.dir(a);
      const best = mounts.filter(({ m }) => m === '/' || dir === m || dir.startsWith(`${m}/`)).sort((x, y) => y.m.length - x.m.length)[0];
      if (!best) continue;
      if (!where.has(best.p.path)) where.set(best.p.path, []);
      where.get(best.p.path).push({ id: a.id, name: a.name, type: a.type });
    }
    return where;
  }

  async function target(device) {
    if (typeof device !== 'string' || !/^\/dev\/[A-Za-z0-9]+$/.test(device)) throw new HttpError(400, 'Disque invalide');
    const found = findVolume(await listDisks(), device);
    if (!found) throw new HttpError(404, 'Disque introuvable (débranché ?)');
    return found;
  }

  router.get(
    '/api/disks',
    async () => {
      const disks = await listDisks();
      const locations = await appLocations(config, disks);
      // partitions prêtes pour AstraPanel : leur dossier « astrapanel » est accessible en écriture
      const ready = new Set(locations.filter((l) => l.id !== 'default').map((l) => path.dirname(path.dirname(l.path))));
      const where = placeApps(disks);
      return {
        disks: disks.map((d) => ({ ...d, partitions: d.partitions.map((p) => ({ ...p, ready: ready.has(p.mount), apps: where.get(p.path) || [] })) })),
        // disques branchés que Linux ne voit pas (ou sans espace de stockage) : mode RAID du BIOS, NVMe vide…
        hidden: await hiddenDisks(),
        locations,
        helper: helperInstalled(),
        job: await job(),
        dataDir: config.dataDir,
        appsDir: config.appsDir,
      };
    },
    admin,
  );

  router.get('/api/disks/job', async () => ({ job: await job() }), admin);

  router.post(
    '/api/disks/format',
    async (ctx) => {
      const { device, label, confirm } = await ctx.json();
      const { disk, volume } = await target(device);
      const name = (volume || disk).name;
      if (disk.system || !disk.canFormat || (volume && !volume.canFormat)) throw new HttpError(400, `${name} fait partie du disque système : il ne peut pas être formaté`);
      if (confirm !== name) throw new HttpError(400, `Tapez « ${name} » pour confirmer`);
      const where = placeApps(await listDisks());
      const busy = (volume ? [volume] : disk.partitions).flatMap((p) => where.get(p.path) || []);
      if (busy.length) throw new HttpError(409, `Ce disque contient le dossier de ${busy.map((a) => `« ${a.name} »`).join(', ')} : déplacez d’abord ces applications (Paramètres → Général)`);
      return { job: await submit({ action: 'format', device, label: cleanLabel(label) }) };
    },
    admin,
  );

  router.post(
    '/api/disks/mount',
    async (ctx) => {
      const { device, label } = await ctx.json();
      const { volume } = await target(device);
      if (!volume?.canMount) throw new HttpError(400, 'Seule une partition Linux (ext4, xfs, btrfs) peut être montée : formatez-la d’abord');
      return { job: await submit({ action: 'mount', device, label: cleanLabel(label || volume.label || volume.name) }) };
    },
    admin,
  );

  // Fin d'une opération : l'état « terminé » ou « échec » est effacé une fois lu par l'interface
  router.delete(
    '/api/disks/job',
    async () => {
      const current = await job();
      if (current && current.state !== 'pending' && current.state !== 'running') await rm(statusFile, { force: true });
      return { ok: true };
    },
    admin,
  );
}

