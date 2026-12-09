import crypto from 'node:crypto';
import net from 'node:net';

// Client MongoDB minimal, sans dépendance : protocole OP_MSG (MongoDB 3.6 et plus), BSON (types courants) et
// authentification SCRAM-SHA-256. Le panel s'en sert seulement pour préparer les comptes de ses bases MongoDB
// (création, mot de passe) et lister les bases ; les applications utilisent leur propre pilote (mongoose…).

const OP_MSG = 2013;
const MAX_MESSAGE = 48 * 1024 * 1024;

// ---- BSON ------------------------------------------------------------------------------------------------
function cstring(name) {
  const b = Buffer.from(String(name), 'utf8');
  if (b.includes(0)) throw new Error('nom de champ BSON invalide');
  return Buffer.concat([b, Buffer.from([0])]);
}

function int32(n) {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return b;
}

function encodeValue(value) {
  if (value === null) return [0x0a, Buffer.alloc(0)];
  if (typeof value === 'boolean') return [0x08, Buffer.from([value ? 1 : 0])];
  if (typeof value === 'bigint') {
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(value);
    return [0x12, b];
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff) return [0x10, int32(value)];
    const b = Buffer.alloc(8);
    b.writeDoubleLE(value);
    return [0x01, b];
  }
  if (typeof value === 'string') {
    const s = Buffer.from(value, 'utf8');
    return [0x02, Buffer.concat([int32(s.length + 1), s, Buffer.from([0])])];
  }
  if (Buffer.isBuffer(value)) return [0x05, Buffer.concat([int32(value.length), Buffer.from([0]), value])];
  if (value instanceof Date) {
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(BigInt(value.getTime()));
    return [0x09, b];
  }
  if (Array.isArray(value)) return [0x04, encodeBson(Object.fromEntries(value.map((v, i) => [String(i), v])))];
  if (typeof value === 'object') return [0x03, encodeBson(value)];
  throw new Error(`valeur BSON non prise en charge (${typeof value})`);
}

export function encodeBson(doc) {
  const parts = [];
  for (const [key, value] of Object.entries(doc)) {
    if (value === undefined) continue;
    const [type, body] = encodeValue(value);
    parts.push(Buffer.from([type]), cstring(key), body);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([int32(body.length + 5), body, Buffer.from([0])]);
}

export function decodeBson(buf, start = 0, asArray = false) {
  const size = buf.readInt32LE(start);
  if (size < 5 || start + size > buf.length) throw new Error('document BSON tronqué');
  const end = start + size - 1;
  const out = asArray ? [] : {};
  let i = start + 4;
  while (i < end) {
    const type = buf[i++];
    const zero = buf.indexOf(0, i);
    const key = buf.toString('utf8', i, zero);
    i = zero + 1;
    let value;
    switch (type) {
      case 0x01:
        value = buf.readDoubleLE(i);
        i += 8;
        break;
      case 0x02:
      case 0x0d:
      case 0x0e: {
        const len = buf.readInt32LE(i);
        value = buf.toString('utf8', i + 4, i + 4 + len - 1);
        i += 4 + len;
        break;
      }
      case 0x03:
      case 0x04: {
        const len = buf.readInt32LE(i);
        value = decodeBson(buf, i, type === 0x04);
        i += len;
        break;
      }
      case 0x05: {
        const len = buf.readInt32LE(i);
        value = Buffer.from(buf.subarray(i + 5, i + 5 + len));
        i += 5 + len;
        break;
      }
      case 0x06:
      case 0x0a:
      case 0x7f:
      case 0xff:
        value = null;
        break;
      case 0x07:
        value = buf.toString('hex', i, i + 12);
        i += 12;
        break;
      case 0x08:
        value = buf[i] === 1;
        i += 1;
        break;
      case 0x09:
        value = new Date(Number(buf.readBigInt64LE(i)));
        i += 8;
        break;
      case 0x0b: {
        // expression régulière : motif puis options
        const a = buf.indexOf(0, i);
        const b = buf.indexOf(0, a + 1);
        value = { pattern: buf.toString('utf8', i, a), options: buf.toString('utf8', a + 1, b) };
        i = b + 1;
        break;
      }
      case 0x10:
        value = buf.readInt32LE(i);
        i += 4;
        break;
      case 0x11:
        value = { t: buf.readUInt32LE(i + 4), i: buf.readUInt32LE(i) };
        i += 8;
        break;
      case 0x12: {
        const big = buf.readBigInt64LE(i);
        value = big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
        i += 8;
        break;
      }
      case 0x13:
        value = Buffer.from(buf.subarray(i, i + 16));
        i += 16;
        break;
      default:
        throw new Error(`type BSON inconnu (0x${type.toString(16)})`);
    }
    if (asArray) out.push(value);
    else out[key] = value;
  }
  return out;
}

// ---- SCRAM-SHA-256 (RFC 5802 / 7677) -----------------------------------------------------------------------
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const saslName = (name) => String(name).replace(/=/g, '=3D').replace(/,/g, '=2C');

// Preuve du client et signature attendue du serveur, à partir du premier message du serveur
export function scramProof({ password, clientFirstBare, serverFirst, nonce }) {
  const fields = Object.fromEntries(serverFirst.split(',').map((p) => [p[0], p.slice(2)]));
  if (!fields.r?.startsWith(nonce) || !fields.s || !(Number(fields.i) >= 4096)) throw new Error('réponse SCRAM du serveur invalide');
  const salted = crypto.pbkdf2Sync(password.normalize('NFKC'), Buffer.from(fields.s, 'base64'), Number(fields.i), 32, 'sha256');
  const clientKey = hmac(salted, 'Client Key');
  const storedKey = crypto.createHash('sha256').update(clientKey).digest();
  const withoutProof = `c=biws,r=${fields.r}`;
  const authMessage = `${clientFirstBare},${serverFirst},${withoutProof}`;
  const signature = hmac(storedKey, authMessage);
  const proof = Buffer.from(clientKey.map((b, i) => b ^ signature[i]));
  const serverSignature = hmac(hmac(salted, 'Server Key'), authMessage).toString('base64');
  return { clientFinal: `${withoutProof},p=${proof.toString('base64')}`, serverSignature };
}

// ---- Connexion ----------------------------------------------------------------------------------------------
export class MongoError extends Error {
  constructor(reply) {
    super(reply.errmsg || 'commande refusée par MongoDB');
    this.code = reply.code;
    this.codeName = reply.codeName;
  }
}

export class MongoWire {
  constructor({ host = '127.0.0.1', port = 27017, timeout = 10_000 } = {}) {
    this.host = host;
    this.port = port;
    this.timeout = timeout;
    this.socket = null;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      const fail = (err) => {
        socket.destroy();
        reject(err);
      };
      socket.setTimeout(this.timeout, () => fail(new Error('MongoDB ne répond pas')));
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.off('error', fail);
        socket.setTimeout(0);
        socket.on('error', (err) => this.failAll(err));
        socket.on('close', () => this.failAll(new Error('connexion à MongoDB fermée')));
        socket.on('data', (chunk) => this.onData(chunk));
        this.socket = socket;
        resolve(this);
      });
    });
  }

  failAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 16) {
      const length = this.buffer.readInt32LE(0);
      if (length < 21 || length > MAX_MESSAGE) {
        this.failAll(new Error('réponse MongoDB invalide'));
        this.close();
        return;
      }
      if (this.buffer.length < length) return;
      const message = this.buffer.subarray(0, length);
      this.buffer = this.buffer.subarray(length);
      const responseTo = message.readInt32LE(8);
      const entry = this.pending.get(responseTo);
      if (!entry) continue;
      this.pending.delete(responseTo);
      clearTimeout(entry.timer);
      try {
        if (message.readInt32LE(12) !== OP_MSG) throw new Error('réponse MongoDB inattendue');
        const flags = message.readUInt32LE(16);
        const end = flags & 1 ? length - 4 : length; // somme de contrôle éventuelle
        let reply = null;
        for (let i = 20; i < end; ) {
          const kind = message[i++];
          if (kind === 0) {
            reply = decodeBson(message.subarray(0, end), i);
            i += message.readInt32LE(i);
          } else {
            i += message.readInt32LE(i); // séquence de documents : jamais demandée
          }
        }
        if (!reply) throw new Error('réponse MongoDB vide');
        entry.resolve(reply);
      } catch (err) {
        entry.reject(err);
      }
    }
  }

  // Commande sur une base ; erreur MongoError si ok ≠ 1
  command(db, doc) {
    if (!this.socket) return Promise.reject(new Error('pas connecté à MongoDB'));
    const id = this.nextId++;
    const body = encodeBson({ ...doc, $db: db });
    const header = Buffer.alloc(21);
    header.writeInt32LE(21 + body.length, 0);
    header.writeInt32LE(id, 4);
    header.writeInt32LE(0, 8);
    header.writeInt32LE(OP_MSG, 12);
    header.writeUInt32LE(0, 16);
    header[20] = 0;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('MongoDB ne répond pas'));
      }, this.timeout);
      this.pending.set(id, {
        timer,
        reject,
        resolve: (reply) => (reply.ok === 1 ? resolve(reply) : reject(new MongoError(reply))),
      });
      this.socket.write(Buffer.concat([header, body]));
    });
  }

  async auth(user, password, db = 'admin') {
    const nonce = crypto.randomBytes(24).toString('base64');
    const clientFirstBare = `n=${saslName(user)},r=${nonce}`;
    const first = await this.command(db, {
      saslStart: 1,
      mechanism: 'SCRAM-SHA-256',
      payload: Buffer.from(`n,,${clientFirstBare}`),
      autoAuthorize: 1,
      options: { skipEmptyExchange: true },
    });
    const { clientFinal, serverSignature } = scramProof({ password, clientFirstBare, serverFirst: first.payload.toString('utf8'), nonce });
    let reply = await this.command(db, { saslContinue: 1, conversationId: first.conversationId, payload: Buffer.from(clientFinal) });
    const v = /(?:^|,)v=([^,]+)/.exec(reply.payload.toString('utf8'))?.[1];
    if (v !== serverSignature) throw new Error('signature SCRAM du serveur incorrecte');
    while (!reply.done) reply = await this.command(db, { saslContinue: 1, conversationId: first.conversationId, payload: Buffer.alloc(0) });
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }
}

// Erreur d'authentification (mauvais compte ou mot de passe)
export const isAuthError = (err) => err?.code === 18 || err?.codeName === 'AuthenticationFailed';
