// Faux mysqld / mariadbd pour les tests : --initialize-insecure (MySQL) ou scripts/mariadb-install-db (MariaDB) crée le
// dossier de données ; sinon lit le fichier d'initialisation (mots de passe de root et d'admin), écoute sur son port et
// répond au faux client « mysql » / « mariadb » par le socket local. Journaux au format du moteur.
import net from 'node:net';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const datadir = opt('datadir');
const self = path.basename(process.argv[1]);
const maria = self.startsWith('mariadb');
const version = maria ? '12.3.4' : '8.4.7';
const stamp = (level, text, code = 'MY-000000') => (maria ? `2026-01-01 10:00:00 0 [${level}] ${text}` : `2026-01-01T00:00:00.000000Z 0 [${level}] [${code}] [Server] ${text}`);

if (self === 'mariadb-install-db') {
  mkdirSync(path.join(datadir, 'mysql'), { recursive: true });
  writeFileSync(path.join(datadir, 'fake-install.json'), JSON.stringify(args));
  console.log(`Installing MariaDB/MySQL system tables in '${datadir}' ...\nOK\n\nPLEASE REMEMBER TO SET A PASSWORD FOR THE MariaDB root USER !`);
  process.exit(0);
}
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
state.init = init;
const save = () => writeFileSync(stateFile, JSON.stringify(state));
save();
const all = () => ['information_schema', 'mysql', 'performance_schema', 'sys', ...state.databases];

function run({ user, password, sql }) {
  if (user !== 'root' || password !== root) return { error: `ERROR 1045 (28000): Access denied for user '${user}'@'localhost' (using password: YES)` };
  // le client de MariaDB répète la requête fautive avant l'erreur
  const failed = (message) => ({ error: maria ? `--------------\n${sql}\n--------------\n\n${message}` : message });
  const create = /^CREATE DATABASE `([^`]+)`/.exec(sql);
  if (create) {
    if (all().includes(create[1])) return failed(`ERROR 1007 (HY000) at line 1: Can't create database '${create[1]}'; database exists`);
    state.databases.push(create[1]);
    save();
    return { rows: [] };
  }
  if (maria && /information_schema_stats_expiry/.test(sql)) return failed("ERROR 1193 (HY000) at line 1: Unknown system variable 'information_schema_stats_expiry'");
  if (/information_schema\.schemata/.test(sql)) return { rows: all().sort().map((name) => [name, name === 'mysql' ? '2621440' : '16384']) };
  return failed('ERROR 1064 (42000) at line 1: You have an error in your SQL syntax');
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
if (maria) {
  console.error(stamp('Warning', 'Could not increase number of max_open_files to more than 20000 (request: 32235)'));
  console.error(stamp('Note', `Starting MariaDB ${version}-MariaDB source revision 0 server_uid x= as process ${process.pid}`));
  console.error(stamp('Note', 'InnoDB: Completed initialization of buffer pool'));
}
tcp.listen(port, '127.0.0.1', () => {
  if (maria) {
    console.error(stamp('Note', `${process.argv[1]}: ready for connections.`));
    console.error(`Version: '${version}-MariaDB'  socket: '${socketPath}'  port: ${port}  MariaDB Server`);
  } else {
    console.error(stamp('System', `mysqld: ready for connections. Version: '${version}'  socket: '${socketPath}'  port: ${port}  MySQL Community Server - GPL.`, 'MY-010931'));
  }
});
process.on('SIGTERM', () => {
  tcp.close();
  local.close();
  rmSync(socketPath, { force: true });
  if (maria) {
    console.error(stamp('Note', `${process.argv[1]} (initiated by: unknown): Normal shutdown`));
    console.error(stamp('Note', `${process.argv[1]}: Shutdown complete`));
  } else console.error('[System] [MY-010910] [Server] mysqld: Shutdown complete (mysqld 8.4.7)  MySQL Community Server - GPL.');
  process.exit(0);
});
