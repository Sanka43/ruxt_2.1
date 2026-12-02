import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-db-'));
process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-missions-'));
const { default: db } = await import('../../db.js');
const svc = await import('../../services/missionService.js');
const files = await import('../../services/missionFiles.js');
const agents = await import('../../services/missionAgents.js');

for (const [slug, name, role] of [['julian-vance', 'Julian', 'Frontend Engineer'], ['amara-okoye', 'Amara', 'Researcher']]) {
  db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run(slug, name, slug, role, `${role} agent`, '{"tags":["x"]}');
}

const plan = (title) => ({ status: 'plan', summary: `Do: ${title}`, steps: [{ title, description: 'd', assignee: 'julian-vance', dependsOn: [], acceptance: 'ok' }] });
let seen = [];
svc.setPlannerGenerator(async (args) => { seen.push(args); return { content: JSON.stringify(plan('Change the button')) }; });

async function finishedMission() {
  const team = svc.createTeam({ name: `T${Math.random()}`, members: ['julian-vance', 'amara-okoye'] });
  const m = await svc.createMission({ teamId: team.id, goal: 'Build a timer page' });
  files.writeFiles(m.id, [{ path: 'site/index.html', content: '<h1>v1</h1>' }]);
  db.prepare("UPDATE missions SET status = 'done' WHERE id = ?").run(m.id);
  return { team, mission: svc.getMission(m.id) };
}

test('an update shares the files of the mission it updates', async () => {
  const { mission } = await finishedMission();
  seen = [];
  const up = await svc.createFollowUp(mission.id, { change: 'Make the button bigger' });
  assert.equal(up.status, 'awaiting_plan_approval');
  assert.equal(up.parent_mission_id, mission.id);
  assert.equal(up.workspace_id, mission.id);
  // the leader is told it is an update and sees the existing files
  assert.match(seen[0].userMessage, /UPDATE to a project the team already finished/);
  assert.match(seen[0].userMessage, /site\/index\.html/);
  assert.match(seen[0].userMessage, /Make the button bigger/);
  // same files, both ways
  assert.deepEqual(up.workspace.files.map((f) => f.path), ['site/index.html']);
  files.writeFiles(up.id, [{ path: 'site/extra.css', content: 'b{}' }]);
  assert.deepEqual(svc.getMission(mission.id).workspace.files.map((f) => f.path), ['site/extra.css', 'site/index.html']);
  assert.equal(svc.getMission(mission.id).workspace.dir, svc.getMission(up.id).workspace.dir);
  // v1, v2 on both missions
  assert.deepEqual(svc.getMission(up.id).versions.map((v) => v.version), [1, 2]);
  assert.deepEqual(svc.getMission(mission.id).versions.map((v) => v.id), [mission.id, up.id]);
});

test('updates need a finished mission, a change, and one at a time', async () => {
  const { team, mission } = await finishedMission();
  await assert.rejects(svc.createFollowUp(mission.id, { change: ' ' }), /what should change/i);
  const fresh = await svc.createMission({ teamId: team.id, goal: 'Not finished' });
  await assert.rejects(svc.createFollowUp(fresh.id, { change: 'Change it' }), (e) => e.status === 409);
  await assert.rejects(svc.createFollowUp('nope', { change: 'x y z' }), (e) => e.status === 404);
  const first = await svc.createFollowUp(mission.id, { change: 'First update' });
  await assert.rejects(svc.createFollowUp(mission.id, { change: 'Second update' }), (e) => e.status === 409 && /already in progress/.test(e.message));
  svc.cancelMission(first.id);
  const second = await svc.createFollowUp(mission.id, { change: 'Second update' });
  assert.equal(second.parent_mission_id, mission.id);
});

test('deleting an update keeps the files of the project', async () => {
  const { mission } = await finishedMission();
  const up = await svc.createFollowUp(mission.id, { change: 'Tweak it' });
  svc.cancelMission(up.id);
  svc.deleteMission(up.id);
  assert.deepEqual(svc.getMission(mission.id).workspace.files.map((f) => f.path), ['site/index.html']);
});

// ── teammates ──

function seedSteps(missionId) {
  db.prepare('DELETE FROM mission_steps WHERE mission_id = ?').run(missionId);
  const ins = db.prepare('INSERT INTO mission_steps (id, mission_id, idx, title, assignee_slug, status, output, review_score, review_critique) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run(`${missionId}-0`, missionId, 0, 'Research timers', 'amara-okoye', 'done', 'Found 3 timer apps', 90, 'solid');
  ins.run(`${missionId}-1`, missionId, 1, 'Build the page', 'julian-vance', 'running', null, null, null);
  ins.run(`${missionId}-2`, missionId, 2, 'Polish the page', 'julian-vance', 'pending', null, null, null);
  svc.logEvent(missionId, 'files_saved', 'amara-okoye', 'Amara saved 1 file(s)', { files: [{ path: 'docs/research.md', bytes: 10 }] });
}

test('each teammate shows what they are doing', async () => {
  const { mission } = await finishedMission();
  seedSteps(mission.id);
  const { agents: list } = agents.missionAgents(mission.id);
  assert.deepEqual(list.map((a) => a.slug), ['amara-okoye', 'julian-vance']);
  const [amara, julian] = list;
  assert.equal(amara.state, 'done');
  assert.deepEqual(amara.files, ['docs/research.md']);
  assert.equal(amara.steps[0].reviewScore, 90);
  assert.equal(julian.state, 'working');
  assert.equal(julian.current, 'Build the page');
  assert.equal(agents.agentState([{ status: 'blocked' }, { status: 'done' }]), 'stuck');
  assert.equal(agents.agentState([{ status: 'awaiting_approval' }]), 'needs_you');
  assert.equal(agents.agentState([{ status: 'pending' }]), 'waiting');
  assert.throws(() => agents.missionAgents('nope'), /not found/i);
});

test('chat with a teammate is grounded in the real mission facts and remembered', async () => {
  const { mission } = await finishedMission();
  seedSteps(mission.id);
  const calls = [];
  agents.setAgentChatGenerator(async (args) => { calls.push(args); return { content: `Reply ${calls.length}` }; });

  const r1 = await agents.chatWithAgent(mission.id, 'julian-vance', 'kohomada inne?');
  assert.equal(r1.reply, 'Reply 1');
  assert.match(calls[0].systemPrompt, /Build the page/);
  assert.match(calls[0].systemPrompt, /Polish the page/);
  assert.match(calls[0].systemPrompt, /cannot run commands/);
  assert.match(calls[0].systemPrompt, /never write links or full disk paths/);
  assert.doesNotMatch(calls[0].systemPrompt, /Found 3 timer apps/); // another teammate's output is not theirs to quote
  assert.equal(calls[0].userMessage, 'User: kohomada inne?');
  assert.deepEqual(r1.messages.map((m) => m.role), ['user', 'agent']);

  const r2 = await agents.chatWithAgent(mission.id, 'julian-vance', 'ok thanks');
  assert.match(calls[1].userMessage, /User: kohomada inne\?\nYou: Reply 1/);
  assert.equal(r2.messages.length, 4);
  assert.equal(agents.agentChatHistory(mission.id, 'amara-okoye').messages.length, 0);
  assert.equal(agents.missionAgents(mission.id).agents.find((a) => a.slug === 'julian-vance').chatCount, 4);

  await assert.rejects(agents.chatWithAgent(mission.id, 'someone-else', 'hi'), (e) => e.status === 404);
  await assert.rejects(agents.chatWithAgent(mission.id, 'julian-vance', '   '), /write a message/i);
  agents.setAgentChatGenerator(async () => ({ content: '  ' }));
  await assert.rejects(agents.chatWithAgent(mission.id, 'julian-vance', 'hello?'), (e) => e.status === 502);
  assert.equal(agents.agentChatHistory(mission.id, 'julian-vance').messages.length, 4); // a failed answer leaves no half-saved turn
});
