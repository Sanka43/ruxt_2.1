import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';

// Exercises the real /api/marketplace list + install routes against a local fake catalog server.
// Needs better-sqlite3 (Electron ABI): skipped under plain `node`, run by `npm run test:electron`.
const Database = (await import('better-sqlite3')).default;
let sqliteOk = false;
try { new Database(':memory:').close(); sqliteOk = true; } catch (_) {}
const skip = !sqliteOk && 'better-sqlite3 built for a different Node ABI; run: npm run test:electron';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-remote-test-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
let app, catalogServer, db, base, createArchive;
const files = {};
let catalog = { agents: [] };

if (sqliteOk) {
  ({ createArchive } = await import('../../services/safeArchive.js'));

  const makePackage = (slug, mutate) => {
    const dir = path.join(tmp, `src-${slug}`, slug);
    fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'agent.md'), '# Agent');
    fs.writeFileSync(path.join(dir, 'skills', 'SKILL.md'), '# Skill');
    const manifest = {
      format: 'ruxt-agent-package/v3', slug, name: `Agent ${slug}`, role: 'Tester', version: '1.0.0',
      agent: { persona: 'agent.md' }, adapters: { skill: 'skills/SKILL.md' },
      permissions: { filesystem: 'user', network: false, shell: false, desktopControl: false }
    };
    mutate?.(manifest, dir);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    const out = path.join(tmp, `${slug}.ruxt`);
    createArchive(dir, out);
    const bytes = fs.readFileSync(out);
    files[`/packages/${slug}.ruxt`] = bytes;
    return { slug, name: manifest.name, role: 'Tester', version: '1.0.0', sha256: sha(bytes), size: bytes.length, url: `packages/${slug}.ruxt` };
  };

  const good = makePackage('rc-good');
  const bad = { ...makePackage('rc-tampered'), sha256: 'd'.repeat(64) };
  const mcp = makePackage('rc-mcp', (m) => { m.mcpServers = { x: { command: 'node', args: ['x.js'] } }; });
  const codeAgent = { ...makePackage('rc-code'), runsCode: true };
  catalog = { agents: [good, bad, mcp, codeAgent] };

  catalogServer = http.createServer((req, res) => {
    if (req.url.startsWith('/catalog.json')) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(catalog)); return; }
    const f = files[req.url];
    if (!f) { res.writeHead(404); res.end(); return; }
    res.writeHead(200); res.end(f);
  });
  await new Promise((r) => catalogServer.listen(0, '127.0.0.1', r));
  process.env.RUXT_CATALOG_URL = `http://127.0.0.1:${catalogServer.address().port}/catalog.json`;
  process.env.RUXT_DATA_DIR = path.join(tmp, 'data');
  process.env.RUXT_PACKAGES_DIR = fs.mkdirSync(path.join(tmp, 'empty-packages'), { recursive: true }) && path.join(tmp, 'empty-packages');

  const express = (await import('express')).default;
  const router = (await import('../../routes/marketplace.js')).default;
  db = (await import('../../db.js')).default;
  const a = express();
  a.use(express.json());
  a.use('/api/marketplace', router);
  app = http.createServer(a);
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
  test.after(() => {
    app.close(); catalogServer.close();
    try { db.close(); } catch (_) {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });
}

const post = async (url, body) => {
  const res = await fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

test('remote catalog agents are listed and flagged', { skip }, async () => {
  const data = await (await fetch(`${base}/api/marketplace/agents?refresh=1`)).json();
  const good = data.agents.find((a) => a.slug === 'rc-good');
  assert.ok(good, 'remote agent should be listed');
  assert.equal(good.isRemote, true);
  assert.equal(good.isInstalled, false);
  assert.equal(data.remoteCatalog.source, 'network');
  assert.equal(data.agents.some((a) => a.slug === 'rc-code'), false, 'code-running agents are website-download only');
  assert.equal(data.agents.some((a) => ['ruxt', 'julian-vance', 'donald-trump-supervisor', 'blender-agent'].includes(a.slug)), false, 'the old built-in catalog is no longer listed');
});

test('installing a remote agent downloads, verifies and installs it', { skip }, async () => {
  const r = await post('/api/marketplace/install', { slug: 'rc-good' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.success, true);
  assert.ok(fs.existsSync(path.join(tmp, 'data', 'agents', 'rc-good', 'manifest.json')));
  const data = await (await fetch(`${base}/api/marketplace/agents`)).json();
  assert.equal(data.agents.find((a) => a.slug === 'rc-good').isInstalled, true);
});

test('a package that does not match its catalog checksum is refused', { skip }, async () => {
  const r = await post('/api/marketplace/install', { slug: 'rc-tampered' });
  assert.equal(r.status, 502);
  assert.match(r.body.error, /checksum/);
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'agents', 'rc-tampered')), false);
});

test('a remote package that declares MCP servers is rejected and removed', { skip }, async () => {
  const r = await post('/api/marketplace/install', { slug: 'rc-mcp' });
  assert.equal(r.status, 422);
  assert.match(r.body.error, /MCP/);
  assert.equal(fs.existsSync(path.join(tmp, 'data', 'agents', 'rc-mcp')), false);
});
