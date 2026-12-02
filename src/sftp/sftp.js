import path from 'node:path';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rename, rmdir, stat, truncate, unlink, utimes } from 'node:fs/promises';
import { resolveInside } from '../apps/files.js';
import { Reader, Writer } from './ssh.js';

// Protocole SFTP version 3 (draft-ietf-secsh-filexfer-02), celui d'OpenSSH, FileZilla, WinSCP…
// Le client voit le dossier de l'application comme la racine « / » : rien en dehors n'est accessible (chemins
// « .. » ramenés à la racine, liens symboliques qui sortent du dossier refusés, comme dans le gestionnaire de fichiers).

const T = {
  INIT: 1,
  VERSION: 2,
  OPEN: 3,
  CLOSE: 4,
  READ: 5,
  WRITE: 6,
  LSTAT: 7,
  FSTAT: 8,
  SETSTAT: 9,
  FSETSTAT: 10,
  OPENDIR: 11,
  READDIR: 12,
  REMOVE: 13,
  MKDIR: 14,
  RMDIR: 15,
  REALPATH: 16,
  STAT: 17,
  RENAME: 18,
  READLINK: 19,
  SYMLINK: 20,
  STATUS: 101,
  HANDLE: 102,
  DATA: 103,
  NAME: 104,
  ATTRS: 105,
  EXTENDED: 200,
};
const FX = { OK: 0, EOF: 1, NO_SUCH_FILE: 2, PERMISSION_DENIED: 3, FAILURE: 4, BAD_MESSAGE: 5, OP_UNSUPPORTED: 8 };
const ATTR = { SIZE: 1, UIDGID: 2, PERMISSIONS: 4, ACMODTIME: 8, EXTENDED: 0x80000000 };
const OPEN = { READ: 1, WRITE: 2, APPEND: 4, CREAT: 8, TRUNC: 16, EXCL: 32 };
const MAX_READ = 256 * 1024;
const MAX_HANDLES = 128;
const MAX_MESSAGE = 512 * 1024;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

class SftpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function attrs(st) {
  return new Writer()
    .uint32(ATTR.SIZE | ATTR.UIDGID | ATTR.PERMISSIONS | ATTR.ACMODTIME)
    .uint64(st.size)
    .uint32(st.uid)
    .uint32(st.gid)
    .uint32(st.mode)
    .uint32(Math.floor(st.atimeMs / 1000))
    .uint32(Math.floor(st.mtimeMs / 1000))
    .toBuffer();
}

function readAttrs(r) {
  const flags = r.uint32();
  const a = {};
  if (flags & ATTR.SIZE) a.size = Number(r.uint64());
  if (flags & ATTR.UIDGID) {
    r.uint32();
    r.uint32();
  }
  if (flags & ATTR.PERMISSIONS) a.mode = r.uint32() & 0o7777;
  if (flags & ATTR.ACMODTIME) {
    a.atime = r.uint32();
    a.mtime = r.uint32();
  }
  if (flags & ATTR.EXTENDED) {
    const n = r.uint32();
    for (let i = 0; i < n; i++) {
      r.string();
      r.string();
    }
  }
  return a;
}

// Ligne façon « ls -l » (certains clients, FileZilla notamment, l'affichent telle quelle)
function longname(name, st) {
  const type = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : '-';
  const bits = 'rwxrwxrwx'.split('').map((c, i) => (st.mode & (0o400 >> i) ? c : '-')).join('');
  const d = st.mtime;
  const recent = Date.now() - d.getTime() < 180 * 86400_000;
  const when = `${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2)} ${recent ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ` ${d.getFullYear()}`}`;
  return `${type}${bits} ${String(st.nlink).padStart(3)} ${String(st.uid).padEnd(8)} ${String(st.gid).padEnd(8)} ${String(st.size).padStart(8)} ${when} ${name}`;
}

function fsError(err) {
  if (err instanceof SftpError) return err;
  if (err?.status === 404 || err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return new SftpError(FX.NO_SUCH_FILE, 'Fichier introuvable');
  if (err?.status === 400) return new SftpError(FX.PERMISSION_DENIED, 'En dehors du dossier de l’application');
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return new SftpError(FX.PERMISSION_DENIED, 'Accès refusé');
  if (err?.code === 'EEXIST') return new SftpError(FX.FAILURE, 'Existe déjà');
  if (err?.code === 'ENOTEMPTY') return new SftpError(FX.FAILURE, 'Dossier non vide');
  if (err?.code === 'EISDIR') return new SftpError(FX.FAILURE, 'C’est un dossier');
  return new SftpError(FX.FAILURE, err?.message || 'Échec');
}

/**
 * Session SFTP sur un canal SSH. root : dossier de l'application. channel : { send(buffer) }.
 * quota (NAS) : { left() → octets encore libres, add(octets) } ; les écritures qui agrandissent les fichiers au-delà
 * sont refusées.
 * Retourne { onData(buffer), onEnd() } pour SshConnection.
 */
export function sftpSession(root, channel, { quota = null } = {}) {
  let buf = Buffer.alloc(0);
  let ready = false;
  const handles = new Map();
  let nextHandle = 1;

  const reply = (w) => {
    const body = w.toBuffer();
    channel.send(Buffer.concat([new Writer().uint32(body.length).toBuffer(), body]));
  };
  const status = (id, code, message = '') => reply(new Writer().byte(T.STATUS).uint32(id).uint32(code).string(message).string(''));

  // chemin virtuel (« / » = dossier de l'application) → chemin réel, sans jamais sortir du dossier
  const virtual = (p) => path.posix.normalize(`/${String(p || '.').replace(/\\/g, '/')}`).replace(/(.)\/$/, '$1');
  const real = async (p, opts) => (await resolveInside(root, virtual(p).slice(1), opts)).target;

  const newHandle = (value) => {
    if (handles.size >= MAX_HANDLES) throw new SftpError(FX.FAILURE, 'Trop de fichiers ouverts');
    const h = String(nextHandle++);
    handles.set(h, value);
    return h;
  };
  const handle = (r, kind) => {
    const h = handles.get(r.text());
    if (!h || (kind && h.kind !== kind)) throw new SftpError(FX.FAILURE, 'Descripteur invalide');
    return h;
  };

  async function request(type, id, r) {
    switch (type) {
      case T.REALPATH: {
        const v = virtual(r.text());
        return reply(new Writer().byte(T.NAME).uint32(id).uint32(1).string(v).string(v).uint32(0));
      }
      case T.STAT:
      case T.LSTAT: {
        const p = await real(r.text(), { mustExist: true, noFollowLast: type === T.LSTAT });
        const st = type === T.LSTAT ? await lstat(p) : await stat(p);
        return reply(new Writer().byte(T.ATTRS).uint32(id).raw(attrs(st)));
      }
      case T.FSTAT: {
        const h = handle(r, 'file');
        return reply(new Writer().byte(T.ATTRS).uint32(id).raw(attrs(await h.fh.stat())));
      }
      case T.OPEN: {
        const p = await real(r.text());
        const pflags = r.uint32();
        const a = readAttrs(r);
        let flags = pflags & OPEN.WRITE ? (pflags & OPEN.READ ? constants.O_RDWR : constants.O_WRONLY) : constants.O_RDONLY;
        if (pflags & OPEN.APPEND) flags |= constants.O_APPEND;
        if (pflags & OPEN.CREAT) flags |= constants.O_CREAT;
        if (pflags & OPEN.TRUNC) flags |= constants.O_TRUNC;
        if (pflags & OPEN.EXCL) flags |= constants.O_EXCL;
        // lien symbolique : seulement vers un fichier qui existe dans le dossier (vérifié par real()) ; jamais à
        // travers un lien « cassé », qui pourrait créer un fichier en dehors
        const link = await lstat(p).catch(() => null);
        const target = link?.isSymbolicLink() ? await realpath(p) : p;
        const fh = await open(target, flags | constants.O_NOFOLLOW, a.mode ?? 0o644);
        const info = await fh.stat();
        if (info.isDirectory()) {
          await fh.close();
          throw new SftpError(FX.FAILURE, 'C’est un dossier');
        }
        // NAS : place encore libre au moment de l'ouverture en écriture
        const left = quota && pflags & OPEN.WRITE ? await quota.left() : Infinity;
        return reply(new Writer().byte(T.HANDLE).uint32(id).string(newHandle({ kind: 'file', fh, path: p, size: info.size, left })));
      }
      case T.READ: {
        const h = handle(r, 'file');
        const offset = Number(r.uint64());
        const len = Math.min(r.uint32(), MAX_READ);
        const data = Buffer.alloc(len);
        const { bytesRead } = await h.fh.read(data, 0, len, offset);
        if (!bytesRead) return status(id, FX.EOF, 'Fin du fichier');
        return reply(new Writer().byte(T.DATA).uint32(id).string(data.subarray(0, bytesRead)));
      }
      case T.WRITE: {
        const h = handle(r, 'file');
        const offset = Number(r.uint64());
        const data = r.string();
        // NAS : seul ce qui agrandit le fichier compte ; au-delà de la place libre, refusé
        const growth = Math.max(0, offset + data.length - (h.size ?? 0));
        if (quota && growth > h.left) throw new SftpError(FX.FAILURE, 'Espace du NAS plein');
        await h.fh.write(data, 0, data.length, offset);
        if (growth) {
          h.size = (h.size ?? 0) + growth;
          if (quota) {
            h.left -= growth;
            quota.add(growth);
          }
        }
        return status(id, FX.OK);
      }
      case T.CLOSE: {
        const key = r.text();
        const h = handles.get(key);
        if (!h) throw new SftpError(FX.FAILURE, 'Descripteur invalide');
        handles.delete(key);
        if (h.kind === 'file') await h.fh.close();
        return status(id, FX.OK);
      }
      case T.OPENDIR: {
        const p = await real(r.text(), { mustExist: true });
        if (!(await stat(p)).isDirectory()) throw new SftpError(FX.FAILURE, 'Ce n’est pas un dossier');
        const names = await readdir(p);
        return reply(new Writer().byte(T.HANDLE).uint32(id).string(newHandle({ kind: 'dir', path: p, names, pos: 0 })));
      }
      case T.READDIR: {
        const h = handle(r, 'dir');
        if (h.pos >= h.names.length) return status(id, FX.EOF, 'Fin du dossier');
        const batch = h.names.slice(h.pos, h.pos + 100);
        h.pos += batch.length;
        const w = new Writer().byte(T.NAME).uint32(id);
        const entries = [];
        for (const name of batch) {
          const st = await lstat(path.join(h.path, name)).catch(() => null);
          if (st) entries.push([name, st]);
        }
        w.uint32(entries.length);
        for (const [name, st] of entries) w.string(name).string(longname(name, st)).raw(attrs(st));
        return reply(w);
      }
      case T.SETSTAT:
      case T.FSETSTAT: {
        const target = type === T.SETSTAT ? await real(r.text(), { mustExist: true }) : handle(r, 'file').path;
        const a = readAttrs(r);
        if (a.size !== undefined) await truncate(target, a.size);
        if (a.mode !== undefined) await chmod(target, a.mode & 0o777);
        if (a.mtime !== undefined) await utimes(target, a.atime, a.mtime);
        return status(id, FX.OK);
      }
      case T.REMOVE: {
        const p = await real(r.text(), { mustExist: true, noFollowLast: true });
        if ((await lstat(p)).isDirectory()) throw new SftpError(FX.FAILURE, 'C’est un dossier');
        await unlink(p);
        return status(id, FX.OK);
      }
      case T.MKDIR: {
        const p = await real(r.text());
        const a = readAttrs(r);
        await mkdir(p, { mode: a.mode ?? 0o755 });
        return status(id, FX.OK);
      }
      case T.RMDIR: {
        const v = virtual(r.text());
        if (v === '/') throw new SftpError(FX.PERMISSION_DENIED, 'Dossier de l’application');
        await rmdir(await real(v, { mustExist: true, noFollowLast: true }));
        return status(id, FX.OK);
      }
      case T.RENAME:
        return renamePaths(id, r.text(), r.text(), false);
      case T.READLINK: {
        const target = await readlink(await real(r.text(), { mustExist: true, noFollowLast: true }));
        return reply(new Writer().byte(T.NAME).uint32(id).uint32(1).string(target).string(target).uint32(0));
      }
      case T.SYMLINK:
        throw new SftpError(FX.OP_UNSUPPORTED, 'Liens symboliques non autorisés');
      case T.EXTENDED: {
        const name = r.text();
        if (name === 'posix-rename@openssh.com') return renamePaths(id, r.text(), r.text(), true);
        throw new SftpError(FX.OP_UNSUPPORTED, 'Extension non prise en charge');
      }
      default:
        throw new SftpError(FX.OP_UNSUPPORTED, 'Opération non prise en charge');
    }
  }

  // RENAME (v3) : refusé si la destination existe ; posix-rename : la remplace
  async function renamePaths(id, from, to, overwrite) {
    if (virtual(from) === '/' || virtual(to) === '/') throw new SftpError(FX.PERMISSION_DENIED, 'Dossier de l’application');
    const src = await real(from, { mustExist: true, noFollowLast: true });
    const dest = await real(to, { noFollowLast: true });
    if (!overwrite && (await lstat(dest).then(() => true, () => false))) throw new SftpError(FX.FAILURE, 'La destination existe déjà');
    await rename(src, dest);
    return status(id, FX.OK);
  }

  async function message(msg) {
    const r = new Reader(msg);
    const type = r.byte();
    if (!ready) {
      if (type !== T.INIT) throw new Error('INIT attendu');
      ready = true;
      return reply(new Writer().byte(T.VERSION).uint32(3).string('posix-rename@openssh.com').string('1'));
    }
    const id = r.uint32();
    try {
      await request(type, id, r);
    } catch (err) {
      const e = err instanceof SftpError ? err : err?.message === 'message SSH tronqué' ? new SftpError(FX.BAD_MESSAGE, 'Message invalide') : fsError(err);
      status(id, e.code, e.message);
    }
  }

  return {
    async onData(data) {
      buf = buf.length ? Buffer.concat([buf, data]) : data;
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len > MAX_MESSAGE || len < 1) throw new Error('message SFTP invalide');
        if (buf.length < 4 + len) break;
        const msg = buf.subarray(4, 4 + len);
        buf = buf.subarray(4 + len);
        await message(msg);
      }
    },
    onEnd() {
      for (const h of handles.values()) if (h.kind === 'file') h.fh.close().catch(() => {});
      handles.clear();
    },
  };
}
