import path from 'node:path';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { promisify } from 'node:util';

// Statistiques des NAS (onglet Statistiques) : place occupée par le dossier et nombre de fichiers, mesurés avec du
// (en priorité basse) ; espace libre du disque qui le contient.
//  - historique : un point par heure, gardé 30 jours (fichier nas-stats.json) ;
//  - en direct : pendant que l'onglet est ouvert, nouvelle mesure toutes les 5 secondes au plus. Sur un très gros NAS,
//    l'écart grandit avec la durée de la mesure (20 fois plus), pour que du n'occupe jamais le processeur en continu.
//    Ces mesures restent en mémoire une heure (courbe « 1 h »).

const execFileAsync = promisify(execFile);
const EVERY = 3600_000;
const KEEP = 30 * 24 * 3600_000;
const LIVE_EVERY = 5000;
const LIVE_KEEP = 3600_000;
const LIVE_WAIT = 2500;

async function du(dir, args) {
  const { stdout } = await execFileAsync('nice', ['-n', '10', 'du', '-s', ...args, dir], { timeout: 10 * 60_000, maxBuffer: 1 << 20 });
  return Number(stdout.split(/\s+/)[0]);
}

export class NasStats {
  constructor({ apps, file }) {
    this.apps = apps;
    this.file = file;
    this.data = {}; // appId -> { at, size, files, took, history: [[t, size]] }
    this.recent = new Map(); // appId -> [[t, size]] : mesures en direct de la dernière heure (en mémoire)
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
    for (const id of this.recent.keys()) if (!this.apps.find(id)) this.recent.delete(id);
    this.save();
  }

  // Une seule mesure à la fois par NAS
  measure(app) {
    if (this.running.has(app.id)) return this.running.get(app.id);
    const job = (async () => {
      if (!this.apps.storageReady(app)) return null;
      const dir = this.apps.dir(app);
      const begin = Date.now();
      const [size, inodes] = await Promise.all([du(dir, ['-B1']), du(dir, ['--inodes']).catch(() => null)]);
      const now = Date.now();
      const entry = this.data[app.id] || { history: [] };
      entry.at = now;
      entry.took = now - begin;
      entry.size = size;
      entry.files = inodes === null ? null : Math.max(0, inodes - 1); // sans le dossier lui-même
      this.data[app.id] = entry;
      this.recent.set(app.id, [...(this.recent.get(app.id) || []).filter((p) => p[0] > now - LIVE_KEEP), [now, size]]);
      // historique : un point par heure (les mesures en direct ne font que le compléter)
      const last = entry.history.at(-1);
      if (!last || now - last[0] >= EVERY - 5 * 60_000) {
        entry.history = [...entry.history.filter((p) => p[0] > now - KEEP), [now, size]];
        this.save();
      }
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

  // live : onglet ouvert, nouvelle mesure si la dernière date un peu (sinon la valeur connue)
  async query(app, { live = false } = {}) {
    let entry = this.data[app.id];
    const due = !entry || (live && Date.now() - entry.at >= Math.max(LIVE_EVERY, (entry.took || 0) * 20));
    if (due) {
      // on attend un peu la mesure ; trop longue, elle continue en arrière-plan et servira à la demande suivante
      const fresh = await Promise.race([this.measure(app).catch(() => null), new Promise((r) => setTimeout(() => r(null), entry ? LIVE_WAIT : 8000))]);
      entry = fresh || this.data[app.id];
    }
    let disk = null;
    if (this.apps.storageReady(app)) {
      const s = await statfs(this.apps.dir(app)).catch(() => null);
      if (s) disk = { total: s.blocks * s.bsize, free: s.bavail * s.bsize, mount: app.base ? path.dirname(app.base) : null };
    }
    return {
      at: entry?.at || null,
      size: entry?.size ?? null,
      files: entry?.files ?? null,
      history: entry?.history || [],
      recent: this.recent.get(app.id) || [],
      measuring: this.running.has(app.id),
      disk,
    };
  }
}
