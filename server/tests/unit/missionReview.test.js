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

const SUP = 'qa-supervisor';
for (const [slug, name, role] of [['julian-vance', 'Julian', 'Frontend Engineer'], ['amara-okoye', 'Amara', 'Researcher'], [SUP, 'Quality', 'Supervisor']]) {
  db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run(slug, name, slug, role, `${role} agent`, '{}');
}
const memory = [];
run.setMemoryRecorder((slug, step, review) => memory.push({ slug, title: step.title, verdict: review.verdict, lessons: review.lessons }));

const cfg = { active_provider: 'gemini', gemini_model: 'g' };
const team = svc.createTeam({ name: 'QA team', members: ['julian-vance', 'amara-okoye'], supervisor: SUP });
const plan = [
  { title: 'Research', description: 'find facts', assignee: 'amara-okoye', dependsOn: [], acceptance: 'three facts with sources' },
  { title: 'Build', description: 'make the page', assignee: 'julian-vance', dependsOn: [0], acceptance: 'page has a hero and testimonials' },
  { title: 'Summary', description: 'wrap up', assignee: 'ruxt', dependsOn: [1], acceptance: 'short summary' }
];

async function approvedMission(steps = plan) {
  const gen = async () => ({ content: JSON.stringify({ status: 'plan', summary: 'S', steps }) });
  let m = await svc.createMission({ teamId: team.id, goal: 'Ship a page', settings: cfg, generate: gen });
  m = await svc.resolvePlanApproval(m.id, { decision: 'approve' });
  return m;
}
const worker = (args) => /# Your step: (.+)/.exec(args.userMessage)?.[1];
const reviewed = (args) => /STEP: (.+)/.exec(args.userMessage)?.[1];
const pass = (score = 85, extra = {}) => ({ content: JSON.stringify({ score, verdict: 'PASS', critique: 'Looks good and complete.', fixDirective: '', lessons: ['Always cite a source for every fact.'], ...extra }) });
const revise = (fix = 'Add the missing parts.', score = 30) => ({ content: JSON.stringify({ score, verdict: 'REVISE', critique: 'Missing parts.', fixDirective: fix }) });

/** One fake model for workers, the supervisor and the leader's feedback routing. */
function model({ review = () => pass(), route = null, work = (t) => `RESULT-OF-${t.toUpperCase()}` } = {}) {
  const log = { worker: [], review: [], route: [] };
  const fn = async (args) => {
    if (args.agentSlug === SUP) { log.review.push(args); return review(reviewed(args), log.review.filter((a) => reviewed(a) === reviewed(args)).length, args); }
    if (/The user reviewed the finished work/.test(args.systemPrompt || '')) { log.route.push(args); return route(args); }
    log.worker.push(args);
    const t = worker(args);
    return { content: typeof work === 'function' ? work(t, log.worker.filter((a) => worker(a) === t).length, args) : work };
  };
  return { fn, log };
}
const go = (m, fn) => run.startMission(m.id, { wait: true, generate: fn, settings: cfg });
const stepOf = (mission, title) => mission.steps.find((s) => s.title === title);

test('the supervisor reviews every step against its acceptance criteria and the worker learns from it', async () => {
  memory.length = 0;
  const m = await approvedMission();
  const { fn, log } = model();
  const cur = await go(m, fn);
  assert.equal(cur.status, 'awaiting_milestone');
  assert.equal(log.review.length, 3);
  const buildReview = log.review.find((a) => reviewed(a) === 'Build').userMessage;
  assert.match(buildReview, /page has a hero and testimonials/);
  assert.match(buildReview, /RESULT-OF-BUILD/);
  assert.deepEqual(cur.steps.map((s) => s.review_score), [85, 85, 85]);
  assert.equal(cur.steps[0].review_verdict, 'PASS');
  assert.equal(memory.length, 3);
  assert.deepEqual(memory[0].lessons, ['Always cite a source for every fact.']);
  const payload = cur.pendingApproval.payload;
  assert.equal(payload.steps[1].score, 85);
  assert.match(fs.readFileSync(cur.report_path, 'utf8'), /review 85\/100/);
});

test('a failed review sends the step back with exact fix instructions and the previous result', async () => {
  const m = await approvedMission();
  const { fn, log } = model({ review: (t, n) => (t === 'Build' && n === 1 ? revise('ADD-TESTIMONIALS-SECTION') : pass()) });
  const cur = await go(m, fn);
  assert.equal(cur.status, 'awaiting_milestone');
  const builds = log.worker.filter((a) => worker(a) === 'Build');
  assert.equal(builds.length, 2);
  assert.doesNotMatch(builds[0].userMessage, /ADD-TESTIMONIALS-SECTION/);
  assert.match(builds[1].userMessage, /ADD-TESTIMONIALS-SECTION/);
  assert.match(builds[1].userMessage, /Your previous result/);
  const build = stepOf(cur, 'Build');
  assert.equal(build.review_count, 1);
  assert.equal(build.status, 'done');
  assert.match(build.artifact_path, /02-r1-julian-vance\.md$/);
  assert.ok(cur.events.some((e) => e.type === 'review_revise'));
  assert.equal(log.worker.filter((a) => worker(a) === 'Summary').length, 1);
});

test('a score under the pass mark counts as a fail even if the reviewer says PASS', async () => {
  const m = await approvedMission([{ title: 'Only', description: 'x', assignee: 'amara-okoye', dependsOn: [], acceptance: 'y' }]);
  const { fn, log } = model({ review: (t, n) => (n === 1 ? pass(40) : pass(90)) });
  const cur = await go(m, fn);
  assert.equal(log.worker.length, 2);
  assert.equal(cur.steps[0].review_score, 90);
});

test('an unusable verdict is reported as UNREVIEWED, never as a pass', async () => {
  const m = await approvedMission([{ title: 'Only', description: 'x', assignee: 'amara-okoye', dependsOn: [], acceptance: 'y' }]);
  memory.length = 0;
  const { fn, log } = model({ review: () => ({ content: 'Looks fine to me!' }) });
  const cur = await go(m, fn);
  assert.equal(log.review.length, 2); // asked twice
  assert.equal(cur.steps[0].status, 'done');
  assert.equal(cur.steps[0].review_verdict, 'UNREVIEWED');
  assert.equal(cur.steps[0].review_score, null);
  assert.match(cur.events.find((e) => e.type === 'step_done').message, /could not be reviewed/);
});

test('a team without a supervisor skips review honestly', async () => {
  const bare = svc.createTeam({ name: 'No QA', members: ['amara-okoye'] });
  const gen = async () => ({ content: JSON.stringify({ status: 'plan', steps: [{ title: 'Only', description: 'x', assignee: 'amara-okoye', dependsOn: [] }] }) });
  let m = await svc.createMission({ teamId: bare.id, goal: 'Quick job', settings: cfg, generate: gen });
  m = await svc.resolvePlanApproval(m.id, { decision: 'approve' });
  const { fn, log } = model();
  const cur = await go(m, fn);
  assert.equal(log.review.length, 0);
  assert.equal(cur.steps[0].review_verdict, null);
  assert.equal(cur.status, 'awaiting_milestone');
});

test('still failing after the allowed revisions: the user decides (accept)', async () => {
  const m = await approvedMission();
  const { fn, log } = model({ review: (t) => (t === 'Build' ? revise('Fix it', 35) : pass()) });
  let cur = await go(m, fn);
  assert.equal(log.worker.filter((a) => worker(a) === 'Build').length, 3); // first try + 2 revisions
  assert.equal(cur.status, 'awaiting_action_approval');
  const ap = cur.pendingApprovals[0];
  assert.equal(ap.gate, 'review');
  assert.equal(ap.payload.score, 35);
  assert.deepEqual(ap.payload.options, ['accept', 'retry', 'skip']);
  await assert.rejects(() => run.resolveApproval(m.id, ap.id, { decision: 'whatever' }), /accept, retry or skip/);
  cur = await run.resolveApproval(m.id, ap.id, { decision: 'accept' }, { wait: true, generate: fn, settings: cfg });
  assert.equal(stepOf(cur, 'Build').review_verdict, 'ACCEPTED_BY_USER');
  assert.equal(stepOf(cur, 'Build').status, 'done');
  assert.equal(cur.status, 'awaiting_milestone');
});

test('still failing: retry with the user\'s own note, or skip', async () => {
  let m = await approvedMission();
  let mode = 'fail';
  const { fn, log } = model({ review: (t) => (t === 'Build' && mode === 'fail' ? revise('Fix it', 35) : pass()) });
  let cur = await go(m, fn);
  mode = 'ok';
  cur = await run.resolveApproval(m.id, cur.pendingApprovals[0].id, { decision: 'retry', feedback: 'USE-DARK-THEME' }, { wait: true, generate: fn, settings: cfg });
  const last = log.worker.filter((a) => worker(a) === 'Build').pop();
  assert.match(last.userMessage, /USE-DARK-THEME/);
  assert.equal(cur.status, 'awaiting_milestone');
  assert.equal(stepOf(cur, 'Build').review_score, 85);

  m = await approvedMission();
  mode = 'fail';
  cur = await go(m, fn);
  cur = await run.resolveApproval(m.id, cur.pendingApprovals[0].id, { decision: 'skip' }, { wait: true, generate: fn, settings: cfg });
  assert.deepEqual(cur.steps.map((s) => s.status), ['done', 'rejected', 'skipped']);
  assert.equal(cur.status, 'needs_attention');
});

test('Gate 3: the user can send chosen steps back; dependents are redone too; then approve', async () => {
  const m = await approvedMission();
  const { fn, log } = model();
  let cur = await go(m, fn);
  const ap = cur.pendingApproval;
  assert.equal(ap.gate, 'milestone');
  await assert.rejects(() => run.resolveApproval(m.id, ap.id, { decision: 'revise' }), /feedback is empty/);
  await assert.rejects(() => run.resolveApproval(m.id, ap.id, { decision: 'revise', feedback: 'x', stepIdxs: [9] }), /stepIdxs/);
  const before = log.worker.length;
  cur = await run.resolveApproval(m.id, ap.id, { decision: 'revise', feedback: 'MAKE-THE-HERO-BIGGER', stepIdxs: [1] }, { wait: true, generate: fn, settings: cfg });
  const redone = log.worker.slice(before).map(worker);
  assert.deepEqual(redone, ['Build', 'Summary']); // Research untouched, Summary depends on Build
  assert.match(log.worker.slice(before)[0].userMessage, /MAKE-THE-HERO-BIGGER/);
  assert.match(log.worker.slice(before)[1].userMessage, /A step you build on was redone/);
  assert.equal(cur.status, 'awaiting_milestone');
  assert.equal(cur.milestone_round, 1);
  assert.notEqual(cur.pendingApproval.id, ap.id);
  cur = await run.resolveApproval(m.id, cur.pendingApproval.id, { decision: 'approve' });
  assert.equal(cur.status, 'done');
});

test('Gate 3: the leader decides which steps to redo when the user does not say', async () => {
  const m = await approvedMission();
  const { fn, log } = model({ route: () => ({ content: JSON.stringify({ steps: [{ idx: 0, directive: 'FIND-TWO-MORE-FACTS' }, { idx: 99, directive: 'bogus' }] }) }) });
  let cur = await go(m, fn);
  const before = log.worker.length;
  cur = await run.resolveApproval(m.id, cur.pendingApproval.id, { decision: 'revise', feedback: 'needs more facts' }, { wait: true, generate: fn, settings: cfg });
  assert.equal(log.route.length, 1);
  assert.equal(log.route[0].agentSlug, 'ruxt');
  assert.deepEqual(log.worker.slice(before).map(worker), ['Research', 'Build', 'Summary']);
  assert.match(log.worker[before].userMessage, /FIND-TWO-MORE-FACTS/);
  assert.equal(cur.status, 'awaiting_milestone');
});

test('Gate 3: if the leader cannot route the feedback the user is told, nothing is lost', async () => {
  const m = await approvedMission();
  const { fn } = model({ route: () => ({ content: 'no idea' }) });
  const cur = await go(m, fn);
  await assert.rejects(() => run.resolveApproval(m.id, cur.pendingApproval.id, { decision: 'revise', feedback: 'better' }, { generate: fn, settings: cfg }), /Name the step numbers/);
  assert.equal(svc.getMission(m.id).status, 'awaiting_milestone');
  assert.ok(svc.getMission(m.id).pendingApproval);
});

test('Gate 3: sending work back is limited; reject ends the mission', async () => {
  const m = await approvedMission([{ title: 'Only', description: 'x', assignee: 'amara-okoye', dependsOn: [], acceptance: 'y' }]);
  const { fn } = model();
  let cur = await go(m, fn);
  for (let i = 0; i < 3; i++) cur = await run.resolveApproval(m.id, cur.pendingApproval.id, { decision: 'revise', feedback: `round ${i}`, stepIdxs: [0] }, { wait: true, generate: fn, settings: cfg });
  assert.equal(cur.milestone_round, 3);
  await assert.rejects(() => run.resolveApproval(m.id, cur.pendingApproval.id, { decision: 'revise', feedback: 'again', stepIdxs: [0] }), /3 times/);
  cur = await run.resolveApproval(m.id, cur.pendingApproval.id, { decision: 'reject', feedback: 'start over' });
  assert.equal(cur.status, 'rejected');
});
