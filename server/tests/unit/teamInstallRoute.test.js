import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { makeBundle, tmp, sha } from './helpers/teamFixtures.js';

// Exercises the real team routes (/teams, /team-preview, /team-install) against a local fake catalog.
// Needs better-sqlite3 (Electron ABI): skipped under plain `node`, run by `npm run test:electron`.
const Database = (await import('better-sqlite3')).default;
let sqliteOk = false;
try { new Database(':memory:').close(); sqliteOk = true; } catch (_) {}
const skip = !sqliteOk && 'better-sqlite3 built for a different Node ABI; run: npm run test:electron';

const root = tmp('ruxt-team-route-');
let app, catalogServer, db, base, agentsDir;
const files = {};

if (sqliteOk) {
  const catalogAgents = [];
  const catalogTeams = [];
  const addTeam = (id, slugs, options = {}, catalogShaOverride) => {
    const b = makeBundle(slugs, { id, ...options });
    files[`/teams/${id}.ruxtteam`] = b.bytes;
    for (const m of b.teamJson.members) {
      catalogAgents.push({ slug: m.slug, name: m.name, role: m.role, version: m.version, sha256: m.sha256, size: m.size, url: `packages/${m.slug}.ruxt`, team: id });
    }
    catalogTeams.push({
      id, name: b.teamJson.name, description: b.teamJson.description, lead: b.teamJson.lead, members: slugs, count: slugs.length,
      bundle: `teams/${id}.ruxtteam`, sha256: catalogShaOverride || sha(b.bytes), size: b.bytes.length, permissions: { network: false, shell: false }
    });
    return b;
  };
  addTeam('good-team', ['tg-one', 'tg-two', 'tg-three']);
  addTeam('code-team', ['tc-safe', 'tc-code'], { mutate: { 'tc-code': (m) => { m.mcpServers = { x: { command: 'python', args: ['x.py'] } }; } } });
  addTeam('tamper-team', ['tt-one', 'tt-two'], { tamper: 'tt-two' });
  addTeam('badsha-team', ['tb-one', 'tb-two'], {}, 'e'.repeat(64));
  addTeam('part-team', ['tp-one', 'tp-two']);
  const fileTeam = makeBundle(['tf-one', 'tf-two'], { id: 'file-team' });

  catalogServer = http.createServer((req, res) => {
    if (req.url.startsWith('/catalog.json')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ schema: 1, agents: catalogAgents, teams: catalogTeams })); return; }
    const f = files[req.url];
    if (!f) { res.writeHead(404); res.end(); return; }
    res.writeHead(200); res.end(f);
  });
  await new Promise((r) => catalogServer.listen(0, '127.0.0.1', r));
  process.env.RUXT_CATALOG_URL = `http://127.0.0.1:${catalogServer.address().port}/catalog.json`;
  process.env.RUXT_DATA_DIR = path.join(root, 'data');
  process.env.RUXT_PACKAGES_DIR = fs.mkdirSync(path.join(root, 'empty-packages'), { recursive: true }) && path.join(root, 'empty-packages');
  agentsDir = path.join(root, 'data', 'agents');

  const express = (await import('express')).default;
  const router = (await import('../../routes/marketplace.js')).default;
  db = (await import('../../db.js')).default;
  const a = express();
  a.use(express.json({ limit: '50mb' }));
  a.use('/api/marketplace', router);
  app = http.createServer(a);
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
  globalThis.__fileTeamB64 = fileTeam.bytes.toString('base64');
  test.after(() => {
    app.close(); catalogServer.close();
    try { db.close(); } catch (_) {}
    fs.rmSync(root, { recursive: true, force: true });
  });
}

const call = async (method, url, body) => {
  const res = await fetch(`${base}/api/marketplace${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const installed = (slug) => fs.existsSync(path.join(agentsDir, slug, 'manifest.json'));

test('catalog teams are listed with install progress', { skip }, async () => {
  const r = await call('GET', '/teams?refresh=1');
  assert.equal(r.status, 200);
  const t = r.body.teams.find((x) => x.id === 'good-team');
  assert.ok(t);
  assert.equal(t.count, 3);
  assert.equal(t.installedCount, 0);
  assert.equal(t.members[0].name, 'Agent tg-one');
});

test('preview then install adds every member at once', { skip }, async () => {
  const p = await call('POST', '/team-preview', { teamId: 'good-team' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.ok(p.body.token);
  assert.deepEqual(p.body.members.map((m) => [m.slug, m.status]), [['tg-one', 'install'], ['tg-two', 'install'], ['tg-three', 'install']]);
  assert.equal(p.body.members[0].isLead, true);
  assert.ok(p.body.members[0].access.length > 0, 'permissions are shown for consent');
  assert.equal(installed('tg-one'), false, 'nothing is installed before confirmation');

  const i = await call('POST', '/team-install', { token: p.body.token });
  assert.equal(i.status, 200, JSON.stringify(i.body));
  assert.deepEqual(i.body.installed, ['tg-one', 'tg-two', 'tg-three']);
  for (const s of i.body.installed) assert.equal(installed(s), true);
  const rows = db.prepare("SELECT slug FROM agents WHERE slug IN ('tg-one','tg-two','tg-three')").all();
  assert.equal(rows.length, 3);

  assert.equal((await call('POST', '/team-install', { token: p.body.token })).status, 410, 'a token works once');
  const again = await call('POST', '/team-preview', { teamId: 'good-team' });
  assert.equal(again.body.alreadyInstalled, true);
  assert.equal(again.body.token, null);
  assert.equal((await call('GET', '/teams')).body.teams.find((x) => x.id === 'good-team').installedCount, 3);
});

test('a team with a code-running member is rejected and nothing is installed', { skip }, async () => {
  const p = await call('POST', '/team-preview', { teamId: 'code-team' });
  assert.equal(p.status, 422);
  assert.match(p.body.error, /tc-code.*MCP/);
  assert.equal(installed('tc-safe'), false);
  assert.equal(installed('tc-code'), false);
});

test('a bundle whose member was changed after packing is refused', { skip }, async () => {
  const p = await call('POST', '/team-preview', { teamId: 'tamper-team' });
  assert.equal(p.status, 400);
  assert.match(p.body.error, /tt-two/);
  assert.equal(installed('tt-one'), false);
});

test('a bundle that does not match its catalog checksum is refused', { skip }, async () => {
  const p = await call('POST', '/team-preview', { teamId: 'badsha-team' });
  assert.equal(p.status, 502);
  assert.match(p.body.error, /checksum/);
  assert.equal(installed('tb-one'), false);
});

test('agents that are already installed are skipped', { skip }, async () => {
  fs.cpSync(path.join(agentsDir, 'tg-one'), path.join(agentsDir, 'tp-one'), { recursive: true });
  const p = await call('POST', '/team-preview', { teamId: 'part-team' });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.deepEqual(p.body.members.map((m) => [m.slug, m.status]), [['tp-one', 'installed'], ['tp-two', 'install']]);
  const i = await call('POST', '/team-install', { token: p.body.token });
  assert.deepEqual(i.body.installed, ['tp-two']);
  assert.deepEqual(i.body.skipped, ['tp-one']);
});

test('a downloaded .ruxtteam file can be imported', { skip }, async () => {
  const p = await call('POST', '/team-preview', { fileBase64: globalThis.__fileTeamB64 });
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.source, 'file');
  assert.equal(p.body.team.id, 'file-team');
  const i = await call('POST', '/team-install', { token: p.body.token });
  assert.deepEqual(i.body.installed, ['tf-one', 'tf-two']);
  assert.equal(installed('tf-two'), true);
});

test('cancelling a preview discards it, and bad input is rejected', { skip }, async () => {
  const p = await call('POST', '/team-preview', { teamId: 'tamper-team' });
  assert.notEqual(p.status, 200);
  assert.equal((await call('POST', '/team-preview', {})).status, 400);
  assert.equal((await call('POST', '/team-preview', { teamId: 'Bad Id!' })).status, 400);
  assert.equal((await call('POST', '/team-preview', { teamId: 'nope-team' })).status, 404);
  assert.equal((await call('POST', '/team-preview', { fileBase64: Buffer.from('not a team').toString('base64') })).status, 400);
  assert.equal((await call('POST', '/team-install', { token: 'nope' })).status, 410);
  assert.equal((await call('DELETE', '/team-preview/nope')).status, 200);
});
