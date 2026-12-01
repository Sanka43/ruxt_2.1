import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import {
  getCatalogUrl, parseCatalog, loadRemoteCatalog, downloadRemotePackage, assertRemotePackageSafe, DEFAULT_CATALOG_URL
} from '../../services/remoteCatalog.js';
import { createArchive, extractArchiveSafely } from '../../services/safeArchive.js';
import { validateAgentManifest } from '../../services/manifestValidator.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

function makePackage(slug, mutate) {
  const dir = path.join(tmp(), slug);
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.md'), '# Agent\n');
  fs.writeFileSync(path.join(dir, 'skills', 'SKILL.md'), '# Skill\n');
  const manifest = {
    format: 'ruxt-agent-package/v3', slug, name: 'Test Agent', role: 'Tester', version: '1.0.0',
    agent: { persona: 'agent.md' }, adapters: { skill: 'skills/SKILL.md' },
    permissions: { filesystem: 'user', network: false, shell: false, desktopControl: false }
  };
  mutate?.(manifest, dir);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  const file = path.join(tmp(), `${slug}.ruxt`);
  createArchive(dir, file);
  return { dir, manifest, bytes: fs.readFileSync(file) };
}

async function serve(routes) {
  const server = http.createServer((req, res) => {
    const r = routes[req.url];
    if (!r) { res.writeHead(404); res.end(); return; }
    res.writeHead(r.status || 200, { 'Content-Type': r.type || 'application/json' });
    res.end(r.body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)), server };
}

test('getCatalogUrl: default, custom and disabled', () => {
  assert.equal(getCatalogUrl({}), DEFAULT_CATALOG_URL);
  assert.equal(getCatalogUrl({ RUXT_CATALOG_URL: 'https://x.test/c.json' }), 'https://x.test/c.json');
  assert.equal(getCatalogUrl({ RUXT_CATALOG_URL: 'off' }), null);
});

test('parseCatalog keeps valid entries and drops unsafe ones', () => {
  const base = 'https://example.github.io/repo/catalog.json';
  const good = { slug: 'good-agent', name: 'Good', role: 'Dev', version: '1.0.0', sha256: 'a'.repeat(64), size: 1000, url: 'packages/good-agent.ruxt' };
  const out = parseCatalog({
    agents: [
      good,
      { ...good, slug: 'bad-sha', sha256: 'xyz' },
      { ...good, slug: 'other-origin', url: 'https://evil.test/p.ruxt' },
      { ...good, slug: 'ruxt' },
      { ...good, slug: 'too-big', size: 50 * 1024 * 1024 },
      { ...good, slug: 'bad-version', version: 'latest' },
      { ...good, slug: 'http-url', url: 'http://example.github.io/repo/p.ruxt' },
      { ...good },
      null
    ]
  }, base);
  assert.deepEqual(out.map((a) => a.slug), ['good-agent']);
  assert.equal(out[0].url, 'https://example.github.io/repo/packages/good-agent.ruxt');
});

test('loadRemoteCatalog: network, then cache, then stale cache when the server is gone', async () => {
  const entry = { slug: 'net-agent', name: 'Net', role: 'Dev', version: '1.0.0', sha256: 'b'.repeat(64), size: 10, url: 'packages/net-agent.ruxt' };
  const s = await serve({ '/catalog.json': { body: JSON.stringify({ agents: [entry] }) } });
  const cacheFile = path.join(tmp(), 'cache.json');
  const url = `${s.base}/catalog.json`;

  const first = await loadRemoteCatalog({ url, cacheFile, now: 1000 });
  assert.equal(first.source, 'network');
  assert.equal(first.agents[0].slug, 'net-agent');

  await s.close();
  const second = await loadRemoteCatalog({ url, cacheFile, now: 2000, ttlMs: 60000 });
  assert.equal(second.source, 'cache');

  const third = await loadRemoteCatalog({ url, cacheFile, now: 999999, ttlMs: 60000 });
  assert.equal(third.source, 'stale-cache');
  assert.equal(third.agents.length, 1);
  assert.ok(third.error);
});

test('loadRemoteCatalog never throws: offline with no cache gives an empty list', async () => {
  const r = await loadRemoteCatalog({ url: 'http://127.0.0.1:1/catalog.json', cacheFile: path.join(tmp(), 'c.json'), fetchImpl: async () => { throw new Error('offline'); } });
  assert.deepEqual(r.agents, []);
  assert.equal(r.source, 'none');
  assert.equal((await loadRemoteCatalog({ url: null })).source, 'disabled');
});

test('downloadRemotePackage verifies size and checksum', async () => {
  const pkg = makePackage('dl-agent');
  const s = await serve({ '/p.ruxt': { type: 'application/octet-stream', body: pkg.bytes } });
  try {
    const entry = { slug: 'dl-agent', url: `${s.base}/p.ruxt`, sha256: sha(pkg.bytes), size: pkg.bytes.length };
    const dest = path.join(tmp(), 'out.ruxt');
    await downloadRemotePackage(entry, dest);
    assert.equal(sha(fs.readFileSync(dest)), entry.sha256);

    await assert.rejects(downloadRemotePackage({ ...entry, sha256: 'c'.repeat(64) }, path.join(tmp(), 'bad.ruxt')), /checksum/);
    await assert.rejects(downloadRemotePackage({ ...entry, size: pkg.bytes.length + 5 }, path.join(tmp(), 'bad2.ruxt')), /size/);
  } finally {
    await s.close();
  }
});

test('a downloaded package extracts and passes the remote safety checks', async () => {
  const pkg = makePackage('safe-agent');
  const s = await serve({ '/p.ruxt': { body: pkg.bytes } });
  try {
    const dest = await downloadRemotePackage({ url: `${s.base}/p.ruxt`, sha256: sha(pkg.bytes), size: pkg.bytes.length }, path.join(tmp(), 'p.ruxt'));
    const target = tmp();
    extractArchiveSafely(dest, target);
    const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf8'));
    assert.deepEqual(validateAgentManifest(manifest, target).errors, []);
    assert.deepEqual(assertRemotePackageSafe(target, manifest, 'safe-agent'), []);
  } finally {
    await s.close();
  }
});

test('assertRemotePackageSafe rejects code-running or mismatched packages', () => {
  const withMcp = makePackage('mcp-agent', (m) => { m.mcpServers = { x: { command: 'python', args: ['x.py'] } }; });
  assert.ok(assertRemotePackageSafe(withMcp.dir, withMcp.manifest, 'mcp-agent').some((p) => /MCP/.test(p)));

  const withScript = makePackage('script-agent', (m, d) => fs.writeFileSync(path.join(d, 'run.ps1'), 'x'));
  assert.ok(assertRemotePackageSafe(withScript.dir, withScript.manifest, 'script-agent').some((p) => /run\.ps1/.test(p)));

  const desktop = makePackage('desk-agent', (m) => { m.permissions.desktopControl = true; });
  assert.ok(assertRemotePackageSafe(desktop.dir, desktop.manifest, 'desk-agent').some((p) => /desktop/.test(p)));

  const wrongSlug = makePackage('slug-agent');
  assert.ok(assertRemotePackageSafe(wrongSlug.dir, wrongSlug.manifest, 'different').some((p) => /slug/.test(p)));
});

test('parseCatalog carries runsCode and team so the app can skip code-running agents', () => {
  const base = 'https://example.github.io/repo/catalog.json';
  const e = { slug: 'code-agent', name: 'Code', role: 'Dev', version: '1.0.0', sha256: 'a'.repeat(64), size: 1000, url: 'packages/code-agent.ruxt' };
  const [a, b] = parseCatalog({ agents: [{ ...e, runsCode: true }, { ...e, slug: 'team-agent', team: 'dev-team' }] }, base);
  assert.equal(a.runsCode, true);
  assert.equal(a.team, null);
  assert.equal(b.runsCode, false);
  assert.equal(b.team, 'dev-team');
});

test('parseTeams keeps valid teams and drops unsafe ones', async () => {
  const { parseTeams } = await import('../../services/remoteCatalog.js');
  const base = 'https://example.github.io/repo/catalog.json';
  const good = { id: 'dev-team', name: 'Dev Team', description: 'd', lead: 'a-agent', members: ['a-agent', 'b-agent'], bundle: 'teams/dev-team.ruxtteam', sha256: 'a'.repeat(64), size: 5000, permissions: { shell: true } };
  const out = parseTeams({ teams: [
    good,
    { ...good, id: 'bad-sha', sha256: 'nope' },
    { ...good, id: 'other-origin', bundle: 'https://evil.test/t.ruxtteam' },
    { ...good, id: 'huge', size: 100 * 1024 * 1024 },
    { ...good, id: 'no-members', members: [] },
    { ...good, id: 'dupe-members', members: ['a-agent', 'a-agent'] },
    { ...good, id: 'only-ruxt', members: ['ruxt'] },
    { ...good },
    null
  ] }, base);
  assert.deepEqual(out.map((t) => t.id), ['dev-team']);
  assert.equal(out[0].url, 'https://example.github.io/repo/teams/dev-team.ruxtteam');
  assert.equal(out[0].count, 2);
  assert.equal(out[0].permissions.shell, true);
  assert.equal(out[0].lead, 'a-agent');
});
