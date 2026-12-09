// Faux mongod pour les tests : protocole OP_MSG, authentification SCRAM-SHA-256 côté serveur, exception « localhost »
// (premier compte créé sans authentification), comptes gardés dans le dossier de données. Journaux au format JSON.
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { decodeBson, encodeBson } from '../../src/apps/mongo-wire.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const port = Number(opt('--port'));
const dbpath = opt('--dbpath');
writeFileSync(path.join(dbpath, 'fake-args.json'), JSON.stringify({ args, tunables: process.env.GLIBC_TUNABLES || null }));
const usersFile = path.join(dbpath, 'fake-users.json');
const users = existsSync(usersFile) ? JSON.parse(readFileSync(usersFile, 'utf8')) : {};
const save = () => writeFileSync(usersFile, JSON.stringify(users));
const log = (s, id, msg, attr = {}) => console.log(JSON.stringify({ t: { $date: new Date().toISOString() }, s, c: 'NETWORK', id, ctx: 'main', msg, attr }));

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
const fail = (code, codeName, errmsg) => ({ ok: 0, code, codeName, errmsg });

function handle(conn, cmd) {
  const name = Object.keys(cmd)[0];
  if (name === 'hello' || name === 'isMaster' || name === 'ping') return { ok: 1 };
  if (name === 'saslStart') {
    const bare = cmd.payload.toString('utf8').slice(3); // « n,, » puis n=<compte>,r=<nonce>
    const fields = Object.fromEntries(bare.split(',').map((p) => [p[0], p.slice(2)]));
    const user = users[fields.n];
    if (!user) return fail(18, 'AuthenticationFailed', 'Authentication failed.');
    const serverFirst = `r=${fields.r}${crypto.randomBytes(12).toString('base64')},s=${user.salt},i=4096`;
    conn.sasl = { user: fields.n, bare, serverFirst };
    return { ok: 1, conversationId: 1, done: false, payload: Buffer.from(serverFirst) };
  }
  if (name === 'saslContinue') {
    const sasl = conn.sasl;
    conn.sasl = null;
    if (!sasl) return fail(17, 'ProtocolError', 'No SASL session state found');
    const final = cmd.payload.toString('utf8');
    const proof = Buffer.from(/,p=([^,]*)$/.exec(final)?.[1] || '', 'base64');
    const user = users[sasl.user];
    const salted = crypto.pbkdf2Sync(user.pwd, Buffer.from(user.salt, 'base64'), 4096, 32, 'sha256');
    const authMessage = `${sasl.bare},${sasl.serverFirst},${final.replace(/,p=[^,]*$/, '')}`;
    const clientKey = hmac(salted, 'Client Key');
    const signature = hmac(crypto.createHash('sha256').update(clientKey).digest(), authMessage);
    const expected = Buffer.from(clientKey.map((b, i) => b ^ signature[i]));
    if (!proof.equals(expected)) {
      log('I', 5286307, 'Failed to authenticate', { client: '127.0.0.1', user: sasl.user, error: { code: 18 } });
      return fail(18, 'AuthenticationFailed', 'Authentication failed.');
    }
    conn.user = sasl.user;
    return { ok: 1, conversationId: 1, done: true, payload: Buffer.from(`v=${hmac(hmac(salted, 'Server Key'), authMessage).toString('base64')}`) };
  }
  if (name === 'createUser') {
    // exception « localhost » : sans aucun compte, le premier se crée sans authentification
    if (Object.keys(users).length && !conn.user) return fail(13, 'Unauthorized', 'command createUser requires authentication');
    if (users[cmd.createUser]) return fail(51003, 'Location51003', `User "${cmd.createUser}@admin" already exists`);
    users[cmd.createUser] = { pwd: cmd.pwd, salt: crypto.randomBytes(16).toString('base64'), roles: cmd.roles };
    save();
    return { ok: 1 };
  }
  if (!conn.user) return fail(13, 'Unauthorized', `command ${name} requires authentication`);
  if (name === 'usersInfo') return { ok: 1, users: users[cmd.usersInfo.user] ? [{ user: cmd.usersInfo.user, db: 'admin', roles: users[cmd.usersInfo.user].roles }] : [] };
  if (name === 'updateUser') {
    if (!users[cmd.updateUser]) return fail(11, 'UserNotFound', 'User not found');
    users[cmd.updateUser].pwd = cmd.pwd;
    save();
    return { ok: 1 };
  }
  if (name === 'listDatabases') {
    return { ok: 1, totalSize: 98304, databases: [{ name: 'admin', sizeOnDisk: 40960, empty: false }, { name: 'boutique', sizeOnDisk: 8192, empty: false }, { name: 'config', sizeOnDisk: 12288, empty: false }, { name: 'local', sizeOnDisk: 36864, empty: false }] };
  }
  return fail(59, 'CommandNotFound', `no such command: '${name}'`);
}

function reply(socket, requestId, doc) {
  const body = encodeBson(doc);
  const header = Buffer.alloc(21);
  header.writeInt32LE(21 + body.length, 0);
  header.writeInt32LE(0, 4);
  header.writeInt32LE(requestId, 8);
  header.writeInt32LE(2013, 12);
  header.writeUInt32LE(0, 16);
  header[20] = 0;
  socket.write(Buffer.concat([header, body]));
}

const server = net.createServer((socket) => {
  const conn = { user: null, sasl: null };
  let buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 16 && buffer.length >= buffer.readInt32LE(0)) {
      const length = buffer.readInt32LE(0);
      const message = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      reply(socket, message.readInt32LE(4), handle(conn, decodeBson(message, 21)));
    }
  });
});
server.listen(port, '127.0.0.1', () => {
  log('I', 51800, 'client metadata', { remote: '127.0.0.1' }); // détail interne : tu par le panel
  log('I', 23015, 'Listening on', { address: `127.0.0.1:${port}` });
  log('I', 23016, 'Waiting for connections', { port, ssl: 'off' });
});
process.on('SIGTERM', () => {
  log('I', 23377, 'Received signal', { signal: 15 });
  server.close();
  log('I', 8423404, 'mongod shutdown complete', {});
  process.exit(0);
});
