import path from 'node:path';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { promisify } from 'node:util';

// Statistiques des NAS (onglet Statistiques) : place occupée par le dossier et nombre de fichiers, mesurés toutes les
// heures avec du (en priorité basse), gardés 30 jours ; espace libre du disque qui le contient.

const execFileAsync = promisify(execFile);
const EVERY = 3600_000;
const KEEP = 30 * 24 * 3600_000;

async function du(dir, args) {
  const { stdout } = await execFileAsync('nice', ['-n', '10', 'du', '-s', ...args, dir], { timeout: 10 * 60_000, maxBuffer: 1 << 20 });
  return Number(stdout.split(/\s+/)[0]);
}

export class NasStats {
  constructor({ apps, file }) {
    this.apps = apps;
    this.file = file;
    this.data = {}; // appId -> { at, size, files, history: [[t, size]] }
    this.running = new Map();
    try {
      this.data = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      // premier lancement
    }
  }

  start() {
    this.timer = setInterval(() => this.sampleAll().catch(() => {}), EVERY);
    this.timer.unref?.();
    this.first = setTimeout(() => this.sampleAll().catch(() => {}), 30_000);
    this.first.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.first);
  }

  async sampleAll() {
    for (const app of this.apps.apps.filter((a) => a.type === 'nas')) await this.measure(app).catch(() => {});
    // NAS supprimés : leurs mesures partent aussi
    for (const id of Object.keys(this.data)) if (!this.apps.find(id)) delete this.data[id];
    this.save();
  }

  // Une seule mesure à la fois par NAS
  measure(app) {
    if (this.running.has(app.id)) return this.running.get(app.id);
    const job = (async () => {
      if (!this.apps.storageReady(app)) return null;
      const dir = this.apps.dir(app);
      const [size, inodes] = await Promise.all([du(dir, ['-B1']), du(dir, ['--inodes']).catch(() => null)]);
      const now = Date.now();
      const entry = this.data[app.id] || { history: [] };
      entry.at = now;
      entry.size = size;
      entry.files = inodes === null ? null : Math.max(0, inodes - 1); // sans le dossier lui-même
      entry.history = [...entry.history.filter((p) => p[0] > now - KEEP), [now, size]];
      this.data[app.id] = entry;
      this.save();
      return entry;
    })().finally(() => this.running.delete(app.id));
    this.running.set(app.id, job);
    return job;
  }

  save() {
    try {
      writeFileSync(this.file, JSON.stringify(this.data));
    } catch {
      // disque plein ou en lecture seule : les mesures restent en mémoire
    }
  }

  async query(app) {
    let entry = this.data[app.id];
    // jamais mesuré : on attend un peu la première mesure (sinon elle continue en arrière-plan)
    if (!entry) entry = await Promise.race([this.measure(app).catch(() => null), new Promise((r) => setTimeout(() => r(null), 8000))]);
    let disk = null;
    if (this.apps.storageReady(app)) {
      const s = await statfs(this.apps.dir(app)).catch(() => null);
      if (s) disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize, mount: app.base ? path.dirname(app.base) : null };
    }
    return { at: entry?.at || null, size: entry?.size ?? null, files: entry?.files ?? null, history: entry?.history || [], disk };
  }
}
