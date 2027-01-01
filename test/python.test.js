import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { startTestPanel, waitFor } from './helpers.js';
import { cleanLang, startScript } from '../src/apps/python.js';

// Python 3 avec le module venv sur cette machine ? (sinon la partie « vrai bot » est sautée)
const hasPythonVenv = (() => {
  try {
    execFileSync('python3', ['-c', 'import venv, ensurepip'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

test('bots Python : script de la commande de démarrage, langage', () => {
  assert.equal(startScript('python3 main.py'), 'main.py');
  assert.equal(startScript('python -u bot.py --debug'), 'bot.py');
  assert.equal(startScript('DEBUG=1 python3.12 src/app.py'), 'src/app.py');
  assert.equal(startScript('python3 -m monbot'), null);
  assert.equal(startScript('node index.js'), null);
  assert.equal(cleanLang(undefined), 'node');
  assert.equal(cleanLang('python'), 'python');
  assert.throws(() => cleanLang('ruby'), /Langage inconnu/);
});

test('bots Python : commandes par défaut, langage modifiable, script manquant refusé', async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();

  let res = await ctx.request('POST', '/api/apps', { body: { name: 'Bot Py', type: 'bot', lang: 'python', source: 'empty' } });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const app = res.data.app;
  assert.equal(app.lang, 'python');
  assert.equal(app.startCommand, 'python3 main.py');
  assert.equal(app.installCommand, 'pip install -r requirements.txt');
  // un bot Node.js garde npm
  res = await ctx.request('POST', '/api/apps', { body: { name: 'Bot JS', type: 'bot', source: 'empty' } });
  assert.equal(res.data.app.startCommand, 'npm start');
  assert.equal(res.data.app.installCommand, 'npm install');
  // pas de modèle Python ; langage inconnu
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'X', type: 'bot', lang: 'python', source: 'template' } })).status, 400);
  assert.equal((await ctx.request('POST', '/api/apps', { body: { name: 'Y', type: 'bot', lang: 'ruby', source: 'empty' } })).status, 400);

  // main.py absent : démarrage refusé avec une explication
  res = await ctx.request('POST', `/api/apps/${app.id}/start`);
  assert.equal(res.status, 409);
  assert.match(res.data.error, /main\.py introuvable/);

  // langage modifiable (et enregistré) dans les paramètres
  res = await ctx.request('PATCH', `/api/apps/${app.id}`, { body: { lang: 'node' } });
  assert.equal(res.data.app.lang, 'node');
  res = await ctx.request('PATCH', `/api/apps/${app.id}`, { body: { lang: 'python' } });
  assert.equal(res.data.app.lang, 'python');
  assert.equal((await ctx.request('PATCH', `/api/apps/${app.id}`, { body: { lang: 'ruby' } })).status, 400);

  // pas de requirements.txt : installation ignorée, sans erreur
  await ctx.request('POST', `/api/apps/${app.id}/tasks/install`, { body: {} });
  const log = ctx.panel.apps.logsFor(app.id);
  await waitFor(() => log.lines.some((l) => /Pas de requirements\.txt/.test(l.m)));
});

test('bots Python : environnement virtuel, pip, démarrage avec le python3 du bot', { skip: !hasPythonVenv && 'python3 avec venv absent' }, async (t) => {
  const ctx = await startTestPanel();
  t.after(() => ctx.close());
  await ctx.setupAdmin();
  const app = (await ctx.request('POST', '/api/apps', { body: { name: 'Bot venv', type: 'bot', lang: 'python', source: 'empty' } })).data.app;
  const put = (file, content) => ctx.request('PUT', `/api/apps/${app.id}/files/content`, { body: { path: file, content } });
  // requirements.txt sans paquet : pip n'a rien à télécharger (le test marche hors ligne)
  await put('requirements.txt', '# aucune dépendance\n');
  await put(
    'main.py',
    ['import os, sys, time', 'print("PREFIX", sys.prefix)', 'print("VENV", os.environ.get("VIRTUAL_ENV", "-"))', 'print("TOKEN", os.environ.get("DISCORD_TOKEN", "-"))', 'while True:', '    time.sleep(1)', ''].join('\n'),
  );
  await ctx.request('PATCH', `/api/apps/${app.id}`, { body: { env: { DISCORD_TOKEN: 'abc' } } });
  const log = ctx.panel.apps.logsFor(app.id);
  const text = () => log.lines.map((l) => l.m).join('\n');

  // installation : le .venv est créé, puis pip (celui du .venv) lit requirements.txt
  await ctx.request('POST', `/api/apps/${app.id}/tasks/install`, { body: {} });
  await waitFor(async () => /✔ Installation|✖/.test(text()) && !(await ctx.request('GET', `/api/apps/${app.id}`)).data.runtime.busy, { timeout: 120000 });
  assert.match(text(), /Création de l’environnement virtuel Python \(\.venv\)/);
  assert.ok(existsSync(path.join(app.dir, '.venv', 'bin', 'python3')), text());
  assert.match(text(), /\$ pip install -r requirements\.txt/);
  assert.doesNotMatch(text(), /✖/);

  // démarrage : python3 est celui du .venv ; les print() arrivent tout de suite (sortie non tamponnée)
  const res = await ctx.request('POST', `/api/apps/${app.id}/start`);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  await waitFor(() => /TOKEN abc/.test(text()), { timeout: 20000 });
  const venv = path.join(app.dir, '.venv');
  assert.match(text(), new RegExp(`PREFIX ${venv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(text(), new RegExp(`VENV ${venv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal((await ctx.request('GET', `/api/apps/${app.id}`)).data.runtime.status, 'running');
  await ctx.request('POST', `/api/apps/${app.id}/stop`);
});
