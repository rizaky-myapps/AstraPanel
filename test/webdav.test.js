import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { parseDavPath } from '../src/webdav.js';
import { startTestPanel } from './helpers.js';

test('lecteur réseau : chemins décodés, rien qui remonte', () => {
  assert.deepEqual(parseDavPath('/dav'), { appId: null, rel: '' });
  assert.deepEqual(parseDavPath('/dav/'), { appId: null, rel: '' });
  assert.deepEqual(parseDavPath('/dav/bot-1a2b/Nouveau%20dossier/%C3%A9t%C3%A9.txt'), { appId: 'bot-1a2b', rel: 'Nouveau dossier/été.txt' });
  for (const bad of ['/dav/bot/..%2F..%2Fetc', '/dav/bot/a%5Cb', '/dav/bot/%2e%2e', '/dav/bot/%00', '/dav/bot/%E0%A4%A']) {
    assert.throws(() => parseDavPath(bad), /Chemin invalide/, bad);
  }
});

test('lecteur réseau (WebDAV) : comme Windows, droits des comptes, confinement, réglage', async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const { app } = (await ctx.request('POST', '/api/apps', { body: { name: 'Bot', type: 'bot', source: 'empty' } })).data;
  writeFileSync(path.join(app.dir, 'index.js'), 'console.log("salut")\n');
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });

  const basic = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`;
  const ADMIN = basic('admin', 'motdepasse123');
  const dav = async (method, url, { auth = ADMIN, headers = {}, body } = {}) => {
    const res = await fetch(ctx.base + url, { method, headers: { ...(auth ? { Authorization: auth } : {}), ...headers }, body });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const base = `/dav/${app.id}`;

  // Windows commence par OPTIONS (sans identifiants), aussi à la racine du site
  for (const url of [base, '/']) {
    const r = await dav('OPTIONS', url, { auth: null });
    assert.equal(r.status, 200, url);
    assert.match(r.headers.get('dav'), /\b2\b/);
    assert.match(r.headers.get('allow'), /PROPFIND/);
  }
  assert.equal((await dav('PROPFIND', '/', { auth: null, headers: { Depth: '0' } })).status, 207);
  // le panel reste servi normalement à la racine
  assert.equal((await fetch(`${ctx.base}/`)).status, 200);

  // identifiants demandés, puis refusés s'ils sont faux
  let r = await dav('PROPFIND', base, { auth: null, headers: { Depth: '0' } });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /^Basic realm="AstraPanel"/);
  assert.equal((await dav('PROPFIND', base, { auth: basic('admin', 'faux'), headers: { Depth: '0' } })).status, 401);
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Échec de connexion au lecteur réseau'));

  // contenu du dossier, avec l'espace libre du disque
  r = await dav('PROPFIND', `${base}/`, { headers: { Depth: '1' } });
  assert.equal(r.status, 207);
  assert.match(r.headers.get('content-type'), /application\/xml/);
  assert.ok(r.text.includes(`<D:href>${base}/index.js</D:href>`));
  assert.ok(r.text.includes('<D:getcontentlength>21</D:getcontentlength>'));
  assert.match(r.text, /<D:quota-available-bytes>\d+<\/D:quota-available-bytes>/);
  assert.match(r.text, /<D:getlastmodified>\w{3}, \d{2} \w{3} \d{4} [\d:]{8} GMT<\/D:getlastmodified>/);
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Connexion au lecteur réseau' && e.app?.id === app.id));
  // /dav/ : les applications du compte
  r = await dav('PROPFIND', '/dav/', { headers: { Depth: '1' } });
  assert.equal(r.status, 207);
  assert.ok(r.text.includes(`<D:href>${base}/</D:href>`));

  // copie d'un fichier par l'Explorateur : dossier, verrou (crée le fichier vide), contenu, dates, déverrouillage
  assert.equal((await dav('MKCOL', `${base}/Nouveau%20dossier`)).status, 201);
  assert.equal((await dav('MKCOL', `${base}/Nouveau%20dossier`)).status, 405);
  assert.equal((await dav('MKCOL', `${base}/absent/sous`)).status, 409);
  const file = `${base}/Nouveau%20dossier/%C3%A9t%C3%A9.txt`;
  const lockBody = '<?xml version="1.0" encoding="utf-8" ?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>PC\\admin</D:href></D:owner></D:lockinfo>';
  r = await dav('LOCK', file, { headers: { Depth: '0', Timeout: 'Second-3600', 'Content-Type': 'text/xml' }, body: lockBody });
  assert.equal(r.status, 201);
  const token = r.headers.get('lock-token');
  assert.match(token, /^<opaquelocktoken:[0-9a-f-]+>$/);
  assert.ok(r.text.includes('<D:href>PC\\admin</D:href>'));
  assert.equal(readFileSync(path.join(app.dir, 'Nouveau dossier', 'été.txt'), 'utf8'), '');
  // renouvellement du verrou : même jeton
  r = await dav('LOCK', file, { headers: { If: `(${token})` } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('lock-token'), token);
  assert.equal((await dav('PUT', file, { headers: { 'If': `(${token})` }, body: 'Bonjour 🌞' })).status, 204);
  const patch =
    '<?xml version="1.0" encoding="utf-8" ?><D:propertyupdate xmlns:D="DAV:" xmlns:Z="urn:schemas-microsoft-com:"><D:set><D:prop>' +
    '<Z:Win32CreationTime>Mon, 01 Jun 2026 10:00:00 GMT</Z:Win32CreationTime><Z:Win32LastModifiedTime>Mon, 01 Jun 2026 10:00:00 GMT</Z:Win32LastModifiedTime>' +
    '<Z:Win32FileAttributes>00000020</Z:Win32FileAttributes></D:prop></D:set></D:propertyupdate>';
  r = await dav('PROPPATCH', file, { headers: { 'Content-Type': 'text/xml' }, body: patch });
  assert.equal(r.status, 207);
  assert.ok(r.text.includes('<Z:Win32LastModifiedTime xmlns:Z="urn:schemas-microsoft-com:"/>'));
  assert.equal(statSync(path.join(app.dir, 'Nouveau dossier', 'été.txt')).mtime.toISOString(), '2026-06-01T10:00:00.000Z');
  assert.equal((await dav('UNLOCK', file, { headers: { 'Lock-Token': token } })).status, 204);

  // lecture : fichier entier et morceau ; toujours téléchargé, jamais affiché ni exécuté par le navigateur
  r = await dav('GET', file);
  assert.equal(r.status, 200);
  assert.equal(r.text, 'Bonjour 🌞');
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  assert.match(r.headers.get('content-disposition'), /^attachment;/);
  assert.match(r.headers.get('content-security-policy'), /sandbox/);
  r = await dav('GET', file, { headers: { Range: 'bytes=0-6' } });
  assert.equal(r.status, 206);
  assert.equal(r.text, 'Bonjour');
  assert.equal((await dav('GET', file, { headers: { Range: 'bytes=900-' } })).status, 416);
  r = await dav('HEAD', `${base}/index.js`);
  assert.equal(r.headers.get('content-length'), '21');
  // aucun fichier temporaire laissé ni affiché
  assert.deepEqual(readdirSync(path.join(app.dir, 'Nouveau dossier')), ['été.txt']);

  // copie, remplacement refusé puis accepté, déplacement, suppression
  const dest = (p) => ({ Destination: `https://panel.monsite.fr${base}/${p}` });
  assert.equal((await dav('COPY', `${base}/index.js`, { headers: dest('copie.js') })).status, 201);
  assert.equal((await dav('COPY', `${base}/index.js`, { headers: { ...dest('copie.js'), Overwrite: 'F' } })).status, 412);
  assert.equal((await dav('COPY', `${base}/index.js`, { headers: dest('copie.js') })).status, 204);
  assert.equal((await dav('COPY', `${base}/Nouveau%20dossier`, { headers: dest('Dossier%202') })).status, 201);
  assert.equal(readFileSync(path.join(app.dir, 'Dossier 2', 'été.txt'), 'utf8'), 'Bonjour 🌞');
  assert.equal((await dav('MOVE', `${base}/copie.js`, { headers: dest('Dossier%202/deplace.js') })).status, 201);
  assert.ok(!existsSync(path.join(app.dir, 'copie.js')));
  assert.ok(existsSync(path.join(app.dir, 'Dossier 2', 'deplace.js')));
  assert.equal((await dav('MOVE', `${base}/Dossier%202`, { headers: dest('Dossier%202/dedans') })).status, 409);
  // vers un dossier qui la contient (remplacé) : refusé, rien n'est supprimé
  for (const m of ['MOVE', 'COPY']) assert.equal((await dav(m, `${base}/Dossier%202/deplace.js`, { headers: dest('Dossier%202') })).status, 403);
  assert.ok(existsSync(path.join(app.dir, 'Dossier 2', 'deplace.js')));
  assert.equal((await dav('DELETE', `${base}/Dossier%202`)).status, 204);
  assert.ok(!existsSync(path.join(app.dir, 'Dossier 2')));
  assert.equal((await dav('DELETE', `${base}/inexistant.txt`)).status, 404);

  // le dossier de l'application lui-même ne se supprime pas, ne se déplace pas ; pas de destination hors du lecteur
  assert.equal((await dav('DELETE', `${base}/`)).status, 403);
  assert.equal((await dav('MOVE', `${base}/`, { headers: dest('ailleurs') })).status, 403);
  assert.equal((await dav('MOVE', `${base}/index.js`, { headers: { Destination: 'https://panel.monsite.fr/api/apps' } })).status, 400);
  assert.equal((await dav('PUT', `${base}/..%2F..%2Fdb.json`, { body: 'x' })).status, 400);

  // liens symboliques : jamais de lecture ni d'écriture en dehors du dossier
  const outside = mkdtempSync(path.join(os.tmpdir(), 'astra-dav-dehors-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  symlinkSync(outside, path.join(app.dir, 'lien'));
  symlinkSync(path.join(outside, 'cree.txt'), path.join(app.dir, 'piege.txt'));
  assert.equal((await dav('GET', `${base}/lien/secret.txt`)).status, 403);
  assert.equal((await dav('PUT', `${base}/lien/nouveau.txt`, { body: 'x' })).status, 403);
  assert.equal((await dav('PUT', `${base}/piege.txt`, { body: 'x' })).status, 204);
  assert.ok(!existsSync(path.join(outside, 'cree.txt')), 'rien d’écrit en dehors');
  assert.ok(lstatSync(path.join(app.dir, 'piege.txt')).isFile(), 'le lien est remplacé par un vrai fichier');
  assert.equal((await dav('COPY', `${base}/lien`, { headers: dest('copie-lien') })).status, 201);
  assert.ok(lstatSync(path.join(app.dir, 'copie-lien')).isSymbolicLink(), 'lien copié tel quel, contenu extérieur jamais copié');
  assert.equal((await dav('DELETE', `${base}/lien`)).status, 204);
  assert.ok(existsSync(path.join(outside, 'secret.txt')), 'seul le lien est supprimé');

  // droits : bob n'a pas accès à l'application, puis l'obtient
  const BOB = basic('bob', 'motdepasse456');
  assert.equal((await dav('PROPFIND', base, { auth: BOB, headers: { Depth: '0' } })).status, 404);
  r = await dav('PROPFIND', '/dav/', { auth: BOB, headers: { Depth: '1' } });
  assert.ok(!r.text.includes(app.id));
  const bob = ctx.panel.store.data.users.find((u) => u.username === 'bob');
  await ctx.request('POST', `/api/apps/${app.id}/members`, { body: { userId: bob.id } });
  assert.equal((await dav('PROPFIND', base, { auth: BOB, headers: { Depth: '0' } })).status, 207);

  // mot de passe changé : l'ancien ne passe plus, même s'il venait d'être vérifié
  await ctx.panel.auth.updateUser(bob, { password: 'nouveaumdp789' });
  assert.equal((await dav('PROPFIND', base, { auth: BOB, headers: { Depth: '0' } })).status, 401);
  assert.equal((await dav('PROPFIND', base, { auth: basic('bob', 'nouveaumdp789'), headers: { Depth: '0' } })).status, 207);

  // disque de l'application absent : rien n'est servi
  const ready = ctx.panel.apps.storageReady;
  ctx.panel.apps.storageReady = () => false;
  r = await dav('PROPFIND', base, { headers: { Depth: '0' } });
  assert.equal(r.status, 503);
  assert.match(r.text, /pas branché/);
  ctx.panel.apps.storageReady = ready;

  // adresse : pour tous les comptes ; https://<domaine du panel>/dav/ une fois le domaine réglé
  r = await ctx.request('GET', '/api/webdav');
  assert.equal(r.data.enabled, true);
  assert.equal(r.data.url, null);
  // adresse du réseau local : directement vers la machine (sans Cloudflare ni limite de 100 Mo)
  if (r.data.local) assert.match(r.data.local, /^http:\/\/[\d.]+:\d+\/dav\/$/);
  assert.equal(r.data.internetLimit, 100 * 1000 * 1000);
  await ctx.request('PATCH', '/api/settings', { body: { panelDomain: 'panel.monsite.fr' } });
  assert.equal((await ctx.request('GET', '/api/webdav')).data.url, 'https://panel.monsite.fr/dav/');

  // désactivé par un administrateur : plus rien sous /dav/
  r = await ctx.request('PATCH', '/api/webdav', { body: { enabled: false } });
  assert.equal(r.data.enabled, false);
  assert.ok(ctx.panel.audit.entries.some((e) => e.label === 'Lecteur réseau désactivé'));
  assert.equal((await dav('PROPFIND', base, { headers: { Depth: '0' } })).status, 404);
  assert.equal((await dav('OPTIONS', '/', { auth: null })).headers.get('dav'), null);
  await ctx.request('PATCH', '/api/webdav', { body: { enabled: true } });

  // trop d'essais : bloqué pendant 15 minutes
  for (let i = 0; i < 10; i++) await dav('PROPFIND', base, { auth: basic('admin', `faux${i}`), headers: { Depth: '0' } });
  assert.equal((await dav('PROPFIND', base, { auth: basic('admin', 'encorefaux'), headers: { Depth: '0' } })).status, 429);
});

test('lecteur réseau : réglage réservé aux administrateurs', async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  await ctx.request('POST', '/api/users', { body: { username: 'bob', password: 'motdepasse456', role: 'user' } });
  await ctx.request('POST', '/api/auth/logout');
  await ctx.request('POST', '/api/auth/login', { body: { username: 'bob', password: 'motdepasse456' } });
  assert.equal((await ctx.request('GET', '/api/webdav')).status, 200);
  assert.equal((await ctx.request('PATCH', '/api/webdav', { body: { enabled: false } })).status, 403);
});
