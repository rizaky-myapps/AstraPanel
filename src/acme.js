import crypto from 'node:crypto';

// Client ACME (RFC 8555) pour Let's Encrypt, sans dépendance : certificat gratuit pour un nom de domaine, validé par un
// enregistrement DNS TXT (défi dns-01) créé par le panel chez Cloudflare. Aucun port à ouvrir pour la validation.
// Clés ECDSA P-256 (compte et certificat), signatures ES256.

export const LETSENCRYPT = 'https://acme-v02.api.letsencrypt.org/directory';
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Demande de certificat (PKCS#10) en DER -----------------------------------------------------------
function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
};
const seq = (...parts) => tlv(0x30, ...parts);
const set = (...parts) => tlv(0x31, ...parts);
function oid(dotted) {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const bytes = [];
    for (let v = n; ; v = Math.floor(v / 128)) {
      bytes.unshift(v % 128);
      if (v < 128) break;
    }
    for (let i = 0; i < bytes.length - 1; i++) bytes[i] |= 0x80;
    out.push(...bytes);
  }
  return tlv(0x06, Buffer.from(out));
}

// CSR pour un ou plusieurs noms de domaine (sujet CN = le premier, extension subjectAltName = tous), signée par la clé
// du certificat
export function buildCsr(domains, privateKey) {
  const names = [].concat(domains);
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const subject = seq(set(seq(oid('2.5.4.3'), tlv(0x0c, Buffer.from(names[0])))));
  const san = seq(...names.map((n) => tlv(0x82, Buffer.from(n)))); // GeneralNames : [2] dNSName
  const extensions = seq(seq(oid('2.5.29.17'), tlv(0x04, san)));
  const attributes = tlv(0xa0, seq(oid('1.2.840.113549.1.9.14'), set(extensions)));
  const info = seq(tlv(0x02, Buffer.from([0])), subject, spki, attributes);
  const signature = crypto.sign('sha256', info, privateKey); // ECDSA, signature DER
  return seq(info, seq(oid('1.2.840.10045.4.3.2')), tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

// ---- Clés ----------------------------------------------------------------------------------------------
export const newKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
export const keyPem = (key) => key.export({ type: 'pkcs8', format: 'pem' });

function jwkOf(key) {
  const { crv, kty, x, y } = crypto.createPublicKey(key).export({ format: 'jwk' });
  return { crv, kty, x, y };
}
// empreinte de la clé du compte (RFC 7638), dans la réponse au défi
export function thumbprint(key) {
  const { crv, kty, x, y } = jwkOf(key);
  return b64url(crypto.createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest());
}
// valeur de l'enregistrement TXT _acme-challenge pour un défi dns-01
export const dnsChallengeValue = (token, accountKey) => b64url(crypto.createHash('sha256').update(`${token}.${thumbprint(accountKey)}`).digest());

// ---- Échanges avec le serveur ACME ----------------------------------------------------------------------
export class AcmeClient {
  constructor({ directoryUrl = LETSENCRYPT, accountKey, log = () => {} }) {
    Object.assign(this, { directoryUrl, accountKey, log });
    this.nonce = null;
    this.kid = null;
    this.dir = null;
  }

  async directory() {
    if (!this.dir) {
      const res = await fetch(this.directoryUrl, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`Let's Encrypt injoignable (${res.status})`);
      this.dir = await res.json();
    }
    return this.dir;
  }

  async newNonce() {
    const res = await fetch((await this.directory()).newNonce, { method: 'HEAD', signal: AbortSignal.timeout(20_000) });
    return res.headers.get('replay-nonce');
  }

  // Requête signée (JWS). payload null : « POST-as-GET » (lecture d'une ressource)
  async post(url, payload, { retry = true, accept = null } = {}) {
    const nonce = this.nonce || (await this.newNonce());
    this.nonce = null;
    const header = { alg: 'ES256', nonce, url, ...(this.kid ? { kid: this.kid } : { jwk: jwkOf(this.accountKey) }) };
    const protectedB64 = b64url(JSON.stringify(header));
    const payloadB64 = payload === null ? '' : b64url(JSON.stringify(payload));
    const signature = crypto.sign('sha256', Buffer.from(`${protectedB64}.${payloadB64}`), { key: this.accountKey, dsaEncoding: 'ieee-p1363' });
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/jose+json', ...(accept ? { Accept: accept } : {}) },
      body: JSON.stringify({ protected: protectedB64, payload: payloadB64, signature: b64url(signature) }),
      signal: AbortSignal.timeout(30_000),
    });
    this.nonce = res.headers.get('replay-nonce');
    const type = res.headers.get('content-type') || '';
    const body = type.includes('json') ? await res.json() : await res.text();
    if (!res.ok) {
      // jeton à usage unique périmé : un nouvel essai suffit
      if (retry && body?.type === 'urn:ietf:params:acme:error:badNonce') return this.post(url, payload, { retry: false, accept });
      throw new Error(`Let's Encrypt : ${body?.detail || body?.type || res.status}`);
    }
    return { body, location: res.headers.get('location'), headers: res.headers };
  }

  async account() {
    if (this.kid) return this.kid;
    const { location } = await this.post((await this.directory()).newAccount, { termsOfServiceAgreed: true });
    this.kid = location;
    return this.kid;
  }

  async poll(url, done, { tries = 30, every = 2000 } = {}) {
    for (let i = 0; i < tries; i++) {
      const { body } = await this.post(url, null);
      if (done(body)) return body;
      if (body.status === 'invalid') throw new Error(`Let's Encrypt : ${body.error?.detail || body.challenges?.find((c) => c.error)?.error?.detail || 'validation refusée'}`);
      await sleep(every);
    }
    throw new Error('Let’s Encrypt : délai dépassé');
  }

  /**
   * Certificat pour un ou plusieurs domaines. dns : { set(name, value), remove(name, value), wait(name, value) }
   * (enregistrements TXT chez Cloudflare ; wait : attend qu'ils soient visibles). Retourne la chaîne de certificats (PEM).
   */
  async certificate(domains, certKey, dns) {
    const names = [].concat(domains);
    await this.account();
    const { body: order, location: orderUrl } = await this.post((await this.directory()).newOrder, { identifiers: names.map((value) => ({ type: 'dns', value })) });
    const records = [];
    try {
      // tous les enregistrements TXT d'abord, puis une seule attente, puis les validations
      const pending = [];
      for (const authzUrl of order.authorizations) {
        const { body: authz } = await this.post(authzUrl, null);
        if (authz.status === 'valid') continue;
        const challenge = authz.challenges.find((c) => c.type === 'dns-01');
        if (!challenge) throw new Error('Let’s Encrypt ne propose pas de validation DNS pour ce domaine');
        const name = `_acme-challenge.${authz.identifier.value}`;
        const value = dnsChallengeValue(challenge.token, this.accountKey);
        this.log(`enregistrement DNS ${name} créé chez Cloudflare`);
        await dns.set(name, value);
        records.push([name, value]);
        pending.push({ authzUrl, challenge, domain: authz.identifier.value });
      }
      for (const [name, value] of records) await dns.wait(name, value);
      for (const { authzUrl, challenge, domain } of pending) {
        await this.post(challenge.url, {});
        await this.poll(authzUrl, (a) => a.status === 'valid');
        this.log(`domaine ${domain} validé`);
      }
      const csr = buildCsr(names, certKey);
      await this.post(order.finalize, { csr: b64url(csr) });
      const done = await this.poll(orderUrl, (o) => o.status === 'valid' && o.certificate);
      const { body: pem } = await this.post(done.certificate, null, { accept: 'application/pem-certificate-chain' });
      return String(pem);
    } finally {
      for (const [name, value] of records) await dns.remove(name, value).catch(() => {});
    }
  }
}
