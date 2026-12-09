import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startTestPanel, waitFor } from './helpers.js';
import { MongoWire, decodeBson, encodeBson, isAuthError, scramProof } from '../src/apps/mongo-wire.js';
import { cleanDatabase, formatMongoLog, formatMysqlLog, listSeries, mongoCpuOk, mongoTargets, mysqlInitSql, resolveRelease } from '../src/apps/database.js';

// Bases de données sans réseau : pages de versions simulées (MongoDB current.json, page de téléchargement de MySQL) et
// archives contenant de faux serveurs (test/fixtures/fake-mongod.js, fake-mysqld.js, fake-mysql.js).
const ARCH = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
const OTHER = ARCH === 'x86_64' ? 'aarch64' : 'x86_64';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const work = mkdtempSync(path.join(os.tmpdir(), 'astrapanel-db-'));

// système « Ubuntu 24.04 » et processeur avec AVX / ARMv8.2 (MongoDB 5 et plus)
writeFileSync(path.join(work, 'os-release'), 'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\n');
writeFileSync(path.join(work, 'cpuinfo'), 'processor\t: 0\nflags\t\t: fpu sse2 avx avx2 atomics\n');
process.env.ASTRA_OS_RELEASE = path.join(work, 'os-release');
process.env.ASTRA_CPUINFO = path.join(work, 'cpuinfo');

// archive contenant de faux programmes : bin/<nom> lance le module de test correspondant
function fakeArchive(top, bins, file, flags, extra = []) {
  const root = path.join(work, 'src', top);
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  for (const [name, fixture] of Object.entries(bins)) {
    const bin = path.join(root, 'bin', name);
    writeFileSync(bin, `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(path.join(fixtures, fixture)).href)});\n`);
    chmodSync(bin, 0o755);
  }
  for (const dir of extra) {
    mkdirSync(path.join(root, dir), { recursive: true });
    writeFileSync(path.join(root, dir, 'LISEZMOI'), 'exclu à l’extraction');
  }
  const out = path.join(work, file);
  execFileSync('tar', [flags, out, '-C', path.join(work, 'src'), top]);
  const data = readFileSync(out);
  return { file, data, sha256: crypto.createHash('sha256').update(data).digest('hex'), md5: crypto.createHash('md5').update(data).digest('hex') };
}

const mongoTop = `mongodb-linux-${ARCH}-ubuntu2404-8.0.40`;
const mongoTgz = fakeArchive(mongoTop, { mongod: 'fake-mongod.js' }, `${mongoTop}.tgz`, '-czf');
const mysqlTop = `mysql-8.4.7-linux-glibc2.28-${ARCH}-minimal`;
const mysqlTar = fakeArchive(mysqlTop, { mysqld: 'fake-mysqld.js', mysql: 'fake-mysql.js' }, `${mysqlTop}.tar.xz`, '-cJf', ['docs', 'mysql-test']);

let base = '';
const server = http.createServer((req, res) => {
  const send = (body, type = 'text/html') => {
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const dl = (name, target, sha256) => ({ arch: ARCH, edition: 'targeted', target, archive: { url: `${base}/files/${name}`, sha256 } });
  if (req.url === '/current.json') {
    return send(
      JSON.stringify({
        versions: [
          { version: '8.3.0-rc1', production_release: false, downloads: [dl('rc.tgz', 'ubuntu2404', 'x')] },
          { version: '8.2.1', production_release: true, downloads: [dl('82.tgz', 'ubuntu2404', 'x'), { ...dl('82.tgz', 'ubuntu2404', 'x'), arch: OTHER }] },
          { version: '8.0.40', production_release: true, downloads: [{ ...dl('ent.tgz', 'ubuntu2404', 'x'), edition: 'enterprise' }, dl(mongoTgz.file, 'ubuntu2404', mongoTgz.sha256)] },
          // pas de version pour Ubuntu 24.04 : celle d'Ubuntu 22.04 convient
          { version: '7.0.25', production_release: true, downloads: [dl('70.tgz', 'ubuntu2204', 'x'), dl('70-rhel.tgz', 'rhel90', 'x')] },
          { version: '6.0.20', production_release: true, downloads: [dl('60.tgz', 'rhel90', 'x')] },
        ],
      }),
      'application/json',
    );
  }
  if (req.url === '/mysql/') {
    return send(`<select id="version"><option value="9.7">9.7.0 LTS</option><option value="9.5">9.5.0 Innovation</option><option value="8.4" selected="selected">8.4.7 LTS</option></select>`);
  }
  if (req.url === '/mysql/?version=8.4&os=2') {
    const row = (file, md5) => `<tr><td class="col1"><div class="sub-text">(${file})</div></td><td class="col5"><div class="sub-text">MD5: <code class="md5">${md5}</code></div></td></tr>`;
    return send(
      `<table>${row(`mysql-8.4.7-linux-glibc2.28-${ARCH}.tar.xz`, 'a'.repeat(32))}${row(`mysql-8.4.7-linux-glibc2.28-${OTHER}-minimal.tar.xz`, 'b'.repeat(32))}${row(mysqlTar.file, mysqlTar.md5)}</table>`,
    );
  }
  const file = [mongoTgz, mysqlTar].find((f) => req.url === `/files/${f.file}` || req.url === `/get/MySQL-8.4/${f.file}`);
  if (file) {
    res.writeHead(200, { 'Content-Length': file.data.length });
    return res.end(file.data);
  }
  res.writeHead(404);
  res.end();
  return undefined;
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
base = `http://127.0.0.1:${server.address().port}`;
process.env.ASTRA_MONGODB_VERSIONS = `${base}/current.json`;
process.env.ASTRA_MYSQL_DOWNLOADS = `${base}/mysql/`;
process.env.ASTRA_MYSQL_GET = `${base}/get`;
test.after(() => server.close());

test('BSON : aller-retour des types utilisés', () => {
  const doc = { s: 'é', n: 42, d: 1.5, big: 2n ** 40n, b: true, z: null, o: { a: [1, 'x'] }, bin: Buffer.from([1, 2]), at: new Date(1700000000000) };
  const back = decodeBson(encodeBson(doc));
  assert.equal(back.s, 'é');
  assert.equal(back.n, 42);
  assert.equal(back.d, 1.5);
  assert.equal(back.big, 2 ** 40);
  assert.equal(back.b, true);
  assert.equal(back.z, null);
  assert.deepEqual(back.o, { a: [1, 'x'] });
  assert.deepEqual([...back.bin], [1, 2]);
  assert.equal(back.at.getTime(), 1700000000000);
});

test('SCRAM-SHA-256 : vecteur de la RFC 7677', () => {
  const nonce = 'rOprNGfwEbeRWgbNEkqO';
  const serverFirst = 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096';
  const { clientFinal, serverSignature } = scramProof({ password: 'pencil', clientFirstBare: `n=user,r=${nonce}`, serverFirst, nonce });
  assert.equal(clientFinal, 'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=');
  assert.equal(serverSignature, '6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=');
  // nonce du serveur qui ne prolonge pas celui du client, ou trop peu d'itérations : refusé
  assert.throws(() => scramProof({ password: 'p', clientFirstBare: 'n=u,r=abc', serverFirst: 'r=xyz,s=AAAA,i=4096', nonce: 'abc' }));
  assert.throws(() => scramProof({ password: 'p', clientFirstBare: 'n=u,r=abc', serverFirst: 'r=abcd,s=AAAA,i=10', nonce: 'abc' }));
});

test('MongoDB : version selon le système et le processeur', () => {
  assert.deepEqual(mongoTargets({ ID: 'ubuntu', VERSION_ID: '24.04' }), ['ubuntu2404', 'ubuntu2204', 'ubuntu2004', 'ubuntu1804']);
  // Debian (Raspberry Pi OS) : versions Debian, puis la version Ubuntu de même époque (ARM)
  assert.deepEqual(mongoTargets({ ID: 'debian', VERSION_ID: '12' }), ['debian12', 'debian11', 'debian10', 'ubuntu2204', 'ubuntu2004', 'ubuntu1804']);
  assert.deepEqual(mongoTargets({ ID: 'raspbian', ID_LIKE: 'debian', VERSION_ID: '11' }).slice(0, 3), ['debian11', 'debian10', 'ubuntu2004']);
  assert.equal(mongoTargets({ ID: 'rocky', ID_LIKE: 'rhel centos fedora', VERSION_ID: '9.4' })[0], 'rhel94');
  assert.deepEqual(mongoTargets({ ID: 'linuxmint', VERSION_ID: '22' }).slice(0, 1), ['ubuntu2204']);
  assert.equal(mongoCpuOk(4, new Set()), true);
  assert.equal(mongoCpuOk(8, new Set()), false);
  assert.equal(mongoCpuOk(8, new Set(['avx', 'atomics'])), true);
});

test('MongoDB : journaux rendus lisibles', () => {
  const line = (s, id, msg, attr = {}) => JSON.stringify({ t: { $date: '2026-01-01T00:00:00Z' }, s, c: 'NETWORK', id, ctx: 'main', msg, attr });
  assert.equal(formatMongoLog('texte brut'), 'texte brut');
  assert.equal(formatMongoLog(line('I', 23016, 'Waiting for connections', { port: 27017 })), 'Prêt : en attente de connexions (port 27017)');
  assert.equal(formatMongoLog(line('I', 51800, 'client metadata', { remote: '127.0.0.1' })), null);
  assert.equal(formatMongoLog(line('W', 22138, 'You are running this process as the root user')), null);
  assert.equal(formatMongoLog(line('E', 1, 'Échec de l’ouverture', { error: { errmsg: 'disque plein' } })), '✖ Échec de l’ouverture : disque plein');
  assert.match(formatMongoLog(line('I', 5286307, 'Failed to authenticate', { client: '127.0.0.1:5000', user: 'admin' })), /Connexion refusée.*« admin »/);
  // compte interne du panel pas encore créé (premier démarrage) : refus attendu, tu
  assert.equal(formatMongoLog(line('I', 5286307, 'Failed to authenticate', { client: '127.0.0.1:5000', user: 'astrapanel' })), null);
});

test('MySQL : journaux rendus lisibles', () => {
  const at = '2026-01-01T10:00:00.123456Z';
  assert.equal(formatMysqlLog(`${at} 0 [System] [MY-010116] [Server] /srv/data/runtime/mysql-8.4.7/bin/mysqld (mysqld 8.4.7) starting as process 42`), 'mysqld (mysqld 8.4.7) starting as process 42');
  assert.equal(formatMysqlLog(`${at} 0 [ERROR] [MY-010262] [Server] Can't start server: Bind on TCP/IP port: Address already in use`), '✖ Can\'t start server: Bind on TCP/IP port: Address already in use');
  assert.equal(formatMysqlLog(`${at} 0 [Warning] [MY-010068] [Server] CA certificate ca.pem is self signed.`), null);
  assert.equal(formatMysqlLog(`${at} 6 [Warning] [MY-010453] [Server] root@localhost is created with an empty password !`), null);
  assert.equal(formatMysqlLog(`${at} 0 [Warning] [MY-000000] [Server] autre avertissement`), '⚠ autre avertissement');
  assert.equal(formatMysqlLog('ligne libre'), 'ligne libre');
});

test('MySQL : fichier d’initialisation (root, admin sans accès aux tables système)', () => {
  const sql = mysqlInitSql({ rootPassword: "r'1\\", adminPassword: 'secret' });
  assert.match(sql, /ALTER USER 'root'@'localhost' IDENTIFIED BY 'r\\'1\\\\';/);
  assert.match(sql, /CREATE USER IF NOT EXISTS 'admin'@'%' IDENTIFIED BY 'secret';/);
  assert.match(sql, /GRANT [^;]*SHOW DATABASES ON \*\.\* TO 'admin'@'%' WITH GRANT OPTION;/);
  assert.match(sql, /REVOKE [^;]* ON mysql\.\* FROM 'admin'@'%';/);
  assert.match(sql, /REVOKE [^;]* ON sys\.\* FROM 'admin'@'%';/);
  // jamais de droit qui donnerait la main sur le serveur
  const grant = /^GRANT .*$/m.exec(sql)[0];
  for (const priv of ['FILE', 'SUPER', 'CREATE USER', 'SHUTDOWN', 'PROCESS', 'RELOAD', 'ALL PRIVILEGES']) assert.ok(!grant.includes(priv), priv);
});

test('Base de données : réglages vérifiés', () => {
  const db = cleanDatabase({ series: '8.0', access: 'lan', cacheMb: 512 }, undefined, { creating: true });
  assert.deepEqual(db, { series: '8.0', access: 'lan', cacheMb: 512 });
  // version fixée à la création : ignorée ensuite
  assert.equal(cleanDatabase({ series: '7.0' }, db).series, '8.0');
  assert.throws(() => cleanDatabase({ series: '8.0; rm -rf /' }, undefined, { creating: true }), /Version/);
  assert.throws(() => cleanDatabase({ access: 'internet' }, db), /Accès/);
  assert.throws(() => cleanDatabase({ cacheMb: 64 }, db), /cache/);
  assert.throws(() => cleanDatabase({ cacheMb: Math.floor(os.totalmem() / 1048576) + 1 }, db), /cache/);
});

test('Versions de MongoDB et de MySQL (pages officielles simulées)', async () => {
  assert.deepEqual(await listSeries('mongodb'), [
    { series: '8.2', version: '8.2.1' },
    { series: '8.0', version: '8.0.40' },
    { series: '7.0', version: '7.0.25' },
  ]);
  assert.deepEqual(await listSeries('mysql'), [
    { series: '9.7', version: '9.7.0' },
    { series: '8.4', version: '8.4.7' },
  ]);
  await assert.rejects(listSeries('postgres'), /inconnue/);
  const mongo = await resolveRelease('mongodb', '8.0');
  assert.equal(mongo.url, `${base}/files/${mongoTgz.file}`);
  assert.equal(mongo.sha256, mongoTgz.sha256);
  assert.equal((await resolveRelease('mongodb', 'latest')).version, '8.2.1');
  await assert.rejects(resolveRelease('mongodb', '6.0'), /n’existe pas/);
  // MySQL : l'archive « minimal » de ce processeur, avec son empreinte MD5
  const mysql = await resolveRelease('mysql', '8.4');
  assert.deepEqual([mysql.version, mysql.file, mysql.md5, mysql.url], ['8.4.7', mysqlTar.file, mysqlTar.md5, `${base}/get/MySQL-8.4/${mysqlTar.file}`]);
});

const logText = (ctx, id) => ctx.panel.apps.logsFor(id).lines.map((l) => l.m).join('\n');
const getApp = async (ctx, id) => (await ctx.request('GET', `/api/apps/${id}`)).data;

test('Base MongoDB : installation, comptes, connexion, nouveau mot de passe, suppression', async () => {
  const ctx = await startTestPanel();
  try {
    await ctx.setupAdmin();
    let res = await ctx.request('GET', '/api/databases/versions?engine=mongodb');
    assert.equal(res.status, 200);
    assert.ok(res.data.memory > 0);
    assert.equal(res.data.label, 'MongoDB');

    // une base se crée vide : pas de code source
    res = await ctx.request('POST', '/api/apps', { body: { name: 'Données', type: 'mongodb', source: 'git', git: { url: 'https://example.com/x.git' } } });
    assert.equal(res.status, 400);
    res = await ctx.request('POST', '/api/apps', { body: { name: 'Données', type: 'mongodb', source: 'empty', db: { series: '8.0', access: 'local', cacheMb: 512 }, start: true } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const { id } = res.data.app;
    assert.ok(res.data.app.port >= 27017);

    let app = await waitFor(async () => {
      const a = await getApp(ctx, id);
      return a.runtime.status === 'running' && a.dbInstalled ? a : null;
    }, { timeout: 30_000 });
    assert.equal(app.dbInstalled.version, '8.0.40');
    assert.deepEqual(app.db, { series: '8.0', access: 'local', cacheMb: 512 });

    // comptes prêts : la liste des bases (hors bases système) répond
    const info = await waitFor(async () => {
      const r = await ctx.request('GET', `/api/apps/${id}/database`);
      return Array.isArray(r.data.databases) ? r.data : null;
    }, { timeout: 30_000 });
    assert.deepEqual(info.databases, [{ name: 'boutique', size: 8192 }]);
    assert.equal(info.user, 'admin');
    assert.match(info.password, /^[\w-]{24}$/);
    assert.equal(info.version, '8.0.40');
    assert.equal(info.port, app.port);
    // les mots de passe ne sortent que par l'onglet Connexion
    const raw = JSON.stringify(await getApp(ctx, id));
    assert.ok(!raw.includes(info.password));
    assert.ok(!raw.includes('dbSecret'));

    // réglages de lancement : authentification, machine seule, cache en Go
    const launched = JSON.parse(readFileSync(path.join(app.dir, 'data', 'fake-args.json'), 'utf8'));
    for (const flag of ['--auth', '--nounixsocket', '--bind_ip']) assert.ok(launched.args.includes(flag), flag);
    assert.ok(!launched.args.includes('--bind_ip_all'));
    assert.equal(launched.args[launched.args.indexOf('--wiredTigerCacheSizeGB') + 1], '0.5');
    assert.equal(launched.tunables, 'glibc.pthread.rseq=0');

    // une application se connecte avec « admin » ; mauvais mot de passe refusé
    const wire = await new MongoWire({ port: app.port }).connect();
    await wire.auth('admin', info.password);
    const list = await wire.command('admin', { listDatabases: 1 });
    assert.equal(list.ok, 1);
    wire.close();
    const bad = await new MongoWire({ port: app.port }).connect();
    await assert.rejects(bad.auth('admin', 'faux'), (err) => isAuthError(err));
    bad.close();
    assert.match(logText(ctx, id), /Prêt : en attente de connexions/);
    assert.match(logText(ctx, id), /Compte interne du panel/);
    assert.doesNotMatch(logText(ctx, id), /client metadata/);

    // nouveau mot de passe : appliqué tout de suite, l'ancien ne marche plus
    res = await ctx.request('POST', `/api/apps/${id}/database/password`);
    assert.equal(res.status, 200);
    assert.notEqual(res.data.password, info.password);
    const next = await new MongoWire({ port: app.port }).connect();
    await next.auth('admin', res.data.password);
    next.close();
    const old = await new MongoWire({ port: app.port }).connect();
    await assert.rejects(old.auth('admin', info.password), (err) => isAuthError(err));
    old.close();

    // pas de domaine, pas d'archive, pas de console, cache vérifié ; MongoDB crée ses bases tout seul
    assert.equal((await ctx.request('PATCH', `/api/apps/${id}`, { body: { domains: 'base.example.com' } })).status, 400);
    assert.equal((await ctx.request('PATCH', `/api/apps/${id}`, { body: { db: { cacheMb: 64 } } })).status, 400);
    assert.equal((await ctx.request('POST', `/api/apps/${id}/archive?filename=a.zip`, { raw: 'x' })).status, 400);
    assert.equal((await ctx.request('POST', `/api/apps/${id}/stdin`, { body: { text: 'db.dropDatabase()' } })).status, 400);
    assert.equal((await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'x' } })).status, 400);
    assert.equal((await ctx.request('POST', `/api/apps/${id}/tasks/install`, { body: {} })).status, 400);

    // arrêt propre, puis suppression : le programme partagé n'est plus utilisé par aucune base
    await ctx.request('POST', `/api/apps/${id}/stop`);
    await waitFor(async () => (await getApp(ctx, id)).runtime.status === 'stopped', { timeout: 15_000 });
    assert.match(logText(ctx, id), /Arrêt terminé/);
    const runtime = path.join(ctx.cfg.dataDir, 'runtime', 'mongodb-8.0.40');
    assert.ok(existsSync(runtime));
    assert.equal((await ctx.request('DELETE', `/api/apps/${id}`)).status, 200);
    await waitFor(() => !existsSync(runtime), { timeout: 10_000 });
    assert.ok(!existsSync(path.join(ctx.cfg.dataDir, 'databases', id)));
  } finally {
    await ctx.close();
  }
});

test('Base MySQL : initialisation, création de bases, nouveau mot de passe', async () => {
  const ctx = await startTestPanel();
  try {
    await ctx.setupAdmin();
    let res = await ctx.request('POST', '/api/apps', { body: { name: 'FiveM SQL', type: 'mysql', source: 'empty', db: { series: '8.4' }, start: true } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const { id } = res.data.app;
    const app = await waitFor(async () => {
      const a = await getApp(ctx, id);
      return a.runtime.status === 'running' && a.dbInstalled ? a : null;
    }, { timeout: 30_000 });
    assert.equal(app.dbInstalled.version, '8.4.7');
    assert.equal(app.db.series, '8.4');

    // programme sans documentation ni tests ; dossier de données initialisé ; my.cnf modifiable
    const home = path.join(ctx.cfg.dataDir, 'runtime', 'mysql-8.4.7');
    assert.ok(existsSync(path.join(home, 'bin', 'mysql')));
    assert.ok(!existsSync(path.join(home, 'docs')));
    assert.ok(!existsSync(path.join(home, 'mysql-test')));
    assert.ok(existsSync(path.join(app.dir, 'data', 'mysql')));
    assert.match(readFileSync(path.join(app.dir, 'my.cnf'), 'utf8'), /character-set-server = utf8mb4/);

    // fichier d'initialisation privé (mots de passe) ; réglages imposés au lancement
    const priv = path.join(ctx.cfg.dataDir, 'databases', id);
    assert.equal(statSync(priv).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(priv, 'init.sql')).mode & 0o777, 0o600);
    const stateFile = path.join(app.dir, 'data', 'fake-state.json');
    await waitFor(() => existsSync(stateFile), { timeout: 10_000 }); // « en ligne » dès le lancement du programme
    const state = () => {
      try {
        return JSON.parse(readFileSync(stateFile, 'utf8'));
      } catch {
        return { args: [] }; // réécrit au redémarrage
      }
    };
    const { args } = state();
    for (const flag of ['--partial-revokes=ON', '--skip-name-resolve=ON', '--mysqlx=OFF', '--innodb-buffer-pool-size=256M', `--defaults-file=${path.join(app.dir, 'my.cnf')}`, `--port=${app.port}`]) {
      assert.ok(args.includes(flag), flag);
    }
    assert.match(args.find((a) => a.startsWith('--bind-address=')), /^--bind-address=127\.0\.0\.1/);

    const info = await waitFor(async () => {
      const r = await ctx.request('GET', `/api/apps/${id}/database`);
      return Array.isArray(r.data.databases) ? r.data : null;
    }, { timeout: 15_000 });
    assert.deepEqual(info.databases, []); // bases système cachées
    assert.equal(state().admin, info.password);

    // base pour FiveM ; doublon, nom invalide et base système refusés
    res = await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'fivem' } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data.databases, [{ name: 'fivem', size: 16384 }]);
    res = await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'fivem' } });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /existe déjà/);
    assert.equal((await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'a-b' } })).status, 400);
    assert.equal((await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'mysql' } })).status, 400);
    assert.ok(!existsSync(path.join(priv, 'client.cnf'))); // identifiants du client effacés après chaque requête

    // nouveau mot de passe : MySQL redémarre avec le nouveau fichier d'initialisation
    res = await ctx.request('POST', `/api/apps/${id}/database/password`);
    assert.equal(res.status, 200);
    const password = res.data.password;
    assert.notEqual(password, info.password);
    await waitFor(async () => {
      const a = await getApp(ctx, id);
      return a.runtime.status === 'running' && state().admin === password;
    }, { timeout: 30_000 });

    // accès « réseau local » : redémarre en écoutant sur toutes les adresses
    res = await ctx.request('PATCH', `/api/apps/${id}`, { body: { db: { access: 'lan' } } });
    assert.equal(res.status, 200);
    await waitFor(() => state().args.includes('--bind-address=*'), { timeout: 30_000 });
    assert.ok((await ctx.request('GET', `/api/apps/${id}/database`)).data.lanIp !== undefined);

    assert.equal((await ctx.request('DELETE', `/api/apps/${id}`)).status, 200);
    assert.ok(!existsSync(priv));
  } finally {
    await ctx.close();
  }
});
