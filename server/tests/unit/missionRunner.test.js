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
