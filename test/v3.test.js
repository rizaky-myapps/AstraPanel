import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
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
  assert.deepEqual(res.data.app.extraPorts[1], { port: 41002, label: 'Chat vocal', proto: 'both', open: false });
  assert.equal((await ctx.request('PATCH', `/api/apps/${mc.id}/ports`, { body: { ports: [{ port: 50000, label: 'x' }] } })).status, 400);
  res = await ctx.request('PATCH', '/api/ports/extra', { body: { appId: mc.id, port: 41002, open: true } });
  assert.equal(res.status, 200);
  const voice = panel.ports.desired().find((e) => e.key === `extra:${mc.id}:41002`);
  assert.equal(voice.open, true);
  assert.deepEqual(voice.mappings.map((m) => m.proto), ['tcp', 'udp']);
  assert.equal((await ctx.request('GET', `/api/apps/${mc.id}/ports`)).data.extraPorts[1].label, 'Chat vocal');
  assert.ok(panel.audit.entries.some((e) => e.label === 'Port attitré ouvert dans la box'));

  // NAS : pas de processus ni de déploiement ; statistiques de stockage
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Photos', type: 'nas' } });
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
