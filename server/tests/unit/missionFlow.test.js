import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-db-'));
process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-missions-'));
const { default: db } = await import('../../db.js');
const svc = await import('../../services/missionService.js');

for (const [slug, name, role] of [['julian-vance', 'Julian', 'Frontend Engineer'], ['amara-okoye', 'Amara', 'Researcher'], ['donald-trump-supervisor', 'Supervisor', 'QA']]) {
  db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run(slug, name, slug, role, `${role} agent`, '{"tags":["x"]}');
}

const goodPlan = {
  status: 'plan', summary: 'Build a landing page',
  steps: [
    { title: 'Research competitors', description: 'find 3', assignee: 'amara-okoye', dependsOn: [], acceptance: '3 competitors listed' },
    { title: 'Build page', description: 'html', assignee: 'julian-vance', dependsOn: [0], acceptance: 'page opens' },
    { title: 'Final summary', description: 'wrap up', assignee: 'ruxt', dependsOn: [0, 1], acceptance: 'summary written' }
  ],
  risks: ['scope creep'], approvalsNeeded: ['publish site'], estimate: { minutes: 30 },
  sample: { title: 'Hero outline', format: 'html', content: '<h1>Sample</h1>' }
};
const reply = (obj) => async () => ({ content: '```json\n' + JSON.stringify(obj) + '\n```' });
const cfg = { active_provider: 'gemini', gemini_model: 'g' };

function makeTeam() {
  return svc.createTeam({ name: 'Web team', members: ['julian-vance', 'amara-okoye'], supervisor: 'donald-trump-supervisor' });
}

test('extractJson survives fences and chatter', () => {
  assert.deepEqual(svc.extractJson('Sure!\n```json\n{"a":{"b":"}"}}\n``` done'), { a: { b: '}' } });
  assert.equal(svc.extractJson('no json here'), null);
});

test('validatePlan: forward-only dependencies, team-only assignees, step cap', () => {
  const allowed = ['a', 'b'];
  const ok = svc.validatePlan({ steps: [{ title: 't', assignee: 'a' }, { title: 'u', assignee: 'b', dependsOn: [0] }] }, allowed);
  assert.equal(ok.ok, true);
  assert.equal(svc.validatePlan({ steps: [{ title: 't', assignee: 'zzz' }] }, allowed).ok, false);
  assert.equal(svc.validatePlan({ steps: [{ title: 't', assignee: 'a', dependsOn: [0] }] }, allowed).ok, false);
  assert.equal(svc.validatePlan({ steps: [{ title: 't', assignee: 'a', dependsOn: [1] }, { title: 'u', assignee: 'a' }] }, allowed).ok, false);
  assert.equal(svc.validatePlan({ steps: [] }, allowed).ok, false);
  assert.equal(svc.validatePlan({ steps: Array.from({ length: 13 }, () => ({ title: 't', assignee: 'a' })) }, allowed).ok, false);
});

test('teams: create, validate members, update, delete', () => {
  const team = makeTeam();
  assert.equal(team.leader_slug, 'ruxt');
  assert.equal(team.members.length, 2);
  assert.throws(() => svc.createTeam({ name: 'x', members: ['nobody-installed'] }), /not installed/);
  assert.throws(() => svc.createTeam({ name: '', members: ['julian-vance'] }), /name is required/);
  assert.throws(() => svc.createTeam({ name: 'x', members: [] }), /at least one member/);
  const upd = svc.updateTeam(team.id, { name: 'Renamed', members: ['amara-okoye'] });
  assert.equal(upd.name, 'Renamed');
  assert.deepEqual(upd.members.map((m) => m.slug), ['amara-okoye']);
  svc.deleteTeam(team.id);
  assert.equal(svc.getTeam(team.id), null);
});

test('goal to leader -> plan with steps, sample file and a pending Gate 1 approval', async () => {
  const team = makeTeam();
  const m = await svc.createMission({ teamId: team.id, goal: 'Build me a landing page', settings: cfg, generate: reply(goodPlan) });
  assert.equal(m.status, 'awaiting_plan_approval');
  assert.equal(m.steps.length, 3);
  assert.deepEqual(m.steps[2].depends_on, [0, 1]);
  assert.equal(m.pendingApproval.gate, 'plan');
  assert.equal(m.pendingApproval.payload.sample.format, 'html');
  assert.ok(fs.existsSync(m.pendingApproval.payload.samplePath));
  assert.deepEqual(m.pendingApproval.payload.approvalsNeeded, ['publish site']);
  assert.ok(m.events.some((e) => e.type === 'plan_ready'));
});

test('an invalid plan is sent back to the leader with the errors, then accepted', async () => {
  const team = makeTeam();
  const prompts = [];
  let n = 0;
  const gen = async (args) => {
    prompts.push(args.userMessage);
    return { content: JSON.stringify(++n === 1 ? { status: 'plan', steps: [{ title: 'x', assignee: 'stranger' }] } : goodPlan) };
  };
  const m = await svc.createMission({ teamId: team.id, goal: 'Build me a landing page', settings: cfg, generate: gen });
  assert.equal(m.status, 'awaiting_plan_approval');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /REJECTED/);
  assert.match(prompts[1], /stranger/);
});

test('a leader that never gives a valid plan fails the mission honestly', async () => {
  const team = makeTeam();
  const m = await svc.createMission({ teamId: team.id, goal: 'Do something', settings: cfg, generate: async () => 'I think you should relax.' });
  assert.equal(m.status, 'plan_failed');
  assert.match(m.error, /could not produce a valid plan/);
  assert.equal(m.steps.length, 0);
});

test('the leader can ask questions first; answers feed the plan', async () => {
  const team = makeTeam();
  let seen = '';
  let first = true;
  const gen = async (args) => {
    seen = args.userMessage;
    if (first) { first = false; return { content: JSON.stringify({ status: 'needs_clarification', questions: ['Which brand?', 'Which language?'] }) }; }
    return { content: JSON.stringify(goodPlan) };
  };
  let m = await svc.createMission({ teamId: team.id, goal: 'Make a website', settings: cfg, generate: gen });
  assert.equal(m.status, 'clarifying');
  assert.deepEqual(m.questions, ['Which brand?', 'Which language?']);
  await assert.rejects(() => svc.answerQuestions(m.id, [''], { generate: gen }), /at least one/);
  m = await svc.answerQuestions(m.id, ['Acme', 'English'], { settings: cfg, generate: gen });
  assert.equal(m.status, 'awaiting_plan_approval');
  assert.match(seen, /Q: Which brand\?\nA: Acme/);
});

test('Gate 1: revise with feedback re-plans, approve unlocks the mission', async () => {
  const team = makeTeam();
  let m = await svc.createMission({ teamId: team.id, goal: 'Build a page', settings: cfg, generate: reply(goodPlan) });
  const firstApproval = m.pendingApproval.id;
  let seen = '';
  const revised = { ...goodPlan, steps: goodPlan.steps.slice(0, 2), summary: 'Smaller plan' };
  m = await svc.resolvePlanApproval(m.id, { decision: 'revise', feedback: 'drop the summary step' }, { settings: cfg, generate: async (a) => { seen = a.userMessage; return { content: JSON.stringify(revised) }; } });
  assert.match(seen, /drop the summary step/);
  assert.match(seen, /YOUR PREVIOUS PLAN/);
  assert.equal(m.revision, 2);
  assert.equal(m.steps.length, 2);
  assert.notEqual(m.pendingApproval.id, firstApproval);
  assert.equal(db.prepare('SELECT status FROM mission_approvals WHERE id = ?').get(firstApproval).status, 'superseded');
  await assert.rejects(() => svc.resolvePlanApproval(m.id, { decision: 'revise' }), /feedback is empty/);
  m = await svc.resolvePlanApproval(m.id, { decision: 'approve' });
  assert.equal(m.status, 'approved');
  assert.equal(m.pendingApproval, null);
  await assert.rejects(() => svc.resolvePlanApproval(m.id, { decision: 'approve' }), /needs awaiting_plan_approval/);
});

test('a failed revision keeps the earlier plan waiting for approval', async () => {
  const team = makeTeam();
  let m = await svc.createMission({ teamId: team.id, goal: 'Build a page', settings: cfg, generate: reply(goodPlan) });
  m = await svc.resolvePlanApproval(m.id, { decision: 'revise', feedback: 'change it' }, { settings: cfg, generate: async () => 'garbage' });
  assert.equal(m.status, 'awaiting_plan_approval');
  assert.ok(m.error);
  assert.ok(m.pendingApproval);
  assert.equal(m.steps.length, 3);
  m = await svc.resolvePlanApproval(m.id, { decision: 'approve' });
  assert.equal(m.status, 'approved');
});

test('the user can edit steps directly; bad edits are refused', async () => {
  const team = makeTeam();
  let m = await svc.createMission({ teamId: team.id, goal: 'Build a page', settings: cfg, generate: reply(goodPlan) });
  await assert.rejects(() => svc.resolvePlanApproval(m.id, { decision: 'revise', steps: [{ title: 'x', assignee: 'stranger' }] }), /not valid/);
  m = await svc.resolvePlanApproval(m.id, { decision: 'revise', steps: [{ title: 'Only step', assignee: 'julian-vance', acceptance: 'done' }] });
  assert.equal(m.steps.length, 1);
  assert.equal(m.revision, 2);
  assert.equal(m.pendingApproval.payload.sample.title, 'Hero outline');
});

test('reject and cancel end the mission; busy teams cannot be deleted', async () => {
  const team = makeTeam();
  const m = await svc.createMission({ teamId: team.id, goal: 'Build a page', settings: cfg, generate: reply(goodPlan) });
  assert.throws(() => svc.deleteTeam(team.id), /in progress/);
  const r = await svc.resolvePlanApproval(m.id, { decision: 'reject', feedback: 'not now' });
  assert.equal(r.status, 'rejected');
  assert.throws(() => svc.cancelMission(m.id), /already rejected/);
  assert.equal(svc.deleteMission(m.id), true);
  assert.equal(svc.getMission(m.id), null);
  svc.deleteTeam(team.id);
});

test('empty goal and unknown team are refused', async () => {
  const team = makeTeam();
  await assert.rejects(() => svc.createMission({ teamId: team.id, goal: ' ' }), /goal is empty/);
  await assert.rejects(() => svc.createMission({ teamId: 'nope', goal: 'hello there' }), /Team not found/);
});

test('teams saved in the browser move to the server once; missing agents are dropped, empty teams skipped', () => {
  const legacy = [
    { id: 'team-a', title: 'Old squad', description: 'from localStorage', agentSlugs: ['julian-vance', 'ghost-agent', 'ruxt'] },
    { id: 'team-b', title: 'Ghosts', agentSlugs: ['ghost-agent'] },
    { id: '', title: 'No id', agentSlugs: ['julian-vance'] }
  ];
  const first = svc.importLegacyTeams(legacy);
  assert.equal(first.imported.length, 1);
  const team = svc.getTeam(first.imported[0].teamId);
  assert.equal(team.name, 'Old squad');
  assert.equal(team.leader_slug, 'ruxt');
  assert.deepEqual(team.members.map((m) => m.slug), ['julian-vance']);
  assert.deepEqual(first.skipped.map((s) => s.title), ['Ghosts', 'No id']);
  const again = svc.importLegacyTeams(legacy);
  assert.equal(again.imported.length, 0);
  assert.equal(again.skipped.find((s) => s.id === 'team-a').reason, 'already imported');
  assert.deepEqual(svc.importLegacyTeams('nonsense'), { imported: [], skipped: [] });
});

test('installing the same catalog team again replaces it instead of duplicating', () => {
  const a = svc.createTeam({ name: 'Marketing', members: ['julian-vance'], sourceTeamId: 'marketing-team' });
  const b = svc.createTeam({ name: 'Marketing v2', members: ['amara-okoye', 'julian-vance'], sourceTeamId: 'marketing-team' });
  assert.equal(b.id, a.id);
  assert.equal(b.name, 'Marketing v2');
  assert.equal(b.members.length, 2);
  assert.equal(svc.listTeams().filter((t) => t.source_team_id === 'marketing-team').length, 1);
});
