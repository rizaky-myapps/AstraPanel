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
import {
  cleanDatabase,
  formatMariadbLog,
  formatMongoLog,
  formatMysqlLog,
  listSeries,
  mariadbArchive,
  mariadbInitSql,
  mongoCpuOk,
  mongoTargets,
  mysqlArchiveNames,
  mysqlInitSql,
  mysqlPackageVersion,
  resolveRelease,
} from '../src/apps/database.js';

// Bases de données sans réseau : sources de versions simulées (MongoDB current.json, dépôt apt et CDN de MySQL, API de
// MariaDB) et archives contenant de faux serveurs (test/fixtures/fake-mongod.js, fake-mysqld.js, fake-mysql.js).
const ARCH = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
const OTHER = ARCH === 'x86_64' ? 'aarch64' : 'x86_64';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const work = mkdtempSync(path.join(os.tmpdir(), 'astrapanel-db-'));

// système « Ubuntu 24.04 » et processeur avec AVX / ARMv8.2 (MongoDB 5 et plus)
writeFileSync(path.join(work, 'os-release'), 'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\n');
writeFileSync(path.join(work, 'cpuinfo'), 'processor\t: 0\nflags\t\t: fpu sse2 avx avx2 atomics\n');
process.env.ASTRA_OS_RELEASE = path.join(work, 'os-release');
process.env.ASTRA_CPUINFO = path.join(work, 'cpuinfo');

// archive contenant de faux programmes : bin/<nom> (ou le chemin donné) lance le module de test correspondant ; extra :
// dossiers et fichiers (.so) que l'extraction doit laisser de côté
function fakeArchive(top, bins, file, flags, extra = []) {
  const root = path.join(work, 'src', top);
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  for (const [name, fixture] of Object.entries(bins)) {
    const bin = path.join(root, name.includes('/') ? name : path.join('bin', name));
    mkdirSync(path.dirname(bin), { recursive: true });
    writeFileSync(bin, `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(path.join(fixtures, fixture)).href)});\n`);
    chmodSync(bin, 0o755);
  }
  for (const entry of extra) {
    if (entry.endsWith('.so')) {
      mkdirSync(path.dirname(path.join(root, entry)), { recursive: true });
      writeFileSync(path.join(root, entry), 'exclu à l’extraction');
      continue;
    }
    mkdirSync(path.join(root, entry), { recursive: true });
    writeFileSync(path.join(root, entry, 'LISEZMOI'), 'exclu à l’extraction');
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
const mariaTop = `mariadb-12.3.4-linux-systemd-${ARCH}`;
const mariaTgz = fakeArchive(mariaTop, { mariadbd: 'fake-mysqld.js', mariadb: 'fake-mysql.js', 'scripts/mariadb-install-db': 'fake-mysqld.js' }, `${mariaTop}.tar.gz`, '-czf', [
  'mariadb-test',
  'sql-bench',
  'man',
  'lib/plugin/ha_rocksdb.so',
]);
// réponses de l'API de MariaDB
const mariaFile = (name, cpu, sha256 = 'x') => ({ file_name: name, os: 'Linux', cpu, file_download_url: `${base}/files/${name}`, checksum: { md5sum: 'm', sha256sum: sha256 } });
const mariaLatest = (version, files) => JSON.stringify({ releases: { [version]: { release_id: version, files } } });
const packages = (version) => `Package: mysql-community-client\nVersion: ${version}-1debian13\n\nPackage: mysql-community-server-core\nArchitecture: amd64\nVersion: ${version}-1debian13\n`;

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
  // MySQL : dépôt apt (séries LTS, version du serveur) ; CDN : archives et leur fichier .md5
  if (req.url === '/mysql-repo/Release') return send('Origin: MySQL\nComponents: mysql-apt-config mysql-8.4-lts mysql-9.7-lts mysql-innovation mysql-cluster-8.4-lts mysql-tools\n', 'text/plain');
  if (req.url === '/mysql-repo/mysql-8.4-lts/binary-amd64/Packages') return send(packages('8.4.7'), 'text/plain');
  if (req.url === '/mysql-repo/mysql-9.7-lts/binary-amd64/Packages') return send(packages('9.7.0'), 'text/plain');
  if (req.url === `/cdn/MySQL-8.4/${mysqlTar.file}.md5`) return send(`${mysqlTar.md5}  ${mysqlTar.file}\n`, 'text/plain');
  // 9.7 : pas de version « minimal » pour ce processeur ; un .md5 d'un autre fichier est ignoré
  if (req.url === `/cdn/MySQL-9.7/mysql-9.7.0-linux-glibc2.28-${ARCH}-minimal.tar.xz.md5`) return send(`${'c'.repeat(32)}  autre.tar.xz\n`, 'text/plain');
  if (req.url === `/cdn/MySQL-9.7/mysql-9.7.0-linux-glibc2.28-${ARCH}.tar.xz.md5`) return send(`${'d'.repeat(32)}  mysql-9.7.0-linux-glibc2.28-${ARCH}.tar.xz\n`, 'text/plain');
  // MariaDB : séries (LTS stables seulement), puis l'archive de la dernière version de chacune
  if (req.url === '/mariadb/') {
    const major = (id, status, support) => ({ release_id: id, release_name: id, release_status: status, release_support_type: support });
    return send(
      JSON.stringify({ major_releases: [major('13.2', 'RC', 'Rolling'), major('13.1', 'Stable', 'Rolling'), major('12.3', 'Stable', 'Long Term Support'), major('11.8', 'Stable', 'Long Term Support'), major('11.4', 'Stable', 'Long Term Support')] }),
      'application/json',
    );
  }
  if (req.url === '/mariadb/12.3/latest/') {
    return send(mariaLatest('12.3.4', [mariaFile('mariadb-plugin-levenshtein-12.3.4-0.2.2-linux-systemd-x86_64.tar.gz', ARCH), mariaFile(mariaTgz.file, ARCH, mariaTgz.sha256), mariaFile(`mariadb-12.3.4-linux-systemd-${OTHER}.tar.gz`, OTHER)]), 'application/json');
  }
  if (req.url === '/mariadb/11.8/latest/') return send(mariaLatest('11.8.6', [mariaFile(`mariadb-11.8.6-linux-${ARCH}.tar.gz`, ARCH), mariaFile(`mariadb-11.8.6-linux-systemd-${ARCH}.tar.gz`, ARCH)]), 'application/json');
  // 11.4 : pas d'archive pour ce processeur
  if (req.url === '/mariadb/11.4/latest/') return send(mariaLatest('11.4.9', [mariaFile(`mariadb-11.4.9-linux-systemd-${OTHER}.tar.gz`, OTHER)]), 'application/json');
  const file = [mongoTgz, mysqlTar, mariaTgz].find((f) => req.url === `/files/${f.file}` || req.url === `/cdn/MySQL-8.4/${f.file}`);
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
process.env.ASTRA_MYSQL_REPO = `${base}/mysql-repo`;
process.env.ASTRA_MYSQL_CDN = `${base}/cdn`;
process.env.ASTRA_MARIADB_API = `${base}/mariadb`;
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

test('Versions de MongoDB, MySQL et MariaDB (sources officielles simulées)', async () => {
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
  // MySQL : l'archive « minimal » de ce processeur, avec son empreinte MD5 (fichier .md5 du CDN)
  const mysql = await resolveRelease('mysql', '8.4');
  assert.deepEqual([mysql.version, mysql.file, mysql.md5, mysql.url], ['8.4.7', mysqlTar.file, mysqlTar.md5, `${base}/cdn/MySQL-8.4/${mysqlTar.file}`]);
  // pas de version minimale : l'archive complète ; série retirée du dépôt : refusée
  const full = await resolveRelease('mysql', 'latest');
  assert.deepEqual([full.series, full.file, full.md5], ['9.7', `mysql-9.7.0-linux-glibc2.28-${ARCH}.tar.xz`, 'd'.repeat(32)]);
  await assert.rejects(resolveRelease('mysql', '8.0'), /n’est plus proposé.*8\.4/);

  // MariaDB : séries LTS stables qui ont une archive pour ce processeur
  assert.deepEqual(await listSeries('mariadb'), [
    { series: '12.3', version: '12.3.4' },
    { series: '11.8', version: '11.8.6' },
  ]);
  const maria = await resolveRelease('mariadb', 'latest');
  assert.deepEqual([maria.version, maria.file, maria.sha256, maria.url, maria.label], ['12.3.4', mariaTgz.file, mariaTgz.sha256, `${base}/files/${mariaTgz.file}`, 'MariaDB 12.3.4']);
  // archive sans systemd préférée quand elle existe
  assert.equal((await resolveRelease('mariadb', '11.8')).file, `mariadb-11.8.6-linux-${ARCH}.tar.gz`);
  await assert.rejects(resolveRelease('mariadb', '10.6'), /n’est plus proposée/);
});

test('MySQL et MariaDB : lecture des sources (dépôt apt, noms d’archives, API de MariaDB)', () => {
  assert.equal(mysqlPackageVersion(packages('8.4.13.1')), '8.4.13.1');
  assert.equal(mysqlPackageVersion('Package: mysql-community-server-core\nVersion: 1:9.7.4.1-1ubuntu24.04\n'), '9.7.4.1');
  assert.equal(mysqlPackageVersion('Package: mysql-community-client\nVersion: 8.4.7-1debian13\n'), null);
  assert.deepEqual(mysqlArchiveNames('8.4.7', 'x86_64', '2.39'), [
    'mysql-8.4.7-linux-glibc2.28-x86_64-minimal.tar.xz',
    'mysql-8.4.7-linux-glibc2.28-x86_64.tar.xz',
    'mysql-8.4.7-linux-glibc2.17-x86_64-minimal.tar.xz',
    'mysql-8.4.7-linux-glibc2.17-x86_64.tar.xz',
  ]);
  // système ancien (glibc 2.27) : seulement les archives glibc 2.17
  assert.deepEqual(mysqlArchiveNames('8.4.7', 'aarch64', '2.27'), ['mysql-8.4.7-linux-glibc2.17-aarch64-minimal.tar.xz', 'mysql-8.4.7-linux-glibc2.17-aarch64.tar.xz']);
  // lien http de l'API : https ; pas d'archive pour ARM
  const data = { releases: { '12.3.4': { files: [{ file_name: 'mariadb-12.3.4-linux-systemd-x86_64.tar.gz', os: 'Linux', cpu: 'x86_64', file_download_url: 'http://downloads.mariadb.org/rest-api/mariadb/12.3.4/mariadb-12.3.4-linux-systemd-x86_64.tar.gz', checksum: { sha256sum: 'abc' } }] } } };
  assert.deepEqual(mariadbArchive('12.3', data, 'x86_64'), {
    series: '12.3',
    version: '12.3.4',
    url: 'https://downloads.mariadb.org/rest-api/mariadb/12.3.4/mariadb-12.3.4-linux-systemd-x86_64.tar.gz',
    sha256: 'abc',
    file: 'mariadb-12.3.4-linux-systemd-x86_64.tar.gz',
  });
  assert.equal(mariadbArchive('12.3', data, 'aarch64'), null);
});

test('MariaDB : journaux rendus lisibles', () => {
  const at = '2026-01-01 10:00:00';
  assert.equal(formatMariadbLog(`${at} 0 [Note] Starting MariaDB 12.3.4-MariaDB source revision e45 server_uid vIf= as process 853`), 'Démarrage de MariaDB 12.3.4');
  assert.equal(formatMariadbLog(`${at} 0 [Note] /srv/data/runtime/mariadb-12.3.4/bin/mariadbd: ready for connections.`), 'Prêt : en attente de connexions');
  assert.equal(formatMariadbLog(`${at} 0 [Note] InnoDB: Completed initialization of buffer pool`), null);
  assert.equal(formatMariadbLog(`${at} 0 [Warning] Could not increase number of max_open_files to more than 20000 (request: 32235)`), null);
  assert.equal(formatMariadbLog(`${at} 0 [ERROR] /srv/x/bin/mariadbd: Can't create/write to file '/srv/x.pid'`), '✖ mariadbd: Can\'t create/write to file \'/srv/x.pid\'');
  assert.equal(formatMariadbLog(`${at} 0 [Warning] 'user' entry 'root@vm' ignored in --skip-name-resolve mode.`), null);
  assert.equal(formatMariadbLog(`${at} 0 [Warning] 'proxies_priv' entry '@% root@vm' ignored in --skip-name-resolve mode.`), null);
  assert.equal(formatMariadbLog(`${at} 0 [Warning] autre avertissement`), '⚠ autre avertissement');
  assert.equal(formatMariadbLog("Version: '12.3.4-MariaDB'  socket: '/tmp/m.sock'  port: 3306  MariaDB Server"), null);
  assert.equal(formatMariadbLog(`${at} 0 [Note] /srv/x/bin/mariadbd: Shutdown complete`), 'Arrêt terminé');
  assert.equal(formatMariadbLog('ligne libre'), 'ligne libre');
});

test('MariaDB : fichier d’initialisation (root seul en local, admin sans accès aux tables système)', () => {
  const sql = mariadbInitSql({ rootPassword: "r'1", adminPassword: 'secret' });
  assert.match(sql, /^ALTER USER 'root'@'localhost' IDENTIFIED BY 'r\\'1';$/m);
  // comptes root sans mot de passe de l'installation (127.0.0.1, ::1, nom de la machine) supprimés à chaque démarrage
  assert.match(sql, /^BEGIN NOT ATOMIC FOR u IN \(SELECT user, host FROM mysql\.global_priv WHERE \(user = 'root' AND host <> 'localhost'\) OR user = ''\) DO EXECUTE IMMEDIATE CONCAT\('DROP USER '.*END FOR; END;$/m);
  assert.match(sql, /^CREATE USER IF NOT EXISTS 'admin'@'%' IDENTIFIED BY 'secret';$/m);
  assert.match(sql, /^REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'admin'@'%';$/m);
  assert.match(sql, /^GRANT ALL PRIVILEGES ON `%`\.\* TO 'admin'@'%';$/m);
  assert.match(sql, /^GRANT SHOW VIEW ON `mysql`\.\* TO 'admin'@'%';$/m);
  assert.match(sql, /^GRANT SHOW VIEW ON `sys`\.\* TO 'admin'@'%';$/m);
  // jamais de droit global ni de droit de donner des droits
  assert.ok(!/ON \*\.\*/.test(sql));
  assert.ok(!/WITH GRANT OPTION/.test(sql));
  // une ligne par commande (le fichier d'initialisation est lu ligne par ligne)
  assert.ok(sql.split('\n').filter(Boolean).every((l) => l.endsWith(';')));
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

test('Base MariaDB : installation, comptes, création de bases, journaux', async () => {
  const ctx = await startTestPanel();
  try {
    await ctx.setupAdmin();
    let res = await ctx.request('GET', '/api/databases/versions?engine=mariadb');
    assert.equal(res.status, 200);
    assert.equal(res.data.label, 'MariaDB');
    assert.equal(res.data.series[0].series, '12.3');

    res = await ctx.request('POST', '/api/apps', { body: { name: 'FiveM MariaDB', type: 'mariadb', source: 'empty', db: { series: 'latest' }, start: true } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    const { id } = res.data.app;
    assert.ok(res.data.app.port >= 3306);
    const app = await waitFor(async () => {
      const a = await getApp(ctx, id);
      return a.runtime.status === 'running' && a.dbInstalled ? a : null;
    }, { timeout: 30_000 });
    assert.equal(app.dbInstalled.version, '12.3.4');
    assert.equal(app.dbInstalled.engine, 'mariadb');
    assert.equal(app.db.series, '12.3');

    // programme sans tests, documentation ni moteur RocksDB ; dossier créé par mariadb-install-db (sans base « test »)
    const home = path.join(ctx.cfg.dataDir, 'runtime', 'mariadb-12.3.4');
    assert.ok(existsSync(path.join(home, 'bin', 'mariadb')));
    for (const skipped of ['mariadb-test', 'sql-bench', 'man', 'lib/plugin/ha_rocksdb.so']) assert.ok(!existsSync(path.join(home, skipped)), skipped);
    const installArgs = JSON.parse(readFileSync(path.join(app.dir, 'data', 'fake-install.json'), 'utf8'));
    for (const flag of ['--no-defaults', '--auth-root-authentication-method=normal', '--skip-test-db', `--basedir=${home}`]) assert.ok(installArgs.includes(flag), flag);
    assert.match(readFileSync(path.join(app.dir, 'my.cnf'), 'utf8'), /Réglages de MariaDB/);

    // lancement : pas d'options propres à MySQL ; fichier d'initialisation de MariaDB
    const stateFile = path.join(app.dir, 'data', 'fake-state.json');
    await waitFor(() => existsSync(stateFile), { timeout: 10_000 });
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    for (const flag of ['--skip-name-resolve=ON', '--innodb-buffer-pool-size=256M', `--port=${app.port}`]) assert.ok(state.args.includes(flag), flag);
    for (const flag of ['--partial-revokes=ON', '--mysqlx=OFF']) assert.ok(!state.args.includes(flag), flag);
    assert.match(state.init, /BEGIN NOT ATOMIC/);
    assert.match(state.init, /GRANT ALL PRIVILEGES ON `%`\.\*/);

    const info = await waitFor(async () => {
      const r = await ctx.request('GET', `/api/apps/${id}/database`);
      return Array.isArray(r.data.databases) ? r.data : null;
    }, { timeout: 15_000 });
    assert.deepEqual(info.databases, []);
    assert.equal(info.engine, 'mariadb');
    assert.equal(state.admin, info.password);

    // base pour FiveM ; doublon refusé avec un message clair (le client de MariaDB répète la requête avant l'erreur)
    res = await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'fivem' } });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.deepEqual(res.data.databases, [{ name: 'fivem', size: 16384 }]);
    res = await ctx.request('POST', `/api/apps/${id}/database/databases`, { body: { name: 'fivem' } });
    assert.equal(res.status, 400);
    assert.equal(res.data.error, 'La base « fivem » existe déjà');

    // journaux : étapes utiles en français, notes d'InnoDB et avertissements attendus tus
    const logs = logText(ctx, id);
    assert.match(logs, /Démarrage de MariaDB 12\.3\.4/);
    assert.match(logs, /Prêt : en attente de connexions/);
    assert.doesNotMatch(logs, /InnoDB|max_open_files|PLEASE REMEMBER|Version: '/);

    await ctx.request('POST', `/api/apps/${id}/stop`);
    await waitFor(async () => (await getApp(ctx, id)).runtime.status === 'stopped', { timeout: 15_000 });
    assert.match(logText(ctx, id), /Arrêt terminé/);
    assert.equal((await ctx.request('DELETE', `/api/apps/${id}`)).status, 200);
    await waitFor(() => !existsSync(home), { timeout: 10_000 });
  } finally {
    await ctx.close();
  }
});
