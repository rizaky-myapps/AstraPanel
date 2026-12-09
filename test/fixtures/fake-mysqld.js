// Faux mysqld pour les tests : --initialize-insecure crée le dossier de données ; sinon lit le fichier d'initialisation
// (mots de passe de root et d'admin), écoute sur son port et répond au faux client « mysql » par le socket local.
import net from 'node:net';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const datadir = opt('datadir');

if (args.includes('--initialize-insecure')) {
  mkdirSync(path.join(datadir, 'mysql'), { recursive: true });
  writeFileSync(path.join(datadir, 'mysql.ibd'), '');
  console.error('[System] [MY-013169] [Server] mysqld (mysqld 8.4.7) initializing of server in progress');
  process.exit(0);
}

const init = readFileSync(opt('init-file'), 'utf8');
const root = /ALTER USER 'root'@'localhost' IDENTIFIED BY '([^']*)'/.exec(init)[1];
const stateFile = path.join(datadir, 'fake-state.json');
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { databases: [] };
state.args = args;
state.admin = /ALTER USER 'admin'@'%' IDENTIFIED BY '([^']*)'/.exec(init)[1];
const save = () => writeFileSync(stateFile, JSON.stringify(state));
save();
const all = () => ['information_schema', 'mysql', 'performance_schema', 'sys', ...state.databases];

function run({ user, password, sql }) {
  if (user !== 'root' || password !== root) return { error: `ERROR 1045 (28000): Access denied for user '${user}'@'localhost' (using password: YES)` };
  const create = /^CREATE DATABASE `([^`]+)`/.exec(sql);
  if (create) {
    if (all().includes(create[1])) return { error: `ERROR 1007 (HY000) at line 1: Can't create database '${create[1]}'; database exists` };
    state.databases.push(create[1]);
    save();
    return { rows: [] };
  }
  if (/information_schema\.schemata/.test(sql)) return { rows: all().sort().map((name) => [name, name === 'mysql' ? '2621440' : '16384']) };
  return { error: 'ERROR 1064 (42000) at line 1: You have an error in your SQL syntax' };
}

const socketPath = opt('socket');
rmSync(socketPath, { force: true });
const local = net.createServer((c) => {
  let text = '';
  c.on('error', () => {});
  c.on('data', (d) => {
    text += d;
    if (text.includes('\n')) c.end(`${JSON.stringify(run(JSON.parse(text)))}\n`);
  });
});
local.listen(socketPath);
const tcp = net.createServer((c) => c.end());
const port = Number(opt('port'));
tcp.listen(port, '127.0.0.1', () => {
  console.error(`2026-01-01T00:00:00.000000Z 0 [System] [MY-010931] [Server] mysqld: ready for connections. Version: '8.4.7'  socket: '${socketPath}'  port: ${port}  MySQL Community Server - GPL.`);
});
process.on('SIGTERM', () => {
  tcp.close();
  local.close();
  rmSync(socketPath, { force: true });
  console.error('[System] [MY-010910] [Server] mysqld: Shutdown complete (mysqld 8.4.7)  MySQL Community Server - GPL.');
  process.exit(0);
});
