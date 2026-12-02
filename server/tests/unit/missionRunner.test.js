import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-db-'));
process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-missions-'));
const { default: db } = await import('../../db.js');
const svc = await import('../../services/missionService.js');
const run = await import('../../services/missionRunner.js');

for (const [slug, name, role] of [['julian-vance', 'Julian', 'Frontend Engineer'], ['amara-okoye', 'Amara', 'Researcher']]) {
  db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run(slug, name, slug, role, `${role} agent`, '{}');
}
const cfg = { active_provider: 'gemini', gemini_model: 'g' };
const team = svc.createTeam({ name: 'Runner team', members: ['julian-vance', 'amara-okoye'] });

const steps = (extra = {}) => [
  { title: 'Research', description: 'find facts', assignee: 'amara-okoye', dependsOn: [], acceptance: 'facts listed' },
  { title: 'Design', description: 'sketch', assignee: 'julian-vance', dependsOn: [], acceptance: 'sketch exists' },
  { title: 'Build', description: 'make it', assignee: 'julian-vance', dependsOn: [0, 1], acceptance: 'works', ...extra },
  { title: 'Summary', description: 'wrap up', assignee: 'ruxt', dependsOn: [2], acceptance: 'summary' }
];

async function approvedMission(stepList = steps()) {
  const gen = async () => ({ content: JSON.stringify({ status: 'plan', summary: 'S', steps: stepList }) });
  let m = await svc.createMission({ teamId: team.id, goal: 'Ship a page', settings: cfg, generate: gen });
  assert.equal(m.status, 'awaiting_plan_approval');
  m = await svc.resolvePlanApproval(m.id, { decision: 'approve' });
  assert.equal(m.status, 'approved');
  return m;
}
const titleOf = (args) => /# Your step: (.+)/.exec(args.userMessage)?.[1];
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await new Promise((r) => setTimeout(r, 5)); }
  throw new Error('timed out waiting');
};

test('independent steps run in parallel, dependent steps get the real output of what they need', async () => {
  const m = await approvedMission();
  let live = 0, peak = 0;
  const prompts = {};
  const generate = async (args) => {
    const t = titleOf(args);
    prompts[t] = args.userMessage;
    live++; peak = Math.max(peak, live);
    await new Promise((r) => setTimeout(r, 30));
    live--;
    return { content: `RESULT-OF-${t.toUpperCase()}` };
  };
  const done = await run.startMission(m.id, { wait: true, generate, settings: cfg });
  assert.equal(done.status, 'awaiting_milestone');
  assert.equal(peak, 2);
  assert.deepEqual(done.steps.map((s) => s.status), ['done', 'done', 'done', 'done']);
  assert.match(prompts.Build, /RESULT-OF-RESEARCH/);
  assert.match(prompts.Build, /RESULT-OF-DESIGN/);
  assert.match(prompts.Build, /Done when: works/);
  assert.match(prompts.Build, /Ship a page/);
  assert.doesNotMatch(prompts.Design, /RESULT-OF-RESEARCH/);
  assert.match(prompts.Summary, /RESULT-OF-BUILD/);
  const files = done.steps.map((s) => s.artifact_path);
  assert.equal(new Set(files).size, 4);
  for (const f of files) assert.ok(fs.existsSync(f));
  assert.ok(fs.readFileSync(done.report_path, 'utf8').includes('RESULT-OF-SUMMARY'));
  assert.equal(done.pendingApproval.gate, 'milestone');
  const fin = await run.resolveMilestone(m.id, done.pendingApproval.id, { decision: 'approve' });
  assert.equal(fin.status, 'done');
  assert.ok(fin.events.some((e) => e.type === 'finished'));
});

test('Gate 2: a step marked requiresApproval waits for the user, then runs', async () => {
  const m = await approvedMission(steps({ requiresApproval: true, approvalReason: 'publishes the page' }));
  const ran = [];
  const generate = async (args) => { ran.push(titleOf(args)); return { content: 'ok' }; };
  let cur = await run.startMission(m.id, { wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'awaiting_action_approval');
  assert.deepEqual(ran.sort(), ['Design', 'Research']);
  assert.equal(cur.pendingApprovals.length, 1);
  const ap = cur.pendingApprovals[0];
  assert.equal(ap.gate, 'action');
  assert.equal(ap.payload.reason, 'publishes the page');
  assert.deepEqual(ap.payload.uses, ['Research', 'Design']);
  await assert.rejects(() => run.resolveActionApproval(m.id, ap.id, { decision: 'maybe' }), /approve or reject/);
  cur = await run.resolveActionApproval(m.id, ap.id, { decision: 'approve' }, { wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'awaiting_milestone');
  assert.ok(ran.includes('Build') && ran.includes('Summary'));
  await assert.rejects(() => run.resolveActionApproval(m.id, ap.id, { decision: 'approve' }), /needs running|already approved/);
});

test('rejecting an action skips what depends on it; the rest still finishes', async () => {
  const m = await approvedMission(steps({ requiresApproval: true }));
  const generate = async () => ({ content: 'ok' });
  let cur = await run.startMission(m.id, { wait: true, generate, settings: cfg });
  cur = await run.resolveActionApproval(m.id, cur.pendingApprovals[0].id, { decision: 'reject', feedback: 'not yet' }, { wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'needs_attention');
  assert.deepEqual(cur.steps.map((s) => s.status), ['done', 'done', 'rejected', 'skipped']);
  assert.match(cur.steps[3].error, /step 3/);
});

test('a failing step is retried once; a step that keeps failing fails the mission part honestly', async () => {
  let m = await approvedMission();
  let tries = 0;
  const flaky = async (args) => { if (titleOf(args) === 'Design' && ++tries === 1) throw new Error('model hiccup'); return { content: 'ok' }; };
  let cur = await run.startMission(m.id, { wait: true, generate: flaky, settings: cfg });
  assert.equal(cur.status, 'awaiting_milestone');
  assert.equal(cur.steps[1].attempts, 2);
  assert.ok(cur.events.some((e) => e.type === 'step_retry'));

  m = await approvedMission();
  const broken = async (args) => { if (titleOf(args) === 'Research') throw new Error('no network'); return { content: 'ok' }; };
  cur = await run.startMission(m.id, { wait: true, generate: broken, settings: cfg });
  assert.equal(cur.status, 'needs_attention');
  assert.deepEqual(cur.steps.map((s) => s.status), ['failed', 'done', 'skipped', 'skipped']);
  assert.match(cur.steps[0].error, /no network/);
  assert.equal(cur.steps[0].attempts, 2);
});

test('an empty answer is a failure, never an invented result', async () => {
  const m = await approvedMission([{ title: 'Only', description: 'x', assignee: 'amara-okoye', dependsOn: [] }]);
  const cur = await run.startMission(m.id, { wait: true, generate: async () => ({ content: '   ' }), settings: cfg });
  assert.equal(cur.steps[0].status, 'failed');
  assert.equal(cur.status, 'needs_attention');
});

test('pause lets running steps finish but starts nothing new; resume continues', async () => {
  const m = await approvedMission([
    { title: 'First', description: 'a', assignee: 'amara-okoye', dependsOn: [] },
    { title: 'Second', description: 'b', assignee: 'julian-vance', dependsOn: [0] }
  ]);
  let release; const gate = new Promise((r) => { release = r; });
  const ran = [];
  const generate = async (args) => { ran.push(titleOf(args)); if (titleOf(args) === 'First') await gate; return { content: 'ok' }; };
  await run.startMission(m.id, { generate, settings: cfg });
  await until(() => ran.includes('First'));
  run.pauseMission(m.id);
  release();
  await until(() => db.prepare("SELECT status FROM mission_steps WHERE mission_id = ? AND idx = 0").get(m.id).status === 'done');
  await new Promise((r) => setTimeout(r, 30));
  let cur = svc.getMission(m.id);
  assert.equal(cur.status, 'paused');
  assert.equal(cur.steps[1].status, 'pending');
  assert.deepEqual(ran, ['First']);
  cur = await run.resumeMission(m.id, { wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'awaiting_milestone');
});

test('cancel stops new work and discards late results', async () => {
  const m = await approvedMission([
    { title: 'First', description: 'a', assignee: 'amara-okoye', dependsOn: [] },
    { title: 'Second', description: 'b', assignee: 'julian-vance', dependsOn: [0] }
  ]);
  let release; const gate = new Promise((r) => { release = r; });
  const ran = [];
  const generate = async (args) => { ran.push(titleOf(args)); await gate; return { content: 'ok' }; };
  await run.startMission(m.id, { generate, settings: cfg });
  await until(() => ran.includes('First'));
  svc.cancelMission(m.id);
  release();
  await until(() => db.prepare("SELECT status FROM mission_steps WHERE mission_id = ? AND idx = 0").get(m.id).status === 'cancelled');
  assert.deepEqual(ran, ['First']);
  assert.equal(svc.getMission(m.id).status, 'cancelled');
});

test('a mission must be approved to start; a restart pauses running missions and frees interrupted steps', async () => {
  const gen = async () => ({ content: JSON.stringify({ status: 'plan', steps: steps() }) });
  const planned = await svc.createMission({ teamId: team.id, goal: 'Not approved yet', settings: cfg, generate: gen });
  await assert.rejects(() => run.startMission(planned.id), /needs approved/);

  const m = await approvedMission();
  db.prepare("UPDATE missions SET status = 'running' WHERE id = ?").run(m.id);
  db.prepare("UPDATE mission_steps SET status = 'running' WHERE mission_id = ? AND idx = 0").run(m.id);
  const r = run.recoverMissions();
  assert.ok(r.missions >= 1 && r.steps >= 1);
  const cur = svc.getMission(m.id);
  assert.equal(cur.status, 'paused');
  assert.equal(cur.steps[0].status, 'ready');
  const done = await run.resumeMission(m.id, { wait: true, generate: async () => ({ content: 'ok' }), settings: cfg });
  assert.equal(done.status, 'awaiting_milestone');
});

// ───────────── files, honest "blocked", retry, serving ─────────────
const { default: express } = await import('express');
const { default: missionRoutes } = await import('../../routes/missions.js');

const fileBlock = (p, c) => `<<<FILE ${p}>>>\n${c}\n<<<END FILE>>>`;
const siteSteps = [
  { title: 'Design', description: 'plan the page', assignee: 'julian-vance', dependsOn: [], acceptance: 'plan exists' },
  { title: 'Build', description: 'make the page', assignee: 'julian-vance', dependsOn: [0], acceptance: 'index.html exists' }
];

test('agents that only answer in text still deliver real files into the team workspace', async () => {
  const m = await approvedMission(siteSteps);
  const briefs = {};
  const generate = async (args) => {
    const t = titleOf(args);
    briefs[t] = args.userMessage;
    if (t === 'Design') return { content: `Plan done.\n${fileBlock('docs/PLAN.md', '# Plan\nHero + fleet grid')}\nSTATUS: DONE` };
    return { content: `Built.\n${fileBlock('site/index.html', '<h1>Car rental</h1>')}\n${fileBlock('site/style.css', 'body{margin:0}')}\nSTATUS: DONE` };
  };
  const cur = await run.startMission(m.id, { wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'awaiting_milestone');
  assert.deepEqual(cur.workspace.files.map((x) => x.path), ['docs/PLAN.md', 'site/index.html', 'site/style.css']);
  assert.equal(cur.workspace.entry, 'site/index.html');
  assert.equal(fs.readFileSync(path.join(cur.workspace.dir, 'site/index.html'), 'utf8'), '<h1>Car rental</h1>');
  assert.match(briefs.Build, /Files already in the shared team workspace/);
  assert.match(briefs.Build, /docs\/PLAN\.md/);
  assert.match(briefs.Build, /Hero \+ fleet grid/);
  assert.match(briefs.Design, /<<<FILE site\/index\.html>>>/);
  const build = cur.steps[1];
  assert.match(build.output, /\[file saved: site\/index\.html/);
  assert.ok(!build.output.includes('<h1>Car rental</h1>'));
  assert.equal(JSON.parse(build.files).written.length, 2);
  assert.ok(cur.events.some((e) => e.type === 'files_saved'));
});

test('a step that says BLOCKED is not "done": dependents are skipped and the reason is shown; retry runs it again', async () => {
  const m = await approvedMission(siteSteps);
  let unblocked = false;
  const seen = [];
  const generate = async (args) => {
    const t = titleOf(args);
    seen.push([t, args.userMessage]);
    if (t === 'Design' && !unblocked) return { content: 'I cannot start: docs/PRD.md is missing.\nSTATUS: BLOCKED - docs/PRD.md is missing' };
    return { content: `${t} finished\nSTATUS: DONE` };
  };
  let cur = await run.startMission(m.id, { wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'needs_attention');
  assert.deepEqual(cur.steps.map((s) => s.status), ['blocked', 'skipped']);
  assert.equal(cur.steps[0].error, 'docs/PRD.md is missing');
  assert.ok(cur.events.some((e) => e.type === 'step_blocked'));
  assert.equal(cur.steps[0].attempts, 1); // a blocker is not retried blindly

  unblocked = true;
  cur = await run.retryFailedSteps(m.id, { note: 'The PRD text is in the mission goal', wait: true, generate, settings: cfg });
  assert.equal(cur.status, 'awaiting_milestone');
  assert.deepEqual(cur.steps.map((s) => s.status), ['done', 'done']);
  const retryBrief = seen.filter(([t]) => t === 'Design').pop()[1];
  assert.match(retryBrief, /The PRD text is in the mission goal/);
  assert.match(retryBrief, /docs\/PRD\.md is missing/);
  await assert.rejects(() => run.retryFailedSteps(m.id), /needs needs_attention/);
});

test('retry needs something that actually failed', async () => {
  const m = await approvedMission([{ title: 'Only', description: 'x', assignee: 'amara-okoye', dependsOn: [] }]);
  db.prepare("UPDATE missions SET status = 'needs_attention' WHERE id = ?").run(m.id);
  await assert.rejects(() => run.retryFailedSteps(m.id), /nothing to retry/);
});

test('the website is served from the workspace inside a sandbox, and nothing outside it', async () => {
  const m = await approvedMission([{ title: 'Build', description: 'x', assignee: 'julian-vance', dependsOn: [] }]);
  await run.startMission(m.id, { wait: true, generate: async () => ({ content: `ok\n${fileBlock('site/index.html', '<h1>Hello</h1>')}\nSTATUS: DONE` }), settings: cfg });
  const app = express();
  app.use('/api/teams-flow', missionRoutes);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/teams-flow/missions`;
    const ok = await fetch(`${base}/${m.id}/workspace/site/index.html`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), '<h1>Hello</h1>');
    assert.match(ok.headers.get('content-security-policy'), /^sandbox allow-scripts/);
    assert.doesNotMatch(ok.headers.get('content-security-policy'), /allow-same-origin/);
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await fetch(`${base}/${m.id}/workspace/site/nope.html`)).status, 404);
    assert.equal((await fetch(`${base}/${m.id}/workspace/..%2F..%2Fx.html`)).status, 404);
    assert.equal((await fetch(`${base}/no-such-mission/workspace/site/index.html`)).status, 404);
    // a sandboxed page has an opaque origin, so its own files look cross-site: still served (read-only)
    assert.equal((await fetch(`${base}/${m.id}/workspace/site/index.html`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
    // but only for a loopback Host (no DNS rebinding)
    const rebound = await new Promise((resolve) => {
      import('node:http').then(({ default: http }) => {
        const r = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/teams-flow/missions/${m.id}/workspace/site/index.html`, headers: { Host: 'evil.example.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
        r.end();
      });
    });
    assert.equal(rebound, 403);
    // the mission API reports where to open it
    const j = await (await fetch(`${base}/${m.id}`)).json();
    assert.equal(j.mission.workspace.entry, 'site/index.html');
  } finally { server.close(); }
});
