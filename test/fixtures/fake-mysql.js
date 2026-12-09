// Faux client « mysql » pour les tests : lit --defaults-file (compte, mot de passe, socket) et envoie la requête -e au
// faux mysqld par le socket local ; sortie --batch (colonnes séparées par des tabulations).
import net from 'node:net';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const cnf = readFileSync(args.find((a) => a.startsWith('--defaults-file=')).slice('--defaults-file='.length), 'utf8');
const get = (key) => new RegExp(`^${key}="?([^"\\n]*)"?$`, 'm').exec(cnf)?.[1];
const sql = args[args.indexOf('-e') + 1];
const socket = net.connect(get('socket'));
socket.on('error', () => {
  process.stderr.write(`ERROR 2002 (HY000): Can't connect to local MySQL server through socket '${get('socket')}' (2)\n`);
  process.exit(1);
});
socket.write(`${JSON.stringify({ user: get('user'), password: get('password'), sql })}\n`);
let out = '';
socket.on('data', (d) => (out += d));
socket.on('end', () => {
  const r = JSON.parse(out);
  if (r.error) {
    process.stderr.write(`${r.error}\n`);
    process.exit(1);
  }
  process.stdout.write(r.rows.map((row) => `${row.join('\t')}\n`).join(''));
});
