import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { sftpSession } from '../src/sftp/sftp.js';
import { Reader, Writer } from '../src/sftp/ssh.js';
import { parseLogin } from '../src/sftp/index.js';
import { startTestPanel } from './helpers.js';

test('SFTP : identifiant pseudo.application', () => {
  assert.deepEqual(parseLogin('admin.mon-bot-1a2b'), { username: 'admin', appId: 'mon-bot-1a2b' });
  assert.deepEqual(parseLogin('jean.dupont.survie-0000'), { username: 'jean.dupont', appId: 'survie-0000' });
  assert.equal(parseLogin('admin'), null);
  assert.equal(parseLogin('.app'), null);
  assert.equal(parseLogin('admin.'), null);
});

// Client SFTP minimal branché directement sur la session (sans SSH)
function client(root) {
  const pending = [];
  let buf = Buffer.alloc(0);
  const session = sftpSession(root, {
    send(data) {
      buf = Buffer.concat([buf, data]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const len = buf.readUInt32BE(0);
        pending.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
      }
    },
  });
  let id = 0;
  const call = async (type, fill) => {
    const w = new Writer().byte(type);
    if (type !== 1) w.uint32(++id);
    fill?.(w);
    const body = w.toBuffer();
    await session.onData(Buffer.concat([new Writer().uint32(body.length).toBuffer(), body]));
    const r = new Reader(pending.shift());
    const t = r.byte();
    if (t === 2) return { type: 'version', version: r.uint32() };
    r.uint32();
    if (t === 101) return { type: 'status', code: r.uint32(), message: r.text() };
    if (t === 102) return { type: 'handle', handle: r.text() };
    if (t === 103) return { type: 'data', data: r.string() };
    if (t === 104) {
      const n = r.uint32();
      const names = [];
      for (let i = 0; i < n; i++) {
        names.push(r.text());
        r.text();
        const flags = r.uint32();
        if (flags & 1) r.uint64();
        if (flags & 2) r.pos += 8;
        if (flags & 4) r.uint32();
        if (flags & 8) r.pos += 8;
      }
      return { type: 'name', names };
    }
    if (t === 105) return { type: 'attrs', flags: r.uint32(), size: Number(r.uint64()) };
    throw new Error(`réponse ${t}`);
  };
  const attrs0 = (w) => w.uint32(0);
  return {
    session,
    init: () => call(1, (w) => w.uint32(3)),
    realpath: (p) => call(16, (w) => w.string(p)),
    stat: (p) => call(17, (w) => w.string(p)),
    open: (p, flags) => call(3, (w) => attrs0(w.string(p).uint32(flags))),
    read: (h, offset, len) => call(5, (w) => w.string(h).uint64(offset).uint32(len)),
    write: (h, offset, data) => call(6, (w) => w.string(h).uint64(offset).string(data)),
    close: (h) => call(4, (w) => w.string(h)),
    opendir: (p) => call(11, (w) => w.string(p)),
    readdir: (h) => call(12, (w) => w.string(h)),
    remove: (p) => call(13, (w) => w.string(p)),
    mkdir: (p) => call(14, (w) => attrs0(w.string(p))),
    rmdir: (p) => call(15, (w) => w.string(p)),
    rename: (a, b) => call(18, (w) => w.string(a).string(b)),
    posixRename: (a, b) => call(200, (w) => w.string('posix-rename@openssh.com').string(a).string(b)),
    symlink: (a, b) => call(20, (w) => w.string(a).string(b)),
  };
}

test('SFTP : opérations dans le dossier de l’application, jamais en dehors', async (t) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'astra-sftp-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, 'app');
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'index.js'), 'console.log(1)');
  writeFileSync(path.join(tmp, 'secret.txt'), 'secret');
  symlinkSync(tmp, path.join(root, 'evasion'));
  symlinkSync('src', path.join(root, 'interne'));
  const c = client(root);
  assert.deepEqual(await c.init(), { type: 'version', version: 3 });
  assert.deepEqual((await c.realpath('.')).names, ['/']);
  assert.deepEqual((await c.realpath('../../etc')).names, ['/etc']);

  // liste
  let h = (await c.opendir('/')).handle;
  const listed = (await c.readdir(h)).names.sort();
  assert.deepEqual(listed, ['evasion', 'index.js', 'interne', 'src']);
  assert.equal((await c.readdir(h)).code, 1, 'fin du dossier');
  await c.close(h);

  // écrire, lire, renommer, supprimer
  h = (await c.open('/src/nouveau.txt', 2 | 8 | 16)).handle;
  assert.equal((await c.write(h, 0, Buffer.from('bonjour'))).code, 0);
  await c.close(h);
  assert.equal(readFileSync(path.join(root, 'src', 'nouveau.txt'), 'utf8'), 'bonjour');
  h = (await c.open('interne/nouveau.txt', 1)).handle;
  assert.equal((await c.read(h, 3, 100)).data.toString(), 'jour');
  assert.equal((await c.read(h, 7, 100)).code, 1, 'fin du fichier');
  await c.close(h);
  assert.equal((await c.stat('/index.js')).size, 14);
  assert.equal((await c.rename('/src/nouveau.txt', '/index.js')).code, 4, 'RENAME v3 ne remplace pas');
  assert.equal((await c.posixRename('/src/nouveau.txt', '/index.js')).code, 0);
  assert.equal(readFileSync(path.join(root, 'index.js'), 'utf8'), 'bonjour');
  assert.equal((await c.mkdir('/dossier')).code, 0);
  assert.equal((await c.rmdir('/dossier')).code, 0);
  assert.equal((await c.rmdir('/')).code, 3);
  assert.equal((await c.remove('/index.js')).code, 0);
  assert.equal((await c.remove('/nexiste-pas')).code, 2);

  // en dehors : lien symbolique, chemins « .. », création de lien
  assert.equal((await c.open('/evasion/secret.txt', 1)).code, 3);
  assert.equal((await c.stat('/evasion')).code, 3);
  assert.equal((await c.opendir('/evasion')).code, 3);
  assert.equal((await c.open('/../secret.txt', 1)).code, 2, '« .. » ramené à la racine de l’application');
  assert.equal((await c.open('/evasion/piege.txt', 2 | 8)).code, 3);
  assert.ok(!existsSync(path.join(tmp, 'piege.txt')));
  assert.equal((await c.symlink('/etc', '/lien')).code, 8);
  // lien « cassé » vers l'extérieur : jamais suivi pour créer un fichier ; lien vers un fichier du dossier : suivi
  symlinkSync(path.join(tmp, 'cree-dehors.txt'), path.join(root, 'casse'));
  assert.notEqual((await c.open('/casse', 2 | 8)).type, 'handle');
  assert.ok(!existsSync(path.join(tmp, 'cree-dehors.txt')), 'aucun fichier créé en dehors');
  writeFileSync(path.join(root, 'src', 'vrai.txt'), 'vrai');
  symlinkSync('src/vrai.txt', path.join(root, 'raccourci.txt'));
  h = (await c.open('/raccourci.txt', 1)).handle;
  assert.equal((await c.read(h, 0, 10)).data.toString(), 'vrai');
  await c.close(h);
  assert.equal((await c.remove('/evasion')).code, 0, 'le lien lui-même peut être supprimé');
  assert.ok(existsSync(path.join(tmp, 'secret.txt')), 'sa cible reste intacte');
  c.session.onEnd();
});

const hasOpenSsh = (() => {
  try {
    execFileSync('sftp', ['-V'], { stdio: 'ignore' });
    return true;
  } catch {
    try {
      execFileSync('ssh', ['-V'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
})();

// avec le vrai client OpenSSH (s'il est installé sur la machine qui lance les tests)
test('SFTP : connexion avec le client OpenSSH, droits des comptes, réglages', { skip: !hasOpenSsh && 'client OpenSSH absent' }, async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const { app } = (await ctx.request('POST', '/api/apps', { body: { name: 'Bot', type: 'bot', source: 'empty' } })).data;
  writeFileSync(path.join(app.dir, 'index.js'), 'console.log("salut")\n');
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });

  // réglages : port validé, adresse validée ; l'état est visible par tous les comptes
  assert.equal((await ctx.request('PATCH', '/api/sftp', { body: { port: 80 } })).status, 400);
  assert.equal((await ctx.request('PATCH', '/api/sftp', { body: { host: 'pas une adresse' } })).status, 400);
  let res = await ctx.request('PATCH', '/api/sftp', { body: { host: 'nas.maison.fr' } });
  assert.equal(res.data.host, 'nas.maison.fr');
  assert.match(res.data.fingerprint, /^SHA256:/);
  ctx.panel.store.data.settings.sftp.port = 0;
  await ctx.panel.sftp.start();
  const port = ctx.panel.sftp.status().listenPort;
  assert.ok(port);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-sftp-client-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const askpass = path.join(dir, 'askpass.sh');
  writeFileSync(askpass, '#!/bin/sh\necho "$SFTP_TEST_PASSWORD"\n');
  chmodSync(askpass, 0o755);
  const sftp = (login, password, commands) =>
    new Promise((resolve) => {
      const child = spawn(
        'sftp',
        ['-q', '-oStrictHostKeyChecking=no', '-oUserKnownHostsFile=/dev/null', '-oPreferredAuthentications=password', '-oNumberOfPasswordPrompts=1', '-P', String(port), `${login}@127.0.0.1`],
        { cwd: dir, env: { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: ':0', SFTP_TEST_PASSWORD: password }, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out }));
      child.stdin.end(commands);
    });

  let r = await sftp(`admin.${app.id}`, 'motdepasse123', 'get index.js copie.js\nput copie.js envoye.js\nls\n');
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(path.join(dir, 'copie.js'), 'utf8'), 'console.log("salut")\n');
  assert.ok(existsSync(path.join(app.dir, 'envoye.js')));
  // mauvais mot de passe, compte sans accès à l'application, application inconnue : refusés
  for (const [login, password] of [[`admin.${app.id}`, 'faux'], [`bob.${app.id}`, 'motdepasse456'], ['admin.inconnue-0000', 'motdepasse123']]) {
    r = await sftp(login, password, 'ls\n');
    assert.notEqual(r.code, 0, `${login} devrait être refusé`);
  }
  // accès donné à bob : il entre
  await ctx.request('POST', `/api/apps/${app.id}/members`, { body: { userId: ctx.panel.store.data.users.find((u) => u.username === 'bob').id } });
  r = await sftp(`bob.${app.id}`, 'motdepasse456', 'ls\n');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /envoye\.js/);
  // journal : connexions et refus
  const labels = ctx.panel.audit.entries.map((e) => e.label);
  assert.ok(labels.includes('Connexion SFTP'));
  assert.ok(labels.includes('Échec de connexion SFTP'));
  // désactivé : plus rien n'écoute
  res = await ctx.request('PATCH', '/api/sftp', { body: { enabled: false } });
  assert.equal(res.data.running, false);
});

test('SFTP avec un domaine : DNS uniquement vers la box, port ouvert, conflits, plage de ports', async (t) => {
  const http = await import('node:http');
  const ACC = 'c'.repeat(32);
  let records = [];
  let nextId = 1;
  const cf = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      const url = new URL(req.url, 'http://x');
      const p = url.pathname;
      const send = (result) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, errors: [], result }));
      };
      if (p === '/zones') return send([{ id: 'z1', name: 'monsite.fr', status: 'active', account: { id: ACC, name: 'Compte' } }]);
      if (p.endsWith('/configurations')) return send({});
      const one = /^\/zones\/z1\/dns_records\/(.+)$/.exec(p);
      if (one && req.method === 'DELETE') {
        records = records.filter((r) => r.id !== one[1]);
        return send({ id: one[1] });
      }
      if (one && req.method === 'PUT') {
        records = records.map((r) => (r.id === one[1] ? { id: r.id, ...JSON.parse(body) } : r));
        return send({});
      }
      if (p === '/zones/z1/dns_records' && req.method === 'POST') {
        const r = { id: `r${nextId++}`, ...JSON.parse(body) };
        records.push(r);
        return send(r);
      }
      if (p === '/zones/z1/dns_records') return send(records.filter((r) => !url.searchParams.get('name') || r.name === url.searchParams.get('name')));
      res.writeHead(404);
      res.end('{}');
    });
  });
  const ipServer = http.createServer((req, res) => res.end('ip=203.0.113.7\n'));
  await Promise.all([new Promise((r) => cf.listen(0, '127.0.0.1', r)), new Promise((r) => ipServer.listen(0, '127.0.0.1', r))]);
  Object.assign(process.env, { ASTRA_CLOUDFLARE_API: `http://127.0.0.1:${cf.address().port}`, ASTRA_PUBLIC_IP_URL: `http://127.0.0.1:${ipServer.address().port}/` });
  const ctx = await startTestPanel();
  t.after(async () => {
    delete process.env.ASTRA_CLOUDFLARE_API;
    delete process.env.ASTRA_PUBLIC_IP_URL;
    await ctx.close();
    cf.close();
    ipServer.close();
  });
  await ctx.setupAdmin();
  ctx.panel.tunnel.save({ mode: 'api', enabled: true, api: { apiToken: 'jeton-valide-0123456789abcdef', accountId: ACC, accountName: 'Compte', tunnelId: 'tunnel-1', tunnelName: 't', tunnelToken: '' } });
  ctx.panel.store.data.settings.sftp.port = 50222;
  const mine = () => records.filter((r) => r.comment === 'Géré par AstraPanel').map((r) => [r.type, r.name, r.content, r.proxied]);

  // domaine : enregistrement A « DNS uniquement » vers l'IP publique, sans SRV ; port SFTP à ouvrir sur la box
  let res = await ctx.request('PATCH', '/api/sftp', { body: { domain: 'sftp.monsite.fr' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.equal(res.data.domain, 'sftp.monsite.fr');
  assert.equal(res.data.tunnel?.ok, true, JSON.stringify(res.data.tunnel));
  assert.deepEqual(mine(), [['A', 'sftp.monsite.fr', '203.0.113.7', false]]);
  assert.equal(res.data.dns.status, 'ok');
  const entry = ctx.panel.ports.desired().find((e) => e.key === 'sftp');
  assert.deepEqual(entry.mappings, [{ proto: 'tcp', port: 50222, lanPort: 50222 }]);
  assert.equal((await ctx.request('GET', '/api/tunnel')).data.lastSync.routes.find((r) => r.hostname === 'sftp.monsite.fr').kind, 'sftp');

  // un seul usage par domaine : ni une application, ni le panel ne peuvent prendre celui du SFTP (et inversement)
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Site', type: 'static', source: 'empty', domains: 'sftp.monsite.fr' } });
  assert.equal(res.status, 409);
  assert.match(res.data.error, /utilisé par le SFTP/);
  assert.equal((await ctx.request('PATCH', '/api/settings', { body: { panelDomain: 'sftp.monsite.fr' } })).status, 409);
  await ctx.request('POST', '/api/apps', { body: { name: 'Blog', type: 'static', source: 'empty', domains: 'blog.monsite.fr' } });
  assert.equal((await ctx.request('PATCH', '/api/sftp', { body: { domain: 'blog.monsite.fr' } })).status, 409);
  assert.equal((await ctx.request('PATCH', '/api/sftp', { body: { domain: 'a.monsite.fr, b.monsite.fr' } })).status, 400);

  // IPv4 partagée : un port hors de la plage de la box est refusé dès qu'un domaine est réglé
  ctx.panel.store.data.settings.ports.portRange = [49152, 65535];
  res = await ctx.request('PATCH', '/api/sftp', { body: { port: 2022 } });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /49152 à 65535/);

  // domaine retiré : l'enregistrement disparaît, le port n'est plus à ouvrir
  res = await ctx.request('PATCH', '/api/sftp', { body: { domain: '' } });
  assert.equal(res.status, 200);
  assert.ok(!records.some((r) => r.name === 'sftp.monsite.fr'));
  assert.ok(records.some((r) => r.name === 'blog.monsite.fr'), 'le site garde son domaine');
  assert.equal(ctx.panel.ports.desired().some((e) => e.key === 'sftp'), false);
  // comme pour les serveurs de jeux, un port hors de la plage est refusé, même sans domaine
  assert.equal((await ctx.request('PATCH', '/api/sftp', { body: { port: 2022 } })).status, 400);
  assert.deepEqual((await ctx.request('GET', '/api/sftp')).data.range, [49152, 65535]);

  // la box n'ouvre qu'une plage (IPv4 partagée) et le port SFTP n'en fait pas partie : un port libre de la plage
  // est choisi tout seul (52022 pour 2022, ou le premier port libre de la plage si 52022 est déjà pris sur la machine)
  ctx.panel.store.data.settings.sftp.port = 2022;
  ctx.panel.store.data.settings.sftp.domain = 'sftp.monsite.fr';
  const preferred = await ctx.panel.sftp.portAvailable(52022);
  const fitted = await ctx.panel.sftp.fitPort();
  if (preferred) assert.equal(fitted, 52022);
  else assert.ok(fitted >= 49152 && fitted <= 65535 && fitted !== 52022);
  res = await ctx.request('GET', '/api/sftp');
  assert.equal(res.data.port, fitted);
  assert.equal(res.data.running, true);
  assert.equal(res.data.listenPort, fitted);
  assert.deepEqual(ctx.panel.ports.desired().find((e) => e.key === 'sftp').mappings[0].port, fitted);
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Port SFTP changé' && e.detail.includes(`2022 → ${fitted}`)));
  assert.equal(await ctx.panel.sftp.fitPort(), null, 'déjà dans la plage : rien ne change');
});
