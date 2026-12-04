import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { startTestPanel } from './helpers.js';
import { ACCOUNT_DEFAULTS, accountPerms, cleanAccountPerms, fieldsPerms, routePerm } from '../src/perms.js';
import { forgeLaunch, forgeVersions, launchCommand, serverReady } from '../src/apps/minecraft.js';
import { cleanFivem, fivemLaunch, fivemSupported, writeServerCfg } from '../src/apps/fivem.js';
import { networkBytes } from '../src/system.js';

// le panel de test ne télécharge rien (serveurs de jeux) : sources injoignables
process.env.ASTRA_FIVEM_API = 'http://127.0.0.1:9/';
process.env.ASTRA_PAPER_API = 'http://127.0.0.1:9/';
process.env.ASTRA_ADOPTIUM_API = 'http://127.0.0.1:9/';

test('permissions : droits demandés par les routes, champs modifiés, comptes', () => {
  assert.equal(routePerm('GET', '/api/apps/:id/files'), 'files');
  assert.equal(routePerm('POST', '/api/apps/:id/files/upload'), 'files');
  assert.equal(routePerm('GET', '/api/apps/:id/logs/stream'), 'console');
  assert.equal(routePerm('POST', '/api/apps/:id/stdin'), 'console');
  assert.equal(routePerm('POST', '/api/apps/:id/restart'), 'control');
  assert.equal(routePerm('POST', '/api/apps/:id/tasks/:task'), 'deploy');
  assert.equal(routePerm('GET', '/api/apps/:id/metrics'), 'stats');
  assert.equal(routePerm('GET', '/api/apps/:id/ports'), null);
  assert.equal(routePerm('PATCH', '/api/apps/:id/ports'), 'settings');
  assert.equal(routePerm('GET', '/api/apps/:id/members'), null);
  assert.deepEqual(fieldsPerms({ env: {}, name: 'x', git: null }).sort(), ['deploy', 'env', 'settings']);
  // compte sans réglage : comme avant les permissions
  assert.deepEqual(accountPerms({ role: 'user' }), ACCOUNT_DEFAULTS);
  assert.ok(accountPerms({ role: 'admin' }).createTypes.includes('nas'));
  const p = cleanAccountPerms({ createTypes: ['bot'], maxApps: 2, remoteFiles: false }, {});
  assert.deepEqual(p.createTypes, ['bot']);
  assert.equal(p.maxApps, 2);
  assert.equal(p.remoteFiles, false);
  assert.throws(() => cleanAccountPerms({ createTypes: ['nas'] }), /invalides/);
  assert.throws(() => cleanAccountPerms({ maxServers: -1 }), /positif/);
});

test('Forge : versions, lancement (fichier d’arguments ou jar), serveur prêt', () => {
  const versions = forgeVersions({ '1.7.10-latest': '10.13.4.1614', '1.12.2-recommended': '14.23.5.2859', '1.12.2-latest': '14.23.5.2860', '1.20.1-latest': '47.4.0', '1.20.1-recommended': '47.3.0', 'bad-latest': 'x' });
  assert.deepEqual(versions, [
    { id: '1.12.2', forge: '14.23.5.2859', java: null },
    { id: '1.20.1', forge: '47.3.0', java: null },
  ]);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-forge-'));
  try {
    assert.equal(forgeLaunch(dir, '1.20.1', '47.3.0'), null);
    const args = 'libraries/net/minecraftforge/forge/1.20.1-47.3.0/unix_args.txt';
    mkdirSync(path.dirname(path.join(dir, args)), { recursive: true });
    writeFileSync(path.join(dir, args), '-p x');
    const launch = forgeLaunch(dir, '1.20.1', '47.3.0');
    assert.deepEqual(launch, { argsFile: args });
    assert.equal(serverReady(dir, { flavor: 'forge', launch }), true);
    const cmd = launchCommand('/opt/java', { ramMin: 1024, ramMax: 4096, cores: 0 }, { flavor: 'forge', launch });
    assert.ok(cmd.args.includes(`@${args}`) && cmd.args.includes('-Xmx4096M'));
    assert.equal(cmd.args.at(-1), 'nogui');
    // Forge ancien (1.12.2) : jar
    writeFileSync(path.join(dir, 'forge-1.12.2-14.23.5.2859.jar'), '');
    assert.deepEqual(forgeLaunch(dir, '1.12.2', '14.23.5.2859'), { jar: 'forge-1.12.2-14.23.5.2859.jar' });
    assert.ok(launchCommand('/opt/java', { ramMin: 512, ramMax: 512, cores: 0 }, { flavor: 'forge', launch: { jar: 'forge.jar' } }).args.join(' ').includes('-jar forge.jar nogui'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FiveM : réglages, server.cfg tenu par le panel, lancement txAdmin', async () => {
  assert.equal(cleanFivem({ mode: 'direct', licenseKey: 'cfxk_abcdefgh_123', maxClients: 64 }).maxClients, 64);
  assert.throws(() => cleanFivem({ mode: 'pterodactyl' }), /inconnu/);
  assert.throws(() => cleanFivem({ licenseKey: 'clé avec espaces' }), /licence/);
  assert.throws(() => cleanFivem({ hostname: 'a"; quit' }), /invalide/);
  assert.throws(() => cleanFivem({ maxClients: 5000 }), /2048/);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-fivem-'));
  try {
    const f = cleanFivem({ mode: 'direct', licenseKey: 'cfxk_abcdefgh_123', hostname: 'Ma ville' });
    await writeServerCfg(dir, 30120, f);
    let cfg = readFileSync(path.join(dir, 'server-data', 'server.cfg'), 'utf8');
    assert.match(cfg, /^endpoint_add_tcp "0\.0\.0\.0:30120"$/m);
    assert.match(cfg, /^sv_licenseKey "cfxk_abcdefgh_123"$/m);
    assert.match(cfg, /^ensure chat$/m);
    // modifié à la main, puis port changé : les lignes du panel sont remplacées, le reste est gardé
    writeFileSync(path.join(dir, 'server-data', 'server.cfg'), `${cfg}ensure ma-ressource\n`);
    await writeServerCfg(dir, 49200, { ...f, maxClients: 10 });
    cfg = readFileSync(path.join(dir, 'server-data', 'server.cfg'), 'utf8');
    assert.equal(cfg.match(/endpoint_add_tcp/g).length, 1);
    assert.match(cfg, /0\.0\.0\.0:49200/);
    assert.match(cfg, /^sv_maxclients 10$/m);
    assert.match(cfg, /^ensure ma-ressource$/m);
    const tx = fivemLaunch(dir, cleanFivem({ licenseKey: 'cfxk_abcdefgh_123' }), 30120, 30121);
    assert.equal(tx.env.TXHOST_TXA_PORT, '30121');
    assert.equal(tx.env.TXHOST_FXS_PORT, '30120');
    assert.equal(tx.env.TXHOST_DATA_PATH, path.join(dir, 'txData'));
    assert.equal(tx.env.TXHOST_DEFAULT_CFXKEY, 'cfxk_abcdefgh_123');
    assert.deepEqual(fivemLaunch(dir, f, 30120, 30121).args.slice(1), ['+exec', 'server.cfg']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trafic réseau : interfaces physiques seulement', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-net-'));
  const file = path.join(dir, 'dev');
  writeFileSync(
    file,
    [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0',
      '  eth0: 5000 50 0 0 0 0 0 0 7000 70 0 0 0 0 0 0',
      ' wlan0: 300 3 0 0 0 0 0 0 200 2 0 0 0 0 0 0',
      'veth12ab: 999 9 0 0 0 0 0 0 999 9 0 0 0 0 0 0',
      'docker0: 999 9 0 0 0 0 0 0 999 9 0 0 0 0 0 0',
    ].join('\n'),
  );
  assert.deepEqual(await networkBytes(file), { rx: 5300, tx: 7200 });
  assert.equal(await networkBytes(path.join(dir, 'absent')), null);
  rmSync(dir, { recursive: true, force: true });
});

test('serveurs de jeux : FiveM, 15 ports attitrés, ouverture dans la box, NAS, permissions', async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const panel = ctx.panel;

  // Minecraft : 15 ports attitrés juste après son port
  let res = await ctx.request('POST', '/api/apps', { body: { name: 'Survie', type: 'minecraft', port: 41000, mc: { eula: true }, start: false } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const mc = res.data.app;
  assert.equal(mc.extraPorts.length, 15);
  assert.deepEqual([mc.extraPorts[0].port, mc.extraPorts[14].port], [41001, 41015]);
  assert.ok(mc.extraPorts.every((x) => x.open === false && x.proto === 'tcp'));
  assert.equal(mc.access.perms.console, true);
  // un autre serveur ne peut pas prendre un port attitré
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Autre', type: 'minecraft', port: 41005, mc: { eula: true }, start: false } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /Survie/);

  if (fivemSupported()) {
    res = await ctx.request('POST', '/api/apps', { body: { name: 'Ville RP', type: 'fivem', port: 42000, fivem: { mode: 'txadmin' }, start: false } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const fx = res.data.app;
    assert.equal(fx.extraPorts[0].label, 'txAdmin (interface web)');
    // le jeu passe en TCP et en UDP ; les ports attitrés restent fermés tant qu'ils ne sont pas cochés
    const desired = panel.ports.desired();
    assert.deepEqual(desired.find((e) => e.key === `app:${fx.id}`).mappings.map((m) => m.proto), ['tcp', 'udp']);
    assert.equal(desired.filter((e) => e.kind === 'extra' && e.appId === fx.id).length, 15);
    assert.ok(desired.filter((e) => e.kind === 'extra').every((e) => !e.open));
    // sans clé de licence, le mode server.cfg est refusé
    assert.equal((await ctx.request('PATCH', `/api/apps/${fx.id}`, { body: { fivem: { mode: 'direct' } } })).status, 400);
  }

  // onglet Ports : description et protocole, puis ouverture dans la box (administrateur)
  res = await ctx.request('PATCH', `/api/apps/${mc.id}/ports`, { body: { ports: [{ port: 41002, label: 'Chat vocal', proto: 'both' }] } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.app.extraPorts[1], { port: 41002, label: 'Chat vocal', proto: 'both', open: false, web: '' });
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports`, { body: { ports: [{ port: 50000, label: 'x' }] } })).status, 400);
  res = await ctx.request('PATCH', '/api/ports/extra', { body: { appId: mc.id, port: 41002, open: true } });
  assert.equal(res.status, 200);
  const voice = panel.ports.desired().find((e) => e.key === `extra:${mc.id}:41002`);
  assert.equal(voice.open, true);
  assert.deepEqual(voice.mappings.map((m) => m.proto), ['tcp', 'udp']);
  assert.equal((await ctx.request('GET', `/api/apps/${mc.id}/ports`)).data.extraPorts[1].label, 'Chat vocal');
  assert.ok(panel.audit.entries.some((e) => e.label === 'Port d’un serveur ouvert (débloqué)'));

  // NAS : pas de processus ni de déploiement ; statistiques de stockage
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'Photos', type: 'nas' } })).status, 400); // taille maximale obligatoire
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Photos', type: 'nas', quotaGb: 1 } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const nas = res.data.app;
  assert.equal(nas.port, null);
  assert.equal(nas.access.perms.console, false);
  assert.equal(nas.access.perms.files, true);
  writeFileSync(path.join(nas.dir, 'photo.jpg'), 'x'.repeat(5000));
  assert.equal((await ctx.request('POST', `/api/apps/${nas.id}/start`)).status, 400);
  assert.equal((await ctx.request('POST', `/api/apps/${nas.id}/tasks/deploy`, { body: {} })).status, 400);
  res = await ctx.request('GET', `/api/apps/${nas.id}/storage-stats`);
  assert.equal(res.status, 200);
  assert.ok(res.data.size >= 5000);
  assert.equal(res.data.files, 1);
  assert.ok(res.data.disk.total > 0);
  // en direct : un fichier ajouté est compté à la mesure suivante ; l'historique horaire n'en reçoit pas un point de plus
  writeFileSync(path.join(nas.dir, 'video.mp4'), 'y'.repeat(20000));
  res = await ctx.request('GET', `/api/apps/${nas.id}/storage-stats?live=1`);
  assert.equal(res.data.files, 1); // dernière mesure trop récente : valeur connue
  panel.nasStats.data[nas.id].at -= 10_000;
  res = await ctx.request('GET', `/api/apps/${nas.id}/storage-stats?live=1`);
  assert.equal(res.data.files, 2);
  assert.ok(res.data.size >= 25000);
  assert.equal(res.data.history.length, 1);
  assert.equal(res.data.recent.length, 2);
  assert.ok(res.data.now >= res.data.at);

  // compte limité : bots seulement, une application, pas de NAS
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });
  const bob = panel.store.data.users.find((u) => u.username === 'bob');
  res = await ctx.request('PATCH', `/api/users/${bob.id}`, { body: { perms: { createTypes: ['bot'], maxApps: 1, systemStats: false } } });
  assert.deepEqual(res.data.perms.createTypes, ['bot']);
  // bob membre de « Survie » sans la console ni les fichiers
  await ctx.request('POST', `/api/apps/${mc.id}/members`, { body: { userId: bob.id } });
  res = await ctx.request('PATCH', `/api/apps/${mc.id}/members/${bob.id}`, { body: { perms: { console: false, files: false } } });
  assert.equal(res.data.members[0].perms.console, false);
  assert.equal(res.data.members[0].perms.control, true);

  const adminCookie = ctx.getCookie();
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'Site', type: 'static', source: 'empty' } })).status, 403);
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'NAS', type: 'nas' } })).status, 403);
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'Bot', type: 'bot', source: 'empty' } })).status, 200);
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Bot 2', type: 'bot', source: 'empty' } });
  assert.equal(res.status, 403);
  assert.match(res.data.error, /1 application au maximum/);
  assert.equal((await ctx.request('GET', `/api/apps/${mc.id}/files?path=`)).status, 403);
  assert.equal((await ctx.request('GET', `/api/apps/${mc.id}/logs/download`)).status, 403);
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}`, { body: { env: { A: '1' } } })).status, 200);
  assert.equal((await ctx.request('GET', '/api/system/metrics?range=1h')).status, 403);
  // ses droits sur l'application sont envoyés à l'interface (onglets masqués)
  const seen = (await ctx.request('GET', '/api/apps')).data.find((a) => a.id === mc.id);
  assert.equal(seen.access.perms.files, false);
  assert.equal(seen.access.manage, false);
  assert.equal(seen.memberPerms, undefined);
  // suppression : réservée sans le droit « supprimer ses applications »
  const mine = (await ctx.request('GET', '/api/apps')).data.find((a) => a.name === 'Bot');
  assert.equal((await ctx.request('DELETE', `/api/apps/${mine.id}`)).status, 403);
  ctx.setCookie(adminCookie);
  await ctx.request('PATCH', `/api/users/${bob.id}`, { body: { perms: { deleteOwn: true } } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  assert.equal((await ctx.request('DELETE', `/api/apps/${mine.id}`)).status, 200);
});

test('domaines : sous-domaine web par défaut, deux niveaux, propriétaire', async () => {
  const { webHostFor, deepSubdomain, domainOwner } = await import('../src/domains.js');
  assert.equal(webHostFor('txadmin', 'rp.astra.fr'), 'txadmin-rp.astra.fr');
  assert.equal(webHostFor('txadmin', 'astra.fr'), 'txadmin.astra.fr');
  assert.equal(webHostFor('txadmin', 'rp.astra.co.uk', 'astra.co.uk'), 'txadmin-rp.astra.co.uk');
  assert.equal(deepSubdomain('txadmin.rp.astra.fr'), true);
  assert.equal(deepSubdomain('txadmin-rp.astra.fr'), false);
  const store = { data: { settings: { panelDomain: 'panel.astra.fr', sftp: { domain: 'sftp.astra.fr' } }, apps: [{ id: 'a', name: 'RP', domains: ['rp.astra.fr'], extraPorts: [{ port: 30121, web: 'txadmin-rp.astra.fr' }] }] } };
  assert.equal(domainOwner(store, 'txadmin-rp.astra.fr').kind, 'web');
  assert.equal(domainOwner(store, 'rp.astra.fr', 'a'), null);
  assert.equal(domainOwner(store, 'panel.astra.fr').kind, 'panel');
  assert.equal(domainOwner(store, 'libre.astra.fr'), null);
});

test('SFTP : taille maximale d’un NAS', async () => {
  const { sftpSession } = await import('../src/sftp/sftp.js');
  const { Reader, Writer } = await import('../src/sftp/ssh.js');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-sftp-quota-'));
  try {
    let left = 10;
    let added = 0;
    const replies = [];
    let buf = Buffer.alloc(0);
    const session = sftpSession(dir, {
      send(data) {
        buf = Buffer.concat([buf, data]);
        while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
          replies.push(buf.subarray(4, 4 + buf.readUInt32BE(0)));
          buf = buf.subarray(4 + buf.readUInt32BE(0));
        }
      },
    }, { quota: { left: async () => left, add: (n) => { added += n; left -= n; } } });
    let id = 0;
    const call = async (type, fill) => {
      const w = new Writer().byte(type);
      if (type !== 1) w.uint32(++id);
      fill?.(w);
      const body = w.toBuffer();
      await session.onData(Buffer.concat([new Writer().uint32(body.length).toBuffer(), body]));
      const r = new Reader(replies.shift());
      const t = r.byte();
      if (t !== 2) r.uint32();
      return t === 101 ? { status: r.uint32(), message: r.text() } : t === 102 ? { handle: r.text() } : { type: t };
    };
    await call(1, (w) => w.uint32(3));
    const { handle } = await call(3, (w) => w.string('f.bin').uint32(2 | 8 | 16).uint32(0)); // écriture, création, vidage
    assert.equal((await call(6, (w) => w.string(handle).uint64(0n).string(Buffer.alloc(8, 1)))).status, 0);
    // réécrire le début ne prend pas de place ; dépasser la place restante est refusé
    assert.equal((await call(6, (w) => w.string(handle).uint64(0n).string(Buffer.alloc(8, 2)))).status, 0);
    const over = await call(6, (w) => w.string(handle).uint64(8n).string(Buffer.alloc(5, 3)));
    assert.equal(over.status, 4);
    assert.match(over.message, /plein/);
    assert.equal(added, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('domaine obligatoire, disponibilité, interrupteurs des ports, blocage, sous-domaine web, taille d’un NAS', async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const panel = ctx.panel;
  const adminCookie = ctx.getCookie();
  let res;

  // disponibilité : libre, pris par une autre application, invalide
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Blog', type: 'static', source: 'empty', domains: 'blog.astra.fr' } });
  const blog = res.data.app;
  assert.equal((await ctx.request('GET', '/api/domains/check?name=libre.astra.fr')).data.status, 'ok');
  res = await ctx.request('GET', '/api/domains/check?name=blog.astra.fr');
  assert.equal(res.data.status, 'taken');
  assert.match(res.data.message, /Blog/);
  assert.equal((await ctx.request('GET', `/api/domains/check?name=blog.astra.fr&app=${blog.id}`)).data.status, 'ok'); // le sien
  assert.equal((await ctx.request('GET', '/api/domains/check?name=pas un domaine')).data.status, 'invalid');
  assert.equal((await ctx.request('GET', '/api/domains/check?name=txadmin.rp.astra.fr&kind=http')).data.status, 'deep');
  assert.equal((await ctx.request('GET', '/api/domains/check?name=txadmin.rp.astra.fr&kind=dns')).data.status, 'ok');

  // FiveM : txAdmin publié par le tunnel sur un sous-domaine web qui suit le domaine du serveur
  let fx = null;
  if (fivemSupported()) {
    res = await ctx.request('POST', '/api/apps', { body: { name: 'RP', type: 'fivem', port: 43000, domains: 'rp.astra.fr', start: false } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    fx = res.data.app;
    assert.equal(fx.extraPorts[0].web, 'txadmin-rp.astra.fr');
    let route = panel.tunnel.desiredRoutes().find((r) => r.hostname === 'txadmin-rp.astra.fr');
    assert.equal(route.service, `http://localhost:${fx.extraPorts[0].port}`);
    assert.equal(route.kind, 'http');
    assert.equal((await ctx.request('GET', '/api/domains/check?name=txadmin-rp.astra.fr')).data.status, 'taken');
    // nouveau domaine : le sous-domaine automatique suit
    res = await ctx.request('PATCH', `/api/apps/${fx.id}`, { body: { domains: 'ville.astra.fr' } });
    assert.equal(res.data.app.extraPorts[0].web, 'txadmin-ville.astra.fr');
    // choisi à la main : gardé ; déjà pris : refusé
    res = await ctx.request('PATCH', `/api/apps/${fx.id}/ports`, { body: { ports: [{ port: fx.extraPorts[0].port, web: 'admin-rp.astra.fr' }] } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.app.extraPorts[0].web, 'admin-rp.astra.fr');
    assert.equal((await ctx.request('PATCH', `/api/apps/${fx.id}/ports`, { body: { ports: [{ port: fx.extraPorts[1].port, web: 'blog.astra.fr' }] } })).status, 409);
    res = await ctx.request('PATCH', `/api/apps/${fx.id}`, { body: { domains: 'rp2.astra.fr' } });
    assert.equal(res.data.app.extraPorts[0].web, 'admin-rp.astra.fr');
    route = panel.tunnel.desiredRoutes().find((r) => r.hostname === 'admin-rp.astra.fr');
    assert.ok(route);
  }

  // ports : l'utilisateur ouvre et ferme ; un administrateur ferme de force ; l'utilisateur ne peut plus rouvrir
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Survie', type: 'minecraft', port: 44000, mc: { eula: true }, start: false } });
  const mc = res.data.app;
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });
  const bob = panel.store.data.users.find((u) => u.username === 'bob');
  await ctx.request('POST', `/api/apps/${mc.id}/members`, { body: { userId: bob.id } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  const extra = mc.extraPorts[2].port;
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports/open`, { body: { port: extra, open: true } })).status, 200);
  assert.equal(panel.ports.desired().find((e) => e.key === `extra:${mc.id}:${extra}`).open, true);
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports/open`, { body: { port: mc.port, open: false } })).status, 200);
  assert.equal(panel.ports.desired().find((e) => e.key === `app:${mc.id}`).open, false);
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports/open`, { body: { port: mc.port, open: true } })).status, 200);
  ctx.setCookie(adminCookie);
  assert.equal((await ctx.request('PATCH', '/api/ports/extra', { body: { appId: mc.id, port: extra, open: false } })).status, 200);
  assert.equal((await ctx.request('PATCH', '/api/ports/extra', { body: { appId: mc.id, port: mc.port, open: false } })).status, 200);
  const entry = panel.ports.desired().find((e) => e.key === `extra:${mc.id}:${extra}`);
  assert.equal(entry.open, false);
  assert.equal(entry.blocked, true);
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  for (const port of [extra, mc.port]) {
    res = await ctx.request('PATCH', `/api/apps/${mc.id}/ports/open`, { body: { port, open: true } });
    assert.equal(res.status, 403, `port ${port}`);
    assert.match(res.data.error, /administrateur/);
  }
  res = await ctx.request('GET', `/api/apps/${mc.id}/ports`);
  assert.equal(res.data.main.blocked, true);
  assert.equal(res.data.extraPorts[2].blocked, true);
  ctx.setCookie(adminCookie);
  await ctx.request('PATCH', '/api/ports/extra', { body: { appId: mc.id, port: extra, open: true } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports/open`, { body: { port: extra, open: false } })).status, 200);
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports/open`, { body: { port: extra, open: true } })).status, 200);

  // domaine obligatoire pour bob : création sans domaine refusée, dernier domaine impossible à retirer
  ctx.setCookie(adminCookie);
  await ctx.request('PATCH', `/api/users/${bob.id}`, { body: { perms: { requireDomain: true } } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Site', type: 'static', source: 'empty' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /domaine/);
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'Bot', type: 'bot', source: 'empty' } })).status, 200); // un bot n'a pas de domaine
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Site', type: 'static', source: 'empty', domains: 'bob.astra.fr' } });
  assert.equal(res.status, 200);
  assert.equal((await ctx.request('PATCH', `/api/apps/${res.data.app.id}`, { body: { domains: '' } })).status, 400);
  // le nom d'une application inaccessible n'est pas révélé
  assert.match((await ctx.request('GET', '/api/domains/check?name=blog.astra.fr')).data.message, /une autre application/);

  // NAS : taille maximale à la création (dans la place libre), envois refusés au-delà, données supprimées avec lui
  ctx.setCookie(adminCookie);
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'Gros', type: 'nas', quotaGb: 10_000_000 } })).status, 400);
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Coffre', type: 'nas', quotaGb: 1 } });
  const nas = res.data.app;
  assert.equal(nas.quota, 1024 ** 3);
  // non modifiable ensuite
  await ctx.request('PATCH', `/api/apps/${nas.id}`, { body: { quota: 5, quotaGb: 5, name: 'Coffre' } });
  assert.equal(panel.store.data.apps.find((a) => a.id === nas.id).quota, 1024 ** 3);
  // presque plein : il reste 100 octets
  const app = panel.store.data.apps.find((a) => a.id === nas.id);
  panel.apps.usage.set(nas.id, { at: Date.now(), bytes: 1024 ** 3 - 100 });
  res = await ctx.request('POST', `/api/apps/${nas.id}/files/upload?path=&name=gros.bin`, { raw: Buffer.alloc(500), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(res.status, 507);
  assert.match(res.data.error, /plein/);
  res = await ctx.request('POST', `/api/apps/${nas.id}/files/upload?path=&name=petit.bin`, { raw: Buffer.alloc(50), headers: { 'Content-Type': 'application/octet-stream' } });
  assert.equal(res.status, 200);
  assert.equal((await ctx.request('PUT', `/api/apps/${nas.id}/files/content`, { body: { path: 'note.txt', content: 'x'.repeat(200) } })).status, 507);
  // lecteur réseau : même limite
  const dav = await fetch(`${ctx.base}/dav/${nas.id}/gros-dav.bin`, { method: 'PUT', headers: { Authorization: `Basic ${Buffer.from('admin:motdepasse123').toString('base64')}` }, body: Buffer.alloc(500) });
  assert.equal(dav.status, 507);
  assert.equal(panel.apps.quotaLeft(app) instanceof Promise, true);
  assert.ok((await panel.apps.quotaLeft(app)) <= 50);
  const dir = app && panel.apps.dir(app);
  assert.equal((await ctx.request('DELETE', `/api/apps/${nas.id}`)).status, 200);
  assert.equal((await import('node:fs')).existsSync(dir), false);
});

test('cœurs maximum par serveur pour un compte', async (t) => {
  const { machineCores } = await import('../src/apps/minecraft.js');
  if (machineCores() < 2) return t.skip('un seul cœur sur cette machine');
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const adminCookie = ctx.getCookie();
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });
  const bob = ctx.panel.store.data.users.find((u) => u.username === 'bob');
  let res = await ctx.request('PATCH', `/api/users/${bob.id}`, { body: { perms: { maxServerCores: 1 } } });
  assert.equal(res.data.perms.maxServerCores, 1);
  assert.equal((await ctx.request('PATCH', `/api/users/${bob.id}`, { body: { perms: { maxServerCores: -2 } } })).status, 400);

  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  const mc = (cores) => ({ eula: true, ramMin: 512, ramMax: 1024, ...(cores === undefined ? {} : { cores }) });
  // « Tous » ou plus que la limite : refusés
  res = await ctx.request('POST', '/api/apps', { body: { name: 'A', type: 'minecraft', port: 45000, mc: mc(0), start: false } });
  assert.equal(res.status, 403);
  assert.match(res.data.error, /Cœurs limités à 1/);
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'A', type: 'minecraft', port: 45000, mc: mc(2), start: false } })).status, 403);
  // sans choix : la limite du compte
  res = await ctx.request('POST', '/api/apps', { body: { name: 'A', type: 'minecraft', port: 45000, mc: mc(), start: false } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.app.mc.cores, 1);
  const id = res.data.app.id;
  assert.equal((await ctx.request('PATCH', `/api/apps/${id}`, { body: { mc: mc(2) } })).status, 403);
  assert.equal((await ctx.request('PATCH', `/api/apps/${id}`, { body: { mc: mc(1) } })).status, 200);

  // limite posée après coup : un serveur réglé sur « Tous » démarre avec la limite
  ctx.setCookie(adminCookie);
  await ctx.request('PATCH', `/api/apps/${id}`, { body: { mc: mc(0) } });
  const app = ctx.panel.store.data.apps.find((a) => a.id === id);
  assert.equal(app.mc.cores, 0);
  assert.equal(ctx.panel.apps.effectiveCores(app), 1);
  await ctx.request('PATCH', `/api/users/${bob.id}`, { body: { perms: { maxServerCores: 0 } } });
  assert.equal(ctx.panel.apps.effectiveCores(app), 0);
});

test('compte Master : créé à l’installation, ni supprimé ni rétrogradé, modifiable par lui seul', async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const masterCookie = ctx.getCookie();
  let res = await ctx.request('GET', '/api/auth/status');
  assert.equal(res.data.user.master, true);
  assert.equal(res.data.user.role, 'admin');
  const master = ctx.panel.store.data.users[0];
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Création du compte Master'));

  // un autre administrateur ne peut ni le supprimer, ni le rétrograder, ni changer son mot de passe ou son pseudo
  await ctx.request('POST', '/api/users', { body: { username: 'second', password: 'motdepasse456', role: 'admin' } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'second', password: 'motdepasse456' } });
  assert.equal((await ctx.request('DELETE', `/api/users/${master.id}`)).status, 400);
  assert.equal((await ctx.request('PATCH', `/api/users/${master.id}`, { body: { role: 'user' } })).status, 403);
  assert.equal((await ctx.request('PATCH', `/api/users/${master.id}`, { body: { password: 'piratage123' } })).status, 403);
  assert.equal((await ctx.request('PATCH', `/api/users/${master.id}`, { body: { username: 'pirate' } })).status, 403);
  assert.equal((await ctx.request('GET', '/api/users')).data.find((u) => u.id === master.id).master, true);

  // lui-même : son rôle ne change pas, mais il change son pseudo
  ctx.setCookie(masterCookie);
  res = await ctx.request('PATCH', `/api/users/${master.id}`, { body: { role: 'user' } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Master/);
  assert.equal((await ctx.request('PATCH', `/api/users/${master.id}`, { body: { username: 'patron' } })).data.username, 'patron');
  assert.equal(ctx.panel.store.data.users[0].role, 'admin');

  // panel installé avant cette version : le premier administrateur devient Master
  delete ctx.panel.store.data.users[0].master;
  assert.equal(ctx.panel.auth.ensureMaster().id, master.id);
  assert.equal(ctx.panel.auth.ensureMaster(), null);

  // PDF : affichable dans la visionneuse du panel (cadre de la même origine), pas dans un autre site
  const { app } = (await ctx.request('POST', '/api/apps', { body: { name: 'Docs', type: 'nas', quotaGb: 1 } })).data;
  writeFileSync(path.join(app.dir, 'doc.pdf'), '%PDF-1.4\n%%EOF\n');
  const pdf = await fetch(`${ctx.base}/api/apps/${app.id}/files/raw?path=doc.pdf`, { headers: { Cookie: ctx.getCookie() } });
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(pdf.headers.get('content-security-policy'), /frame-ancestors 'self'/);
  assert.match(pdf.headers.get('content-disposition'), /^inline/);
});

// Client WebSocket minimal (trames masquées) pour tester la console
async function wsConnect(base, { cookie = '', origin = base } = {}) {
  const net = await import('node:net');
  const crypto = await import('node:crypto');
  const url = new URL(`${base}/api/terminal/ws`);
  const socket = net.connect(Number(url.port), url.hostname);
  await new Promise((r) => socket.once('connect', r));
  const key = crypto.randomBytes(16).toString('base64');
  socket.write(
    [`GET ${url.pathname} HTTP/1.1`, `Host: ${url.host}`, 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', `Origin: ${origin}`, ...(cookie ? [`Cookie: ${cookie}`] : []), '', ''].join('\r\n'),
  );
  let buf = Buffer.alloc(0);
  const head = await new Promise((resolve) => {
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf('\r\n\r\n');
      if (i >= 0) {
        socket.off('data', onData);
        const h = buf.subarray(0, i).toString();
        buf = buf.subarray(i + 4);
        resolve(h);
      }
    };
    socket.on('data', onData);
  });
  const status = Number(head.split(' ')[1]);
  let text = '';
  const messages = [];
  const parse = () => {
    while (buf.length >= 2) {
      let len = buf[1] & 0x7f;
      let pos = 2;
      if (len === 126) {
        len = buf.readUInt16BE(2);
        pos = 4;
      } else if (len === 127) {
        len = Number(buf.readBigUInt64BE(2));
        pos = 10;
      }
      if (buf.length < pos + len) return;
      const op = buf[0] & 0x0f;
      const payload = buf.subarray(pos, pos + len);
      if (op === 2) text += payload.toString();
      else if (op === 1) messages.push(JSON.parse(payload.toString()));
      buf = buf.subarray(pos + len);
    }
  };
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    parse();
  });
  parse();
  const send = (obj) => {
    const payload = Buffer.from(JSON.stringify(obj));
    const mask = crypto.randomBytes(4);
    const masked = Buffer.from(payload.map((b, i) => b ^ mask[i & 3]));
    const header = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.concat([Buffer.from([0x81, 0x80 | 126]), Buffer.from([payload.length >> 8, payload.length & 255])]);
    socket.write(Buffer.concat([header, mask, masked]));
  };
  return { status, send, socket, output: () => text, messages };
}

test('Shell : avec le service root (sudo), échanges du panel avec le service', async (t) => {
  const { waitFor } = await import('./helpers.js');
  // faux service astrapanel-shell : ligne de départ, « ok » (ou refus), puis trames « d » (texte tapé) et « r » (taille)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-shell-'));
  const sockPath = path.join(dir, 'shell.sock');
  const seen = { starts: [], typed: '', sizes: [] };
  let refuse = false;
  const server = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    let started = false;
    c.on('error', () => {});
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        seen.starts.push(JSON.parse(buf.subarray(0, nl).toString()));
        buf = buf.subarray(nl + 1);
        started = true;
        if (refuse) return c.end('erreur : seul le panel peut ouvrir le Shell\n');
        c.write('ok\nastrapanel@machine:~$ ');
      }
      while (buf.length >= 5 && buf.length >= 5 + buf.readUInt32BE(1)) {
        const n = buf.readUInt32BE(1);
        const kind = String.fromCharCode(buf[0]);
        const payload = buf.subarray(5, 5 + n).toString();
        buf = buf.subarray(5 + n);
        if (kind === 'd') {
          seen.typed += payload;
          c.write(`reçu ${JSON.stringify(payload)}\r\n`);
          if (payload.includes('exit')) c.end();
        } else if (kind === 'r') seen.sizes.push(payload);
      }
      return undefined;
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  process.env.ASTRA_SHELL_SOCKET = sockPath;
  t.after(() => {
    delete process.env.ASTRA_SHELL_SOCKET;
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const cookie = ctx.getCookie();
  assert.deepEqual((await ctx.request('GET', '/api/terminal')).data.sudo, true);

  const ws = await wsConnect(ctx.base, { cookie });
  t.after(() => ws.socket.destroy());
  assert.equal(ws.status, 101);
  // le texte tapé juste après le départ part aussi vers le service
  ws.send({ t: 'start', cols: 90, rows: 25 });
  ws.send({ t: 'i', d: 'sudo su\r' });
  await waitFor(() => /reçu "sudo su\\r"/.test(ws.output()), { timeout: 10_000 });
  assert.match(ws.output(), /^astrapanel@machine/); // « ok » n'est pas affiché
  ws.send({ t: 'r', c: 120, r: 40 });
  ws.send({ t: 'r', c: 5000, r: 1 }); // bornée
  ws.send({ t: 'i', d: 'exit\r' });
  await waitFor(() => ws.messages.some((m) => m.t === 'exit'), { timeout: 10_000 });
  assert.deepEqual(seen.starts[0], { cols: 90, rows: 25 });
  assert.deepEqual(seen.sizes, ['120 40', '500 5']);
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Shell de la machine ouvert' && /sudo disponible/.test(e.detail)));

  // refus du service : message d'erreur dans le terminal
  refuse = true;
  const ws2 = await wsConnect(ctx.base, { cookie });
  t.after(() => ws2.socket.destroy());
  ws2.send({ t: 'start', cols: 80, rows: 24 });
  await waitFor(() => ws2.messages.some((m) => m.t === 'error'), { timeout: 10_000 });
  assert.equal(ws2.messages.find((m) => m.t === 'error').message, 'seul le panel peut ouvrir le Shell');
});

test('Shell : WebSocket réservé aux administrateurs, terminal du compte du panel (sans le service : pas de sudo)', async (t) => {
  const { waitFor } = await import('./helpers.js');
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const cookie = ctx.getCookie();
  // refus : sans compte, depuis un autre site
  assert.equal((await wsConnect(ctx.base)).status, 403);
  const other = await wsConnect(ctx.base, { cookie, origin: 'https://pirate.example' });
  assert.equal(other.status, 403);
  other.socket.destroy();
  const st = await ctx.request('GET', '/api/terminal');
  assert.equal(st.status, 200);
  assert.equal(st.data.sudo, false); // service root du Shell absent ici
  assert.ok(st.data.panelUser);
  if (!st.data.pty) return t.skip('ni python3 ni script sur cette machine');

  const ws = await wsConnect(ctx.base, { cookie });
  t.after(() => ws.socket.destroy());
  assert.equal(ws.status, 101);
  ws.send({ t: 'start', mode: 'panel', cols: 100, rows: 30 });
  ws.send({ t: 'i', d: 'echo "bonjour $((40+2))"; stty size\r' });
  await waitFor(() => /bonjour 42/.test(ws.output()), { timeout: 10_000 });
  assert.match(ws.output(), /30 100/); // taille du terminal transmise
  ws.send({ t: 'r', c: 120, r: 40 });
  ws.send({ t: 'i', d: 'stty size; exit\r' });
  await waitFor(() => ws.messages.some((m) => m.t === 'exit'), { timeout: 10_000 });
  if (st.data.pty === 'python3') assert.match(ws.output(), /40 120/); // nouvelle taille
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Shell de la machine ouvert' && /sans sudo/.test(e.detail)));

  // un utilisateur (non administrateur) n'y a pas accès
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });
  ctx.setCookie('');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  assert.equal((await wsConnect(ctx.base, { cookie: ctx.getCookie() })).status, 403);
  assert.equal((await ctx.request('GET', '/api/terminal')).status, 403);
});
