import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-db-'));
process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-missions-'));
const { default: db } = await import('../../db.js');
const svc = await import('../../services/missionService.js');
const hub = await import('../../services/teamHub.js');
const files = await import('../../services/missionFiles.js');

for (const [slug, name] of [['julian-vance', 'Julian'], ['amara-okoye', 'Amara']]) {
  db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run(slug, name, slug, 'Specialist', 'x', '{"tags":["x"]}');
}

function addMission(teamId, goal, status, steps = []) {
  const id = `m-${Math.random().toString(36).slice(2)}`;
  db.prepare('INSERT INTO missions (id, team_id, goal, status) VALUES (?, ?, ?, ?)').run(id, teamId, goal, status);
  steps.forEach((st, i) => db.prepare('INSERT INTO mission_steps (id, mission_id, idx, title, assignee_slug, status) VALUES (?, ?, ?, ?, ?, ?)').run(`${id}-${i}`, id, i, `Step ${i + 1}`, 'julian-vance', st));
  return id;
}

test('the board lists steps of live missions only', () => {
  const team = svc.createTeam({ name: 'Board team', members: ['julian-vance', 'amara-okoye'] });
  const live = addMission(team.id, 'Build a site', 'running', ['done', 'running', 'pending']);
  addMission(team.id, 'Old idea', 'cancelled', ['pending']);
  const { cards } = hub.teamBoard(team.id);
  assert.equal(cards.length, 3);
  assert.ok(cards.every((c) => c.mission_id === live && c.mission_goal === 'Build a site'));
  assert.deepEqual(cards.map((c) => c.idx), [0, 1, 2]);
  assert.throws(() => hub.teamBoard('nope'), /not found/i);
});

test('files are grouped per mission and only missions with files appear', () => {
  const team = svc.createTeam({ name: 'Files team', members: ['julian-vance'] });
  const withSite = addMission(team.id, 'Make a site', 'done');
  addMission(team.id, 'Nothing made', 'done');
  files.writeFiles(withSite, [{ path: 'site/index.html', content: '<h1>hi</h1>' }, { path: 'notes.md', content: '# n' }]);
  const { missions } = hub.teamFiles(team.id);
  assert.equal(missions.length, 1);
  assert.equal(missions[0].missionId, withSite);
  assert.equal(missions[0].entry, 'site/index.html');
  assert.deepEqual(missions[0].files.map((f) => f.path), ['notes.md', 'site/index.html']);
  assert.throws(() => hub.teamFiles('nope'), /not found/i);
});

test('attention counts what waits for the user, per team', () => {
  const a = svc.createTeam({ name: 'Needs team', members: ['julian-vance'] });
  const b = svc.createTeam({ name: 'Busy team', members: ['julian-vance'] });
  addMission(a.id, 'Plan me', 'awaiting_plan_approval');
  addMission(a.id, 'Review me', 'awaiting_milestone');
  addMission(a.id, 'Finished', 'done');
  addMission(b.id, 'Working', 'running');
  const att = hub.attention();
  assert.equal(att.perTeam[a.id], 2);
  assert.equal(att.perTeam[b.id], undefined);
  assert.equal(att.working[b.id], 1);
  assert.equal(att.total, att.items.length);
  assert.ok(att.items.every((i) => i.teamName && i.missionId));
});
