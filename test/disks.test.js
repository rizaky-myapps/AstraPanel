import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { classifyDisks, cleanLabel } from '../src/disks.js';
import { handle } from '../deploy/disk.mjs';
import { startTestPanel, waitFor } from './helpers.js';

// Machine type : carte SD système (/boot/firmware et /), SSD USB en NTFS, disque vierge, partition ext4 non montée,
// disque de données monté sous /mnt, LVM, mémoire d'échange
function machine(mnt = '/mnt') {
  return {
    blockdevices: [
      {
        name: 'mmcblk0', path: '/dev/mmcblk0', type: 'disk', size: 64e9, tran: null, rm: false, ro: false,
        children: [
          { name: 'mmcblk0p1', path: '/dev/mmcblk0p1', type: 'part', size: 5e8, fstype: 'vfat', label: 'bootfs', mountpoints: ['/boot/firmware'] },
          { name: 'mmcblk0p2', path: '/dev/mmcblk0p2', type: 'part', size: 63e9, fstype: 'ext4', label: 'rootfs', mountpoints: ['/'], fssize: 62e9, fsavail: 50e9, fsused: 12e9 },
        ],
      },
      {
        name: 'sda', path: '/dev/sda', type: 'disk', size: 500e9, tran: 'usb', vendor: 'Samsung', model: 'T7', rm: false, ro: false, rota: false,
        children: [{ name: 'sda1', path: '/dev/sda1', type: 'part', size: 500e9, fstype: 'ntfs', label: 'Sauvegardes', mountpoints: [null] }],
      },
      { name: 'sdb', path: '/dev/sdb', type: 'disk', size: 1e12, tran: 'sata', model: 'WD Blue', rota: true, children: [] },
      {
        name: 'sdc', path: '/dev/sdc', type: 'disk', size: 2e12, tran: 'usb', model: 'Elements',
        children: [
          { name: 'sdc1', path: '/dev/sdc1', type: 'part', size: 1e12, fstype: 'ext4', label: 'jeux', uuid: '1111-aaaa', mountpoints: [null] },
          { name: 'sdc2', path: '/dev/sdc2', type: 'part', size: 1e12, fstype: 'ext4', label: 'data', uuid: '2222-bbbb', mountpoints: [`${mnt}/data`], fssize: 1e12, fsavail: 9e11, fsused: 1e11 },
        ],
      },
      {
        name: 'sdd', path: '/dev/sdd', type: 'disk', size: 3e11,
        children: [{ name: 'sdd1', path: '/dev/sdd1', type: 'part', size: 3e11, fstype: 'LVM2_member', children: [{ name: 'vg-home', type: 'lvm', fstype: 'ext4', mountpoints: ['/home'] }] }],
      },
      { name: 'sde', path: '/dev/sde', type: 'disk', size: 8e9, children: [{ name: 'sde1', path: '/dev/sde1', type: 'part', size: 8e9, fstype: 'swap', mountpoints: ['[SWAP]'] }] },
      { name: 'zram0', path: '/dev/zram0', type: 'disk', size: 1e9, mountpoints: ['[SWAP]'] },
      { name: 'loop0', path: '/dev/loop0', type: 'loop', size: 1e8 },
    ],
  };
}

test('disques : système protégé, formats, états, nom de montage', () => {
  const disks = Object.fromEntries(classifyDisks(machine()).map((d) => [d.name, d]));
  assert.deepEqual(Object.keys(disks), ['mmcblk0', 'sda', 'sdb', 'sdc', 'sdd', 'sde']);
  assert.equal(disks.mmcblk0.system, true);
  assert.equal(disks.mmcblk0.canFormat, false);
  assert.equal(disks.mmcblk0.kind, 'sd');
  assert.deepEqual(disks.mmcblk0.partitions.map((p) => p.state), ['system', 'system']);
  assert.equal(disks.sda.kind, 'usb');
  assert.equal(disks.sda.model, 'Samsung T7');
  assert.equal(disks.sda.partitions[0].state, 'foreign');
  assert.equal(disks.sda.partitions[0].canFormat, true);
  assert.equal(disks.sdb.blank, true);
  assert.equal(disks.sdb.kind, 'hdd');
  assert.deepEqual(disks.sdc.partitions.map((p) => [p.state, p.canMount, p.mount]), [['unmounted', true, null], ['mounted', true, '/mnt/data']]);
  assert.equal(disks.sdd.system, true, 'LVM contenant /home');
  assert.equal(disks.sdd.partitions[0].state, 'system');
  assert.equal(disks.sde.system, true, 'mémoire d’échange');
  assert.equal(cleanLabel('Données jeux !'), 'Donnees-jeux');
  assert.equal(cleanLabel('../../etc'), 'etc');
  assert.equal(cleanLabel(''), 'donnees');
});

test('outil root : formatage (disque entier, partition), montage, refus', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'astra-disk-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const fstab = path.join(tmp, 'fstab');
  writeFileSync(fstab, '# fstab\nUUID=old-uuid /mnt/data ext4 defaults 0 2\nUUID=root / ext4 defaults 0 1\n');
  let tree = machine();
  const calls = [];
  const env = {
    fstab,
    mountRoot: path.join(tmp, 'astrapanel'),
    owner: { uid: process.getuid(), gid: process.getgid() },
    step: () => {},
    lsblk: async () => tree,
    exec: async (cmd, args, opts = {}) => {
      calls.push([cmd, ...args].join(' ') + (opts.input ? ` <<${JSON.stringify(opts.input)}` : ''));
      // sfdisk crée la partition sdb1
      if (cmd === 'sfdisk') tree = { blockdevices: tree.blockdevices.map((d) => (d.name === 'sdb' ? { ...d, children: [{ name: 'sdb1', path: '/dev/sdb1', type: 'part', size: 1e12 }] } : d)) };
      if (cmd === 'blkid') return { stdout: 'abcd-1234\n' };
      return { stdout: '' };
    },
  };

  // disque vierge : GPT + une partition + ext4 + fstab + montage + dossier du panel
  let r = await handle({ action: 'format', device: '/dev/sdb', label: 'Données' }, env);
  assert.equal(r.device, '/dev/sdb1');
  assert.equal(r.mount, path.join(tmp, 'astrapanel', 'Donnees'));
  assert.ok(existsSync(path.join(r.mount, 'astrapanel')));
  assert.deepEqual(
    calls.filter((c) => !c.startsWith('partx') && !c.startsWith('udevadm') && !c.startsWith('systemctl')),
    ['wipefs -a /dev/sdb', 'sfdisk --quiet /dev/sdb <<"label: gpt\\n,,L\\n"', 'mkfs.ext4 -F -q -m 1 -L Donnees /dev/sdb1', 'blkid -s UUID -o value /dev/sdb1', `mount -t ext4 /dev/sdb1 ${r.mount}`],
  );
  assert.match(readFileSync(fstab, 'utf8'), new RegExp(`UUID=abcd-1234 ${r.mount} ext4 defaults,nofail,x-systemd.device-timeout=10s 0 2`));
  assert.match(readFileSync(`${fstab}.avant-astrapanel`, 'utf8'), /UUID=old-uuid \/mnt\/data/, 'copie de l’ancien fstab');

  // partition montée sous /mnt : démontée, retirée de fstab, reformatée
  calls.length = 0;
  r = await handle({ action: 'format', device: '/dev/sdc2', label: 'data' }, env);
  assert.equal(calls[0], 'umount /mnt/data');
  assert.ok(!readFileSync(fstab, 'utf8').includes('/mnt/data '), 'ancienne ligne fstab retirée');
  assert.ok(readFileSync(fstab, 'utf8').includes('UUID=root / ext4'), 'les autres lignes restent');
  assert.equal(r.mount, path.join(tmp, 'astrapanel', 'data'));

  // monter une partition ext4 existante : rien n'est effacé
  calls.length = 0;
  r = await handle({ action: 'mount', device: '/dev/sdc1', label: 'jeux' }, env);
  assert.ok(!calls.some((c) => /wipefs|mkfs|sfdisk/.test(c)));
  assert.equal(r.mount, path.join(tmp, 'astrapanel', 'jeux'));

  // dossier « astrapanel » remplacé par un lien symbolique : refusé, la cible ne change pas de propriétaire
  const prepared = path.join(tmp, 'astrapanel', 'jeux');
  rmSync(path.join(prepared, 'astrapanel'), { recursive: true, force: true });
  const victim = path.join(tmp, 'victime');
  mkdirSync(victim, { mode: 0o700 });
  symlinkSync(victim, path.join(prepared, 'astrapanel'));
  const { handle: h2 } = await import('../deploy/disk.mjs');
  tree = machine(path.join(tmp, 'astrapanel').replace(/\/jeux$/, ''));
  process.env.ASTRA_DATA_MOUNT_ROOTS = `${tmp}/`;
  tree.blockdevices.find((d) => d.name === 'sdc').children[0].mountpoints = [prepared];
  await assert.rejects(h2({ action: 'mount', device: '/dev/sdc1' }, env), /n’est pas un dossier/);
  delete process.env.ASTRA_DATA_MOUNT_ROOTS;
  assert.equal(statSync(victim).mode & 0o777, 0o700);

  // refus : disque système, partition du disque système, LVM, mémoire d'échange, chemins douteux, NTFS à monter
  for (const [request, message] of [
    [{ action: 'format', device: '/dev/mmcblk0' }, /système/],
    [{ action: 'format', device: '/dev/mmcblk0p1' }, /système/],
    [{ action: 'format', device: '/dev/sdd1' }, /système/],
    [{ action: 'format', device: '/dev/sde' }, /système/],
    [{ action: 'format', device: '/dev/sda; rm -rf /' }, /Disque invalide/],
    [{ action: 'format', device: '/dev/../etc/passwd' }, /Disque invalide/],
    [{ action: 'format', device: '/dev/sdz' }, /introuvable/],
    [{ action: 'mount', device: '/dev/sda1' }, /ne peut pas être monté/],
    [{ action: 'delete', device: '/dev/sda1' }, /Action inconnue/],
  ]) {
    calls.length = 0;
    await assert.rejects(handle(request, env), message, JSON.stringify(request));
    assert.deepEqual(calls, [], `aucune commande pour ${JSON.stringify(request)}`);
  }
});

test('Stockage : liste, formatage demandé au service root, emplacement des applications, déplacement', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'astra-disks-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const mnt = path.join(tmp, 'mnt');
  mkdirSync(path.join(mnt, 'data', 'astrapanel'), { recursive: true });
  const lsblk = path.join(tmp, 'lsblk.json');
  writeFileSync(lsblk, JSON.stringify(machine(mnt)));
  const before = { ...process.env };
  Object.assign(process.env, { ASTRA_LSBLK_JSON: lsblk, ASTRA_DISK_HELPER: '1', ASTRA_DATA_MOUNT_ROOTS: `${mnt}/` });
  t.after(() => {
    for (const k of ['ASTRA_LSBLK_JSON', 'ASTRA_DISK_HELPER', 'ASTRA_DATA_MOUNT_ROOTS']) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  });
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();

  let res = await ctx.request('GET', '/api/disks');
  assert.equal(res.status, 200);
  const sdc = res.data.disks.find((d) => d.name === 'sdc');
  assert.equal(sdc.partitions[1].ready, true, 'dossier astrapanel accessible');
  assert.deepEqual(res.data.locations.map((l) => l.label), ['Disque principal', 'data']);
  const dataLoc = res.data.locations[1].path;
  assert.equal(dataLoc, path.join(mnt, 'data', 'astrapanel', 'apps'));

  // formatage : confirmation exacte, jamais le système, une opération à la fois, demande écrite pour le service root
  res = await ctx.request('POST', '/api/disks/format', { body: { device: '/dev/sda1', label: 'x', confirm: 'sda' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Tapez « sda1 »/);
  res = await ctx.request('POST', '/api/disks/format', { body: { device: '/dev/mmcblk0p2', confirm: 'mmcblk0p2' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /système/);
  res = await ctx.request('POST', '/api/disks/format', { body: { device: '/dev/sda1', label: 'Sauvegardes 2', confirm: 'sda1' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.job.state, 'pending');
  const request = JSON.parse(readFileSync(path.join(ctx.cfg.dataDir, 'disk-request'), 'utf8'));
  assert.deepEqual([request.action, request.device, request.label], ['format', '/dev/sda1', 'Sauvegardes-2']);
  assert.equal((await ctx.request('POST', '/api/disks/mount', { body: { device: '/dev/sdc1' } })).status, 409);
  // le service root a terminé
  writeFileSync(path.join(ctx.cfg.dataDir, 'disk-status.json'), JSON.stringify({ id: request.id, action: 'format', device: '/dev/sda1', state: 'done', mount: '/mnt/astrapanel/Sauvegardes-2', at: Date.now() }));
  assert.equal((await ctx.request('GET', '/api/disks/job')).data.job.state, 'done');
  await ctx.request('DELETE', '/api/disks/job');
  assert.equal((await ctx.request('GET', '/api/disks/job')).data.job, null);

  // emplacement des bots : sur le disque « data » ; un emplacement inconnu est refusé
  assert.equal((await ctx.request('PATCH', '/api/settings', { body: { appDirs: { bots: '/etc' } } })).status, 400);
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Ancien bot', type: 'bot', source: 'empty' } });
  const old = res.data.app;
  assert.equal(old.dir, path.join(ctx.cfg.appsDir, old.id));
  writeFileSync(path.join(old.dir, 'index.js'), 'console.log(1)');
  res = await ctx.request('PATCH', '/api/settings', { body: { appDirs: { bots: dataLoc } } });
  assert.equal(res.status, 200);
  assert.equal(res.data.settings.appDirs.bots, dataLoc);
  assert.ok(!('tunnel' in res.data.settings), 'pas de secret dans les réglages renvoyés');
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Nouveau bot', type: 'bot', source: 'empty' } });
  assert.equal(res.data.app.dir, path.join(dataLoc, res.data.app.id));
  assert.ok(existsSync(res.data.app.dir));

  // chaque application est rangée sur la partition qui contient son dossier (types : tags des disques)
  res = await ctx.request('GET', '/api/disks');
  const part = (disk, name) => res.data.disks.find((d) => d.name === disk).partitions.find((p) => p.name === name);
  assert.deepEqual(part('mmcblk0', 'mmcblk0p2').apps.map((a) => [a.name, a.type]), [['Ancien bot', 'bot']]);
  assert.deepEqual(part('sdc', 'sdc2').apps.map((a) => [a.name, a.type]), [['Nouveau bot', 'bot']]);

  // le disque contient maintenant une application : il ne peut plus être formaté
  res = await ctx.request('POST', '/api/disks/format', { body: { device: '/dev/sdc2', confirm: 'sdc2' } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /Nouveau bot/);

  // déplacement de l'ancien bot vers le disque « data », puis retour
  res = await ctx.request('POST', `/api/apps/${old.id}/move`, { body: { base: '/tmp' } });
  assert.equal(res.status, 400);
  res = await ctx.request('POST', `/api/apps/${old.id}/move`, { body: { base: dataLoc } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  await waitFor(() => !ctx.panel.apps.rt(old.id).busy);
  const moved = ctx.panel.apps.get(old.id);
  assert.equal(moved.base, dataLoc);
  assert.equal(readFileSync(path.join(dataLoc, old.id, 'index.js'), 'utf8'), 'console.log(1)');
  assert.ok(!existsSync(old.dir), 'ancien dossier supprimé');
  assert.ok(ctx.panel.apps.logsFor(old.id).lines.some((l) => l.m.includes('✔ Dossier déplacé')));
  await ctx.request('POST', `/api/apps/${old.id}/move`, { body: { base: null } });
  await waitFor(() => !ctx.panel.apps.rt(old.id).busy);
  assert.equal(ctx.panel.apps.get(old.id).base, undefined);
  assert.ok(existsSync(path.join(ctx.cfg.appsDir, old.id, 'index.js')));

  // réservé aux administrateurs
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse123', role: 'user' } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse123' } });
  assert.equal((await ctx.request('GET', '/api/disks')).status, 403);
  assert.equal((await ctx.request('POST', `/api/apps/${old.id}/move`, { body: { base: null } })).status, 403);
});
