import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

// WebSocket (RFC 6455) minimal, sans dépendance : poignée de main, trames texte et binaires (fragmentées ou non),
// ping / pong, fermeture. Utilisé par la console de la machine.

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1024 * 1024;

export function acceptKey(key) {
  return crypto.createHash('sha1').update(`${key}${GUID}`).digest('base64');
}

// Trame envoyée par le serveur (jamais masquée)
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, len]);
  else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

// Lit les trames complètes d'un tampon ; retourne { frames, rest }. Les trames du client doivent être masquées.
export function decodeFrames(buf) {
  const frames = [];
  let offset = 0;
  while (buf.length - offset >= 2) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    let len = b1 & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (buf.length < pos + 2) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (buf.length < pos + 8) break;
      const big = buf.readBigUInt64BE(pos);
      if (big > BigInt(MAX_MESSAGE)) throw Object.assign(new Error('message trop grand'), { code: 1009 });
      len = Number(big);
      pos += 8;
    }
    if (len > MAX_MESSAGE) throw Object.assign(new Error('message trop grand'), { code: 1009 });
    const masked = Boolean(b1 & 0x80);
    if (!masked) throw Object.assign(new Error('trame du client non masquée'), { code: 1002 });
    if (buf.length < pos + 4 + len) break;
    const mask = buf.subarray(pos, pos + 4);
    pos += 4;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[pos + i] ^ mask[i & 3];
    frames.push({ fin: Boolean(b0 & 0x80), opcode: b0 & 0x0f, payload });
    offset = pos + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

// Accepte la connexion WebSocket (après vérification de l'adresse, du compte et de l'origine par l'appelant).
// Événements : « message » (texte : string, binaire : Buffer), « close ».
export function acceptWebSocket(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  socket.write(['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptKey(key)}`, '', ''].join('\r\n'));
  socket.setNoDelay(true);
  const ws = new EventEmitter();
  let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  let parts = null; // message fragmenté en cours { opcode, chunks, size }
  let closed = false;
  const send = (opcode, payload) => {
    if (closed || socket.destroyed) return false;
    return socket.write(encodeFrame(opcode, payload));
  };
  ws.socket = socket;
  ws.send = (text) => send(1, Buffer.from(String(text)));
  ws.sendBinary = (data) => send(2, Buffer.isBuffer(data) ? data : Buffer.from(data));
  ws.close = (code = 1000, reason = '') => {
    if (closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    send(8, payload);
    closed = true;
    socket.end();
    ws.emit('close', code);
  };
  const deliver = (opcode, payload) => ws.emit('message', opcode === 1 ? payload.toString('utf8') : payload);
  const onData = (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    let result;
    try {
      result = decodeFrames(buf);
    } catch (err) {
      ws.close(err.code || 1002, err.message);
      return;
    }
    buf = result.rest;
    for (const f of result.frames) {
      if (f.opcode === 8) {
        if (!closed) ws.close(1000);
        return;
      }
      if (f.opcode === 9) send(10, f.payload);
      else if (f.opcode === 10) ws.alive = true;
      else if (f.opcode === 1 || f.opcode === 2) {
        if (f.fin) deliver(f.opcode, f.payload);
        else parts = { opcode: f.opcode, chunks: [f.payload], size: f.payload.length };
      } else if (f.opcode === 0 && parts) {
        parts.chunks.push(f.payload);
        parts.size += f.payload.length;
        if (parts.size > MAX_MESSAGE) return ws.close(1009, 'message trop grand');
        if (f.fin) {
          deliver(parts.opcode, Buffer.concat(parts.chunks));
          parts = null;
        }
      }
    }
    return undefined;
  };
  socket.on('data', onData);
  socket.on('error', () => {});
  socket.on('close', () => {
    clearInterval(ping);
    if (!closed) {
      closed = true;
      ws.emit('close', 1006);
    }
  });
  // ping toutes les 25 s : garde la connexion ouverte à travers Cloudflare (coupure après 100 s sans échange)
  const ping = setInterval(() => send(9, Buffer.alloc(0)), 25_000);
  ping.unref?.();
  if (buf.length) setImmediate(() => onData(Buffer.alloc(0)));
  return ws;
}
