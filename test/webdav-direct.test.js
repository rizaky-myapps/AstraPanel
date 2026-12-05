import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { buildCsr, dnsChallengeValue, newKey } from '../src/acme.js';
import { firstLanIpv4 } from '../src/nat/lan.js';
import { startTestPanel, waitFor } from './helpers.js';

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const pem = (der, label) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

test('Let’s Encrypt : demande de certificat (CSR) pour plusieurs noms, valeur du défi DNS', { skip: !hasOpenssl && 'openssl absent' }, () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'astra-csr-'));
  const key = newKey();
  writeFileSync(path.join(dir, 'req.pem'), pem(buildCsr(['disque.monsite.fr', 'local.disque.monsite.fr'], key), 'CERTIFICATE REQUEST'));
  // openssl vérifie la signature et lit le contenu
  const out = execFileSync('openssl', ['req', '-in', path.join(dir, 'req.pem'), '-verify', '-noout', '-text'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(out, /CN\s*=\s*disque\.monsite\.fr/);
  assert.match(out, /DNS:disque\.monsite\.fr, DNS:local\.disque\.monsite\.fr/);
  assert.match(out, /prime256v1|P-256/);
  // défi dns-01 : base64url(SHA-256(jeton.empreinte de la clé du compte)), 43 caractères
  assert.match(dnsChallengeValue('jeton', key), /^[A-Za-z0-9_-]{43}$/);
});

// Faux Let's Encrypt (ACME, RFC 8555) : vérifie chaque requête signée (nonce, adresse, signature ES256), valide les défis
// dns-01 en lisant les enregistrements TXT du faux Cloudflare, et signe le certificat avec une autorité de test.
function fakeAcme({ txt, caDir }) {
  const nonces = new Set();
  const accounts = new Map();
  const authz = new Map();
  let order = null;
  let base = '';
  const nonce = () => {
    const n = crypto.randomBytes(12).toString('base64url');
    nonces.add(n);
    return n;
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      const send = (status, body, headers = {}) => {
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        res.writeHead(status, { 'Replay-Nonce': nonce(), 'Content-Type': typeof body === 'string' ? 'application/pem-certificate-chain' : 'application/json', ...headers });
        res.end(text);
      };
      const url = `${base}${req.url}`;
      if (req.url === '/directory') return send(200, { newNonce: `${base}/nonce`, newAccount: `${base}/acct`, newOrder: `${base}/order` });
      if (req.url === '/nonce') return send(200, '');
      // requête signée
      const jws = JSON.parse(raw);
      const header = JSON.parse(Buffer.from(jws.protected, 'base64url'));
      if (!nonces.delete(header.nonce)) return send(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'nonce' });
      if (header.url !== url || header.alg !== 'ES256') return send(400, { type: 'urn:ietf:params:acme:error:malformed', detail: 'url/alg' });
      const jwk = header.jwk || accounts.get(header.kid);
      if (!jwk) return send(400, { type: 'urn:ietf:params:acme:error:accountDoesNotExist' });
      const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      const ok = crypto.verify('sha256', Buffer.from(`${jws.protected}.${jws.payload}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(jws.signature, 'base64url'));
      if (!ok) return send(400, { type: 'urn:ietf:params:acme:error:malformed', detail: 'signature' });
      const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, 'base64url')) : null;
      if (req.url === '/acct') {
        assert.equal(payload.termsOfServiceAgreed, true);
        assert.equal(payload.contact, undefined, 'aucune adresse e-mail envoyée');
        accounts.set(`${base}/acct/1`, jwk);
        return send(201, { status: 'valid' }, { Location: `${base}/acct/1` });
      }
      if (!header.kid) return send(400, { type: 'urn:ietf:params:acme:error:malformed', detail: 'kid attendu' });
      if (req.url === '/order') {
        payload.identifiers.forEach((id, i) => authz.set(i, { identifier: id, status: 'pending', token: crypto.randomBytes(16).toString('base64url') }));
        order = { status: 'pending', identifiers: payload.identifiers, authorizations: payload.identifiers.map((_, i) => `${base}/authz/${i}`), finalize: `${base}/finalize` };
        return send(201, order, { Location: `${base}/order/1` });
      }
      const a = /^\/(authz|chall)\/(\d+)$/.exec(req.url);
      if (a) {
        const z = authz.get(Number(a[2]));
        if (a[1] === 'chall') {
          // le défi : l'enregistrement TXT doit être là, avec la bonne valeur
          const thumb = crypto.createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest('base64url');
          const want = crypto.createHash('sha256').update(`${z.token}.${thumb}`).digest('base64url');
          z.status = txt().some((r) => r.name === `_acme-challenge.${z.identifier.value}` && r.content === want) ? 'valid' : 'invalid';
          if (z.status === 'invalid') z.error = { detail: `TXT absent pour ${z.identifier.value}` };
          if ([...authz.values()].every((x) => x.status === 'valid')) order.status = 'ready';
          return send(200, { type: 'dns-01', status: z.status, url, token: z.token });
        }
        return send(200, { status: z.status, identifier: z.identifier, challenges: [{ type: 'http-01', url: `${base}/x`, token: 'x' }, { type: 'dns-01', url: `${base}/chall/${a[2]}`, token: z.token, ...(z.error ? { error: z.error } : {}) }] });
      }
      if (req.url === '/finalize') {
        if (order.status !== 'ready') return send(403, { type: 'urn:ietf:params:acme:error:orderNotReady' });
        writeFileSync(path.join(caDir, 'req.pem'), pem(Buffer.from(payload.csr, 'base64url'), 'CERTIFICATE REQUEST'));
        execFileSync('openssl', ['x509', '-req', '-in', path.join(caDir, 'req.pem'), '-CA', path.join(caDir, 'ca.pem'), '-CAkey', path.join(caDir, 'ca.key'), '-set_serial', '7', '-days', '90', '-copy_extensions', 'copy', '-out', path.join(caDir, 'cert.pem')], { stdio: 'ignore' });
        order = { ...order, status: 'valid', certificate: `${base}/cert` };
        return send(200, order);
      }
      if (req.url === '/order/1') return send(200, order);
      if (req.url === '/cert') {
        assert.equal(req.headers.accept, 'application/pem-certificate-chain');
        return send(200, readFileSync(path.join(caDir, 'cert.pem'), 'utf8') + readFileSync(path.join(caDir, 'ca.pem'), 'utf8'));
      }
      return send(404, { type: 'urn:ietf:params:acme:error:malformed' });
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({ server, directory: `${base}/directory` });
    }),
  );
}

// PROPFIND en HTTPS vers le lecteur réseau, avec le nom demandé (le certificat doit le couvrir)
function propfind(port, servername, ca, auth) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: '127.0.0.1', port, servername, ca, method: 'PROPFIND', path: '/dav/', headers: { Depth: '1', Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } },
      (res) => {
        let body = '';
        res.on('data', (d) => (body += d)).on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('Lecteur réseau en accès direct : certificat Let’s Encrypt (DNS Cloudflare), HTTPS chez soi et depuis Internet', { skip: !hasOpenssl && 'openssl absent' }, async (t) => {
  // autorité de test (le faux Let's Encrypt signe avec elle)
  const caDir = mkdtempSync(path.join(os.tmpdir(), 'astra-ca-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', path.join(caDir, 'ca.key'), '-out', path.join(caDir, 'ca.pem'), '-days', '2', '-subj', '/CN=Fausse autorite AstraPanel'], { stdio: 'ignore' });
  const ca = readFileSync(path.join(caDir, 'ca.pem'));

  // faux Cloudflare : zone monsite.fr, enregistrements A et TXT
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
      if (p === '/zones/z1/dns_records') {
        const q = url.searchParams;
        return send(records.filter((r) => (!q.get('name') || r.name === q.get('name')) && (!q.get('type') || r.type === q.get('type'))));
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  const ipServer = http.createServer((req, res) => res.end('ip=203.0.113.7\n'));
  await Promise.all([new Promise((r) => cf.listen(0, '127.0.0.1', r)), new Promise((r) => ipServer.listen(0, '127.0.0.1', r))]);
  const acme = await fakeAcme({ txt: () => records.filter((r) => r.type === 'TXT'), caDir });
  Object.assign(process.env, {
    ASTRA_CLOUDFLARE_API: `http://127.0.0.1:${cf.address().port}`,
    ASTRA_PUBLIC_IP_URL: `http://127.0.0.1:${ipServer.address().port}/`,
    ASTRA_ACME_DIRECTORY: acme.directory,
    ASTRA_ACME_DNS_WAIT: '0',
  });
  const ctx = await startTestPanel();
  t.after(async () => {
    for (const k of ['ASTRA_CLOUDFLARE_API', 'ASTRA_PUBLIC_IP_URL', 'ASTRA_ACME_DIRECTORY', 'ASTRA_ACME_DNS_WAIT']) delete process.env[k];
    await ctx.close();
    cf.close();
    ipServer.close();
    acme.server.close();
  });
  await ctx.setupAdmin();

  // sans tunnel « géré depuis le panel » : pas de certificat possible, c'est dit
  const free = await new Promise((r) => {
    const s = http.createServer().listen(0, () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });
  let res = await ctx.request('PATCH', '/api/webdav', { body: { domain: 'disque.monsite.fr', port: free } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  await waitFor(async () => (await ctx.request('GET', '/api/webdav/direct')).data.cert?.status === 'error');
  assert.match((await ctx.request('GET', '/api/webdav/direct')).data.cert.error, /Géré depuis le panel/);
  assert.equal((await ctx.request('GET', '/api/webdav')).data.direct, null);

  // tunnel géré depuis le panel : noms créés chez Cloudflare, certificat demandé et obtenu, serveur HTTPS lancé
  ctx.panel.tunnel.save({ mode: 'api', enabled: true, api: { apiToken: 'jeton-valide-0123456789abcdef', accountId: ACC, accountName: 'Compte', tunnelId: 'tunnel-1', tunnelName: 't', tunnelToken: '' } });
  res = await ctx.request('POST', '/api/webdav/cert', { body: {} });
  assert.equal(res.status, 200);
  await ctx.panel.tunnel.sync();
  const lan = firstLanIpv4();
  const a = () => records.filter((r) => r.type === 'A').map((r) => [r.name, r.content, r.proxied]);
  assert.deepEqual(a(), [['disque.monsite.fr', '203.0.113.7', false], ...(lan ? [['local.disque.monsite.fr', lan, false]] : [])]);
  const direct = await waitFor(async () => {
    const d = (await ctx.request('GET', '/api/webdav/direct')).data;
    return d.running && d.cert?.status === 'ok' ? d : null;
  });
  assert.equal(direct.url, `https://disque.monsite.fr:${free}/dav/`);
  assert.equal(direct.localUrl, `https://local.disque.monsite.fr:${free}/dav/`);
  assert.ok(direct.cert.validTo > Date.now() + 80 * 86400_000);
  assert.deepEqual(records.filter((r) => r.type === 'TXT'), [], 'enregistrements de validation retirés');
  const status = (await ctx.request('GET', '/api/webdav')).data;
  assert.equal(status.direct, direct.url);
  assert.equal(status.directLocal, direct.localUrl);
  assert.equal(status.local, undefined, 'plus d’adresse http');
  // port à ouvrir sur la box
  assert.deepEqual(ctx.panel.ports.desired().find((e) => e.key === 'webdav').mappings, [{ proto: 'tcp', port: free, lanPort: free }]);

  // HTTPS avec un certificat valable pour les deux noms ; mot de passe du compte exigé ; rien d'autre que /dav/
  for (const name of ['disque.monsite.fr', 'local.disque.monsite.fr']) {
    const r = await propfind(free, name, ca, 'admin:motdepasse123');
    assert.equal(r.status, 207, `${name} : ${r.body}`);
  }
  assert.equal((await propfind(free, 'disque.monsite.fr', ca, 'admin:faux')).status, 401);
  await assert.rejects(propfind(free, 'autre.monsite.fr', ca, 'admin:motdepasse123'), /altnames|Hostname/i);

  // certificat encore valable : pas de nouvelle demande
  assert.equal(ctx.panel.directDav.needsCert(), false);
  assert.equal(ctx.panel.directDav.needsCert(Date.now() + 70 * 86400_000), true, 'renouvelé au dernier tiers');

  // domaine pris par le lecteur réseau (et son nom local) : refusé ailleurs
  assert.equal((await ctx.request('PATCH', '/api/sftp', { body: { domain: 'local.disque.monsite.fr' } })).status, 409);

  // domaine retiré : serveur arrêté, enregistrements retirés, plus de port à ouvrir
  res = await ctx.request('PATCH', '/api/webdav', { body: { domain: '' } });
  assert.equal(res.status, 200);
  assert.equal(ctx.panel.directDav.status().running, false);
  assert.deepEqual(a(), []);
  assert.equal(ctx.panel.ports.desired().some((e) => e.key === 'webdav'), false);
});
