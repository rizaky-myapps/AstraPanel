import crypto from 'node:crypto';

// Serveur SSH minimal, juste ce qu'il faut pour le SFTP (RFC 4253, 4252, 4254), sans dépendance :
// - échange de clés curve25519-sha256, clé d'hôte ssh-ed25519 ;
// - chiffrement aes256-gcm@openssh.com / aes128-gcm@openssh.com, ou aes256-ctr / aes128-ctr avec hmac-sha2-256 / 512 ;
// - authentification par mot de passe (celui du compte du panel) ;
// - canaux « session » avec le sous-système « sftp » uniquement (pas de terminal, pas de redirection de ports).

const MSG = {
  DISCONNECT: 1,
  IGNORE: 2,
  UNIMPLEMENTED: 3,
  DEBUG: 4,
  SERVICE_REQUEST: 5,
  SERVICE_ACCEPT: 6,
  KEXINIT: 20,
  NEWKEYS: 21,
  KEX_ECDH_INIT: 30,
  KEX_ECDH_REPLY: 31,
  USERAUTH_REQUEST: 50,
  USERAUTH_FAILURE: 51,
  USERAUTH_SUCCESS: 52,
  GLOBAL_REQUEST: 80,
  REQUEST_FAILURE: 82,
  CHANNEL_OPEN: 90,
  CHANNEL_OPEN_CONFIRMATION: 91,
  CHANNEL_OPEN_FAILURE: 92,
  CHANNEL_WINDOW_ADJUST: 93,
  CHANNEL_DATA: 94,
  CHANNEL_EXTENDED_DATA: 95,
  CHANNEL_EOF: 96,
  CHANNEL_CLOSE: 97,
  CHANNEL_REQUEST: 98,
  CHANNEL_SUCCESS: 99,
  CHANNEL_FAILURE: 100,
};
const IDENT = 'SSH-2.0-AstraPanel_SFTP';
const KEX = ['curve25519-sha256', 'curve25519-sha256@libssh.org'];
const HOSTKEY = ['ssh-ed25519'];
const CIPHERS = {
  'aes256-gcm@openssh.com': { node: 'aes-256-gcm', key: 32, iv: 12, gcm: true },
  'aes128-gcm@openssh.com': { node: 'aes-128-gcm', key: 16, iv: 12, gcm: true },
  'aes256-ctr': { node: 'aes-256-ctr', key: 32, iv: 16 },
  'aes128-ctr': { node: 'aes-128-ctr', key: 16, iv: 16 },
};
const MACS = { 'hmac-sha2-256': { node: 'sha256', key: 32, len: 32 }, 'hmac-sha2-512': { node: 'sha512', key: 64, len: 64 } };
const MAX_PACKET = 256 * 1024;
const WINDOW = 2 * 1024 * 1024;
const CHANNEL_MAX_PACKET = 64 * 1024;
const AUTH_TIMEOUT = 60_000;
const IDLE_TIMEOUT = 30 * 60_000;
const MAX_AUTH_TRIES = 6;
const MAX_CHANNELS = 8;

// ---- Lecture / écriture des types SSH ----------------------------------------------------------------------
export class Writer {
  constructor() {
    this.parts = [];
  }
  byte(n) {
    this.parts.push(Buffer.from([n & 0xff]));
    return this;
  }
  bool(b) {
    return this.byte(b ? 1 : 0);
  }
  uint32(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0);
    this.parts.push(b);
    return this;
  }
  uint64(n) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    this.parts.push(b);
    return this;
  }
  string(s) {
    const b = Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'utf8');
    this.uint32(b.length);
    this.parts.push(b);
    return this;
  }
  raw(b) {
    this.parts.push(b);
    return this;
  }
  mpint(b) {
    let i = 0;
    while (i < b.length && b[i] === 0) i++;
    let v = b.subarray(i);
    if (v.length && v[0] & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
    return this.string(v);
  }
  nameList(list) {
    return this.string(list.join(','));
  }
  toBuffer() {
    return Buffer.concat(this.parts);
  }
}

export class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  need(n) {
    if (this.pos + n > this.buf.length) throw new Error('message SSH tronqué');
  }
  byte() {
    this.need(1);
    return this.buf[this.pos++];
  }
  bool() {
    return this.byte() !== 0;
  }
  uint32() {
    this.need(4);
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  uint64() {
    this.need(8);
    const v = this.buf.readBigUInt64BE(this.pos);
    this.pos += 8;
    return v;
  }
  string() {
    const len = this.uint32();
    this.need(len);
    const v = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return v;
  }
  text() {
    return this.string().toString('utf8');
  }
  nameList() {
    const s = this.text();
    return s ? s.split(',') : [];
  }
  rest() {
    const v = this.buf.subarray(this.pos);
    this.pos = this.buf.length;
    return v;
  }
}

const rawPublic = (key) => Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');

// Clé d'hôte : objet de clé privée ed25519 → blob public SSH et empreinte SHA256 (celle qu'affiche OpenSSH)
export function hostKeyInfo(privateKey) {
  const pub = crypto.createPublicKey(privateKey);
  const blob = new Writer().string('ssh-ed25519').string(rawPublic(pub)).toBuffer();
  return { blob, fingerprint: `SHA256:${crypto.createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}` };
}

const choose = (client, server) => client.find((a) => server.includes(a)) || null;

// ---- Une connexion -------------------------------------------------------------------------------------------
/**
 * options : { hostKey (KeyObject ed25519), authenticate(user, password, ip) → contexte | null (rejet) | throw (refus
 * définitif), openSubsystem(name, context, channel) → { onData(buf), onEnd() } | null, log?(text) }
 */
export class SshConnection {
  constructor(socket, options) {
    this.socket = socket;
    this.opts = options;
    this.ip = String(socket.remoteAddress || '').replace(/^::ffff:/, '');
    this.host = hostKeyInfo(options.hostKey);
    this.inbuf = Buffer.alloc(0);
    this.clientIdent = null;
    this.recv = { seq: 0, cipher: null };
    this.send = { seq: 0, cipher: null };
    this.sessionId = null;
    this.kex = null; // échange de clés en cours
    this.pendingOut = []; // messages retenus pendant un échange de clés
    this.queue = Promise.resolve(); // traitement des messages, dans l'ordre
    this.context = null; // après authentification
    this.authTries = 0;
    this.channels = new Map();
    this.nextChannel = 0;
    this.closed = false;

    socket.setNoDelay(true);
    socket.on('data', (d) => this.onData(d));
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.destroy());
    this.authTimer = setTimeout(() => this.disconnect(2, 'Délai d’authentification dépassé'), AUTH_TIMEOUT);
    this.idle();
    socket.write(`${IDENT}\r\n`);
  }

  idle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.disconnect(11, 'Inactivité'), IDLE_TIMEOUT);
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.authTimer);
    clearTimeout(this.idleTimer);
    for (const ch of this.channels.values()) ch.handler?.onEnd?.();
    this.channels.clear();
    this.socket.destroy();
  }

  disconnect(reason, text) {
    if (this.closed) return;
    try {
      this.write(new Writer().byte(MSG.DISCONNECT).uint32(reason).string(text).string('').toBuffer(), true);
    } catch {
      // connexion déjà coupée
    }
    this.socket.end();
    setTimeout(() => this.destroy(), 200).unref?.();
  }

  // ---- Paquets binaires (RFC 4253 §6) ---------------------------------------------------------------------
  onData(data) {
    if (this.closed) return;
    this.idle();
    this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, data]) : data;
    try {
      if (!this.clientIdent) {
        const nl = this.inbuf.indexOf(10);
        if (nl < 0) {
          if (this.inbuf.length > 8192) throw new Error('identification trop longue');
          return;
        }
        const line = this.inbuf.subarray(0, nl).toString('latin1').replace(/\r$/, '');
        this.inbuf = this.inbuf.subarray(nl + 1);
        if (!line.startsWith('SSH-2.0-') && !line.startsWith('SSH-1.99-')) throw new Error('client SSH incompatible');
        this.clientIdent = line;
        this.sendKexInit();
      }
      for (;;) {
        const payload = this.readPacket();
        if (!payload) break;
        // nouvelles clés : prises tout de suite, le paquet suivant (déjà reçu, peut-être) est chiffré avec elles
        if (payload[0] === MSG.NEWKEYS) {
          this.onNewKeys();
          continue;
        }
        this.queue = this.queue.then(() => this.dispatch(payload)).catch((err) => {
          this.opts.log?.(`SFTP ${this.ip} : ${err.message}`);
          this.disconnect(2, 'Erreur de protocole');
        });
      }
    } catch (err) {
      this.opts.log?.(`SFTP ${this.ip} : ${err.message}`);
      this.disconnect(2, 'Erreur de protocole');
    }
  }

  readPacket() {
    const c = this.recv.cipher;
    const buf = this.inbuf;
    if (!c) {
      if (buf.length < 4) return null;
      const len = buf.readUInt32BE(0);
      if (len > MAX_PACKET || len < 5) throw new Error('paquet invalide');
      if (buf.length < 4 + len) return null;
      const packet = buf.subarray(4, 4 + len);
      this.inbuf = buf.subarray(4 + len);
      this.recv.seq = (this.recv.seq + 1) >>> 0;
      return packet.subarray(1, len - packet[0]);
    }
    if (c.gcm) {
      if (buf.length < 4) return null;
      const len = buf.readUInt32BE(0);
      if (len > MAX_PACKET || len < 16 || len % 16) throw new Error('paquet invalide');
      if (buf.length < 4 + len + 16) return null;
      const decipher = crypto.createDecipheriv(c.node, c.key, c.iv);
      decipher.setAAD(buf.subarray(0, 4));
      decipher.setAuthTag(buf.subarray(4 + len, 4 + len + 16));
      const plain = Buffer.concat([decipher.update(buf.subarray(4, 4 + len)), decipher.final()]);
      this.inbuf = buf.subarray(4 + len + 16);
      c.iv.writeBigUInt64BE((c.iv.readBigUInt64BE(4) + 1n) & 0xffffffffffffffffn, 4);
      this.recv.seq = (this.recv.seq + 1) >>> 0;
      return plain.subarray(1, len - plain[0]);
    }
    // CTR + HMAC : la longueur est chiffrée ; le premier bloc est déchiffré une fois, en attendant la suite
    if (!c.first) {
      if (buf.length < 16) return null;
      c.first = c.decipher.update(buf.subarray(0, 16));
      c.len = c.first.readUInt32BE(0);
      if (c.len > MAX_PACKET || c.len < 12 || (c.len + 4) % 16) throw new Error('paquet invalide');
    }
    const total = 4 + c.len;
    if (buf.length < total + c.mac.len) return null;
    const plain = Buffer.concat([c.first, c.decipher.update(buf.subarray(16, total))]);
    const mac = crypto.createHmac(c.mac.node, c.macKey).update(new Writer().uint32(this.recv.seq).toBuffer()).update(plain).digest();
    if (!crypto.timingSafeEqual(mac, buf.subarray(total, total + c.mac.len))) throw new Error('code d’authentification (MAC) invalide');
    this.inbuf = buf.subarray(total + c.mac.len);
    c.first = null;
    this.recv.seq = (this.recv.seq + 1) >>> 0;
    const pad = plain[4];
    return plain.subarray(5, total - pad);
  }

  // force : envoyé même pendant un échange de clés (messages de l'échange lui-même)
  write(payload, force = false) {
    if (this.closed) return;
    if (this.kex && !force) {
      this.pendingOut.push(payload);
      return;
    }
    const c = this.send.cipher;
    const block = c ? 16 : 8;
    const base = c?.gcm ? 1 + payload.length : 5 + payload.length;
    let pad = block - (base % block);
    if (pad < 4) pad += block;
    const len = 1 + payload.length + pad;
    const head = Buffer.alloc(5);
    head.writeUInt32BE(len, 0);
    head[4] = pad;
    const plain = Buffer.concat([head, payload, crypto.randomBytes(pad)]);
    let out;
    if (!c) out = plain;
    else if (c.gcm) {
      const cipher = crypto.createCipheriv(c.node, c.key, c.iv);
      cipher.setAAD(plain.subarray(0, 4));
      const body = Buffer.concat([cipher.update(plain.subarray(4)), cipher.final()]);
      out = Buffer.concat([plain.subarray(0, 4), body, cipher.getAuthTag()]);
      c.iv.writeBigUInt64BE((c.iv.readBigUInt64BE(4) + 1n) & 0xffffffffffffffffn, 4);
    } else {
      const mac = crypto.createHmac(c.mac.node, c.macKey).update(new Writer().uint32(this.send.seq).toBuffer()).update(plain).digest();
      out = Buffer.concat([c.cipher.update(plain), mac]);
    }
    this.send.seq = (this.send.seq + 1) >>> 0;
    this.socket.write(out);
  }

  // ---- Échange de clés -------------------------------------------------------------------------------------
  sendKexInit() {
    const payload = new Writer()
      .byte(MSG.KEXINIT)
      .raw(crypto.randomBytes(16))
      .nameList(KEX)
      .nameList(HOSTKEY)
      .nameList(Object.keys(CIPHERS))
      .nameList(Object.keys(CIPHERS))
      .nameList(Object.keys(MACS))
      .nameList(Object.keys(MACS))
      .nameList(['none'])
      .nameList(['none'])
      .nameList([])
      .nameList([])
      .bool(false)
      .uint32(0)
      .toBuffer();
    this.kex = { serverInit: payload };
    this.write(payload, true);
  }

  onKexInit(payload) {
    if (!this.kex) this.sendKexInit(); // la reprise d'un échange de clés vient du client
    const r = new Reader(payload);
    r.byte();
    r.pos += 16;
    const lists = Array.from({ length: 10 }, () => r.nameList());
    const pick = {
      kex: choose(lists[0], KEX),
      hostKey: choose(lists[1], HOSTKEY),
      cipherIn: choose(lists[2], Object.keys(CIPHERS)),
      cipherOut: choose(lists[3], Object.keys(CIPHERS)),
      macIn: choose(lists[4], Object.keys(MACS)),
      macOut: choose(lists[5], Object.keys(MACS)),
      comprIn: choose(lists[6], ['none']),
      comprOut: choose(lists[7], ['none']),
    };
    const missing = Object.entries(pick).find(([k, v]) => !v && !(k.startsWith('mac') && CIPHERS[pick[k === 'macIn' ? 'cipherIn' : 'cipherOut']]?.gcm));
    if (missing) throw new Error(`aucun algorithme commun (${missing[0]})`);
    Object.assign(this.kex, pick, { clientInit: payload });
  }

  onKexEcdhInit(payload) {
    if (!this.kex?.clientInit) throw new Error('échange de clés inattendu');
    const r = new Reader(payload);
    r.byte();
    const qc = r.string();
    if (qc.length !== 32) throw new Error('clé curve25519 invalide');
    const eph = crypto.generateKeyPairSync('x25519');
    const qs = rawPublic(eph.publicKey);
    const shared = crypto.diffieHellman({
      privateKey: eph.privateKey,
      publicKey: crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: qc.toString('base64url') }, format: 'jwk' }),
    });
    if (shared.every((b) => b === 0)) throw new Error('secret partagé nul');
    const k = new Writer().mpint(shared).toBuffer();
    const h = crypto
      .createHash('sha256')
      .update(
        new Writer()
          .string(this.clientIdent)
          .string(IDENT)
          .string(this.kex.clientInit)
          .string(this.kex.serverInit)
          .string(this.host.blob)
          .string(qc)
          .string(qs)
          .raw(k)
          .toBuffer(),
      )
      .digest();
    this.sessionId ??= h;
    const sig = new Writer().string('ssh-ed25519').string(crypto.sign(null, h, this.opts.hostKey)).toBuffer();
    this.write(new Writer().byte(MSG.KEX_ECDH_REPLY).string(this.host.blob).string(qs).string(sig).toBuffer(), true);
    // dérivation des clés (RFC 4253 §7.2)
    const derive = (letter, size) => {
      let out = crypto.createHash('sha256').update(k).update(h).update(letter).update(this.sessionId).digest();
      while (out.length < size) out = Buffer.concat([out, crypto.createHash('sha256').update(k).update(h).update(out).digest()]);
      return out.subarray(0, size);
    };
    const keys = (dir) => {
      const name = dir === 'in' ? this.kex.cipherIn : this.kex.cipherOut;
      const spec = CIPHERS[name];
      const mac = spec.gcm ? null : MACS[dir === 'in' ? this.kex.macIn : this.kex.macOut];
      const [ivL, keyL, macL] = dir === 'in' ? ['A', 'C', 'E'] : ['B', 'D', 'F'];
      const state = { ...spec, iv: Buffer.from(derive(ivL, spec.iv)), key: derive(keyL, spec.key) };
      if (!spec.gcm) {
        state.mac = mac;
        state.macKey = derive(macL, mac.key);
        if (dir === 'in') state.decipher = crypto.createDecipheriv(spec.node, state.key, state.iv);
        else state.cipher = crypto.createCipheriv(spec.node, state.key, state.iv);
      }
      return state;
    };
    this.kex.nextIn = keys('in');
    this.kex.nextOut = keys('out');
    this.write(new Writer().byte(MSG.NEWKEYS).toBuffer(), true);
    this.send.cipher = this.kex.nextOut;
    this.kex.sentNewKeys = true;
    this.maybeEndKex();
  }

  onNewKeys() {
    if (!this.kex?.nextIn) throw new Error('NEWKEYS inattendu');
    this.recv.cipher = this.kex.nextIn;
    this.kex.gotNewKeys = true;
    this.maybeEndKex();
  }

  maybeEndKex() {
    if (!this.kex.sentNewKeys || !this.kex.gotNewKeys) return;
    this.kex = null;
    const pending = this.pendingOut;
    this.pendingOut = [];
    for (const p of pending) this.write(p);
  }

  // ---- Messages --------------------------------------------------------------------------------------------
  async dispatch(payload) {
    if (this.closed) return;
    const type = payload[0];
    if (type === MSG.KEXINIT) return this.onKexInit(payload);
    if (type === MSG.KEX_ECDH_INIT) return this.onKexEcdhInit(payload);
    if (type === MSG.DISCONNECT) return this.destroy();
    if (type === MSG.IGNORE || type === MSG.DEBUG || type === MSG.UNIMPLEMENTED) return;
    if (!this.sessionId || this.kex?.clientInit) throw new Error('message avant l’échange de clés');
    const r = new Reader(payload);
    r.byte();
    if (type === MSG.SERVICE_REQUEST) {
      const name = r.text();
      if (name !== 'ssh-userauth') return this.disconnect(7, 'Service indisponible');
      return this.write(new Writer().byte(MSG.SERVICE_ACCEPT).string(name).toBuffer());
    }
    if (type === MSG.USERAUTH_REQUEST) return this.onAuth(r);
    if (!this.context) throw new Error('message avant l’authentification');
    switch (type) {
      case MSG.GLOBAL_REQUEST: {
        r.text();
        if (r.bool()) this.write(new Writer().byte(MSG.REQUEST_FAILURE).toBuffer());
        return;
      }
      case MSG.CHANNEL_OPEN:
        return this.onChannelOpen(r);
      case MSG.CHANNEL_REQUEST:
        return this.onChannelRequest(r);
      case MSG.CHANNEL_DATA: {
        const ch = this.channel(r.uint32());
        const data = r.string();
        ch.recvWindow -= data.length;
        if (ch.recvWindow < 0) throw new Error('fenêtre du canal dépassée');
        if (ch.recvWindow < WINDOW / 2) {
          this.write(new Writer().byte(MSG.CHANNEL_WINDOW_ADJUST).uint32(ch.remote).uint32(WINDOW - ch.recvWindow).toBuffer());
          ch.recvWindow = WINDOW;
        }
        if (ch.handler) await ch.handler.onData(data);
        return;
      }
      case MSG.CHANNEL_EXTENDED_DATA:
        return;
      case MSG.CHANNEL_WINDOW_ADJUST: {
        const ch = this.channel(r.uint32());
        ch.sendWindow += r.uint32();
        this.flushChannel(ch);
        return;
      }
      case MSG.CHANNEL_EOF: {
        const ch = this.channel(r.uint32());
        ch.handler?.onEnd?.();
        ch.handler = null;
        this.closeChannel(ch);
        return;
      }
      case MSG.CHANNEL_CLOSE: {
        const ch = this.channel(r.uint32());
        ch.handler?.onEnd?.();
        ch.handler = null;
        this.closeChannel(ch);
        this.channels.delete(ch.id);
        return;
      }
      default:
        this.write(new Writer().byte(MSG.UNIMPLEMENTED).uint32((this.recv.seq - 1) >>> 0).toBuffer());
    }
  }

  async onAuth(r) {
    const user = r.text();
    const service = r.text();
    const method = r.text();
    const fail = () => this.write(new Writer().byte(MSG.USERAUTH_FAILURE).nameList(['password']).bool(false).toBuffer());
    if (this.context) return; // déjà authentifié
    if (service !== 'ssh-connection') return this.disconnect(7, 'Service indisponible');
    if (method !== 'password') return fail();
    if (r.bool()) return fail(); // changement de mot de passe : non
    const password = r.text();
    if (++this.authTries > MAX_AUTH_TRIES) return this.disconnect(14, 'Trop de tentatives');
    let context = null;
    try {
      context = await this.opts.authenticate(user, password, this.ip);
    } catch (err) {
      return this.disconnect(14, err.message || 'Accès refusé');
    }
    if (!context) return fail();
    this.context = context;
    clearTimeout(this.authTimer);
    this.write(new Writer().byte(MSG.USERAUTH_SUCCESS).toBuffer());
  }

  channel(id) {
    const ch = this.channels.get(id);
    if (!ch) throw new Error('canal inconnu');
    return ch;
  }

  onChannelOpen(r) {
    const type = r.text();
    const remote = r.uint32();
    const window = r.uint32();
    const maxPacket = r.uint32();
    if (type !== 'session' || this.channels.size >= MAX_CHANNELS) {
      this.write(new Writer().byte(MSG.CHANNEL_OPEN_FAILURE).uint32(remote).uint32(1).string('Seul le SFTP est disponible').string('').toBuffer());
      return;
    }
    const id = this.nextChannel++;
    const ch = { id, remote, sendWindow: window, maxPacket: Math.min(maxPacket, CHANNEL_MAX_PACKET), recvWindow: WINDOW, out: [], handler: null, closed: false };
    this.channels.set(id, ch);
    this.write(new Writer().byte(MSG.CHANNEL_OPEN_CONFIRMATION).uint32(remote).uint32(id).uint32(WINDOW).uint32(CHANNEL_MAX_PACKET).toBuffer());
  }

  async onChannelRequest(r) {
    const ch = this.channel(r.uint32());
    const type = r.text();
    const wantReply = r.bool();
    let ok = false;
    if (type === 'subsystem' && !ch.handler) {
      const name = r.text();
      ch.handler = await this.opts.openSubsystem(name, this.context, {
        send: (data) => this.sendData(ch, data),
        close: () => this.closeChannel(ch),
      });
      ok = Boolean(ch.handler);
    }
    if (wantReply) this.write(new Writer().byte(ok ? MSG.CHANNEL_SUCCESS : MSG.CHANNEL_FAILURE).uint32(ch.remote).toBuffer());
  }

  sendData(ch, data) {
    if (ch.closed || this.closed) return;
    ch.out.push(data);
    this.flushChannel(ch);
  }

  // Données envoyées dans la limite de la fenêtre du client, par paquets de sa taille maximale
  flushChannel(ch) {
    while (ch.out.length && ch.sendWindow > 0) {
      let chunk = ch.out[0];
      const size = Math.min(chunk.length, ch.sendWindow, ch.maxPacket);
      if (size < chunk.length) {
        ch.out[0] = chunk.subarray(size);
        chunk = chunk.subarray(0, size);
      } else ch.out.shift();
      ch.sendWindow -= size;
      this.write(new Writer().byte(MSG.CHANNEL_DATA).uint32(ch.remote).string(chunk).toBuffer());
    }
  }

  closeChannel(ch) {
    if (ch.closed) return;
    ch.closed = true;
    this.write(new Writer().byte(MSG.CHANNEL_EOF).uint32(ch.remote).toBuffer());
    this.write(new Writer().byte(MSG.CHANNEL_CLOSE).uint32(ch.remote).toBuffer());
  }
}
