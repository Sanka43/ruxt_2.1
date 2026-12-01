import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { fileURLToPath } from 'url';

// Needs better-sqlite3 for this Node (approvals touch the database): run `npm run test:electron`.
const Database = (await import('better-sqlite3')).default;
let sqliteOk = false;
try { new Database(':memory:').close(); sqliteOk = true; } catch (_) {}
const skip = !sqliteOk && 'better-sqlite3 built for a different Node ABI; run: npm run test:electron';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, '../../builtin/browser-mcp.mjs');
const chromeList = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'];
const chrome = process.env.RUXT_BROWSER_EXECUTABLE || chromeList.find((f) => fs.existsSync(f));

async function setup() {
  process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-relay-test-'));
  const express = (await import('express')).default;
  const { default: approvals } = await import('../../routes/toolApprovals.js');
  const { relayEnv } = await import('../../services/hostRelay.js');
  const app = express();
  app.use(express.json());
  app.use('/api/tool-approvals', approvals);
  const api = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${api.address().port}/api/tool-approvals`;
  const env = { ...relayEnv('web-operator'), RUXT_APPROVAL_URL: `${base}/relay` };
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const waitPending = async () => { for (let i = 0; i < 60; i++) { const { pending } = await (await fetch(base)).json(); if (pending.length) return pending[0]; await new Promise((r) => setTimeout(r, 100)); } throw new Error('no approval became pending'); };
  return { api, base, env, post, waitPending };
}

test('relay: bad token is refused, never-tools pass at once, always-tools wait for the user', { skip }, async (t) => {
  const { api, env, post, waitPending } = await setup();
  t.after(() => api.close());
  assert.equal((await post('/relay', { token: 'nope', agentSlug: 'web-operator', tool: 'browser_snapshot' })).status, 403);
  assert.equal((await post('/relay', { token: env.RUXT_HOST_TOKEN, agentSlug: '../x', tool: 'browser_snapshot' })).status, 400);

  const free = await (await post('/relay', { token: env.RUXT_HOST_TOKEN, agentSlug: 'web-operator', tool: 'browser_snapshot', args: {} })).json();
  assert.equal(free.approved, true);

  const asked = post('/relay', { token: env.RUXT_HOST_TOKEN, agentSlug: 'web-operator', tool: 'browser_click_sensitive', args: { ref: 'e1', reason: 'buy' } }).then((r) => r.json());
  const pending = await waitPending();
  assert.equal(pending.tool, 'browser_click_sensitive');
  await post(`/${pending.id}`, { decision: 'deny' });
  assert.equal((await asked).approved, false);

  const again = post('/relay', { token: env.RUXT_HOST_TOKEN, agentSlug: 'web-operator', tool: 'browser_click_sensitive', args: { ref: 'e1', reason: 'buy' } }).then((r) => r.json());
  await post(`/${(await waitPending()).id}`, { decision: 'approve' });
  assert.equal((await again).approved, true);
});

test('host-launched browser: a sensitive click needs the user, and no answer means no', { skip: skip || (!chrome && 'no Chrome/Edge found'), timeout: 90_000 }, async (t) => {
  const { McpProcessClient } = await import('../../services/mcpClientManager.js');
  const { api, env, post, waitPending } = await setup();
  const site = http.createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<title>S</title><form onsubmit="document.title=\'SENT\';return false"><button type=submit>Send message</button></form>'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const port = site.address().port;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-browser-'));
  const mk = (extraEnv) => new McpProcessClient('relay:browser', {
    command: process.execPath, args: [SERVER], timeoutMs: 60_000,
    env: { ELECTRON_RUN_AS_NODE: '1', RUXT_BROWSER_EXECUTABLE: chrome, RUXT_BROWSER_PROFILE: profile, RUXT_BROWSER_POLICY: JSON.stringify({ domains: ['127.0.0.1'], headless: true }), ...extraEnv }
  }, here);
  const client = mk(env);
  t.after(async () => { try { await client.callTool('browser_close', {}); } catch (_) {} client.shutdown(); site.close(); api.close(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {} });
  const txt = (r) => r.content.map((c) => c.text || '').join('\n');
  await client.start();

  const nav = await client.callTool('browser_navigate', { url: `http://127.0.0.1:${port}/` }); // policy "never": no prompt
  assert.ok(!nav.isError, txt(nav));
  const ref = /\[(e\d+)\][^\n]*Send message/.exec(txt(nav))[1];

  // user denies
  const denied = client.callTool('browser_click_sensitive', { ref, reason: 'send the message' });
  await post(`/${(await waitPending()).id}`, { decision: 'deny' });
  const d = await denied;
  assert.equal(d.isError, true);
  assert.match(txt(d), /did not approve/);
  const title = await client.callTool('browser_get_text', {});
  assert.doesNotMatch(txt(title), /SENT/);

  // user approves
  const ok = client.callTool('browser_click_sensitive', { ref, reason: 'send the message' });
  await post(`/${(await waitPending()).id}`, { decision: 'approve' });
  assert.ok(!(await ok).isError);

  // RuXt unreachable: fail closed
  const lonely = mk({ ...env, RUXT_APPROVAL_URL: 'http://127.0.0.1:9/api/tool-approvals/relay' });
  await lonely.start();
  const blocked = await lonely.callTool('browser_navigate', { url: `http://127.0.0.1:${port}/` });
  lonely.shutdown();
  assert.equal(blocked.isError, true);
  assert.match(txt(blocked), /did not approve/);
});

test('host-launched browser registers a control port, and the app can reach it (status, pause, stop)', { skip: skip || (!chrome && 'no Chrome/Edge found'), timeout: 90_000 }, async (t) => {
  const { McpProcessClient, mcpClientManager } = await import('../../services/mcpClientManager.js');
  const express = (await import('express')).default;
  const { default: browserLive } = await import('../../routes/browserLive.js');
  const { default: approvals } = await import('../../routes/toolApprovals.js');
  const { relayEnv } = await import('../../services/hostRelay.js');
  process.env.RUXT_DATA_DIR ||= fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-relay-test-'));
  const app = express();
  app.use(express.json());
  app.use('/api/tool-approvals', approvals);
  app.use('/api/browser-live', browserLive);
  const api = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${api.address().port}/api`;
  const env = { ...relayEnv('zz-hosted'), RUXT_APPROVAL_URL: `${base}/tool-approvals/relay`, RUXT_REGISTER_URL: `${base}/browser-live/register` };
  const site = http.createServer((_q, r) => { r.setHeader('content-type', 'text/html'); r.end('<title>Hosted</title><h1>Hi</h1>'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-browser-'));
  // the "host": a server RuXt did NOT start through its own client map. zz-hosted has no manifest, so the policy is the default (never) and navigate needs a listed site.
  const host = new McpProcessClient('host:browser', {
    command: process.execPath, args: [SERVER], timeoutMs: 60_000,
    env: { ELECTRON_RUN_AS_NODE: '1', RUXT_BROWSER_EXECUTABLE: chrome, RUXT_BROWSER_PROFILE: profile, RUXT_BROWSER_POLICY: JSON.stringify({ domains: ['127.0.0.1'], headless: true }), ...env }
  }, here);
  t.after(async () => { try { await mcpClientManager.controlBrowser('zz-hosted', 'ruxt_ctl_stop'); } catch (_) {} host.shutdown(); site.close(); api.close(); try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {} });
  await host.start();

  // registration is refused with a wrong token, accepted with the right one (the server does it by itself)
  assert.equal((await fetch(`${base}/browser-live/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'x', agentSlug: 'zz-hosted', port: 1, controlToken: 'y' }) })).status, 403);
  for (let i = 0; i < 50 && !mcpClientManager.activeBrowserAgents().includes('zz-hosted'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(mcpClientManager.activeBrowserAgents().includes('zz-hosted'), 'the hosted browser registered itself');

  // legacy policy for zz-hosted is "never" only when a manifest exists; without one authorizeTool says never -> allowed
  await host.callTool('browser_navigate', { url: `http://127.0.0.1:${site.address().port}/` });
  const list = await (await fetch(`${base}/browser-live/sessions`)).json();
  const s = list.sessions.find((x) => x.slug === 'zz-hosted');
  assert.equal(s.open, true);
  assert.equal(s.title, 'Hosted');
  assert.equal((await fetch(`${base}/browser-live/zz-hosted/screenshot`)).status, 200);
  assert.equal((await fetch(`${base}/browser-live/zz-hosted/pause`, { method: 'POST' })).status, 200);
  assert.equal((await (await fetch(`${base}/browser-live/sessions`)).json()).sessions.find((x) => x.slug === 'zz-hosted').mode, 'paused');
  assert.equal((await fetch(`${base}/browser-live/zz-hosted/resume`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${base}/browser-live/zz-hosted/stop`, { method: 'POST' })).status, 200);
});
