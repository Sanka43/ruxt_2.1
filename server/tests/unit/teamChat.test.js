import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-db-'));
process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-missions-'));
const { default: db } = await import('../../db.js');
const svc = await import('../../services/missionService.js');
const chat = await import('../../services/teamChat.js');

for (const [slug, name, role] of [['julian-vance', 'Julian', 'Frontend Engineer'], ['amara-okoye', 'Amara', 'Researcher']]) {
  db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run(slug, name, slug, role, `${role} agent`, '{"tags":["x"]}');
}
db.prepare('INSERT OR IGNORE INTO agents (id, name, slug, role, description, manifest) VALUES (?, ?, ?, ?, ?, ?)').run('ruxt', 'RuXt', 'ruxt', 'Team Leader', 'leader', '{}');

const leaderSays = (obj) => async () => ({ content: '```json\n' + JSON.stringify(obj) + '\n```' });
const newTeam = () => svc.createTeam({ name: `Chat team ${Math.random()}`, members: ['julian-vance', 'amara-okoye'] });
const known = (value) => ({ state: 'known', value });
const everything = {
  goal: known('Timer website'), deliverables: known('One page'), features: known('Focus and break'),
  audience: known('Students'), tech: known('Plain HTML'), success: known('Opens on a phone'), style: { state: 'na' }
};

test('the leader asks, the answer chips come back, and the idea fills in', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(leaderSays({ reply: 'Phone ekata da?', coverage: { goal: known('Timer website') }, options: ['Phone', 'Desktop'] }));
  const r = await chat.postMessage(team.id, { message: 'timer website ekak hadanna' });
  assert.deepEqual(r.messages.map((m) => m.role), ['user', 'leader']);
  const last = r.messages[1];
  assert.equal(last.content, 'Phone ekata da?');
  // the leader's chips plus the "let the leader decide" chip the server always adds
  assert.deepEqual(last.options.map((o) => o.label), ['Phone', 'Desktop', 'Leader decide karanna']);
  assert.ok(last.options.every((o) => o.action === 'reply'));
  assert.equal(r.draft.status, 'talking');
  assert.equal(r.draft.coverage.goal.value, 'Timer website');
  assert.equal(r.draft.ready, false);
  assert.ok(r.draft.percent > 0 && r.draft.percent < 100);
  assert.equal(r.leader.name, 'RuXt');
});

test('the server, not the model, decides when to offer the start; the model cannot invent a start button', async () => {
  const team = newTeam();
  // the model claims everything is fine and tries to hand out a button that starts the work
  chat.setTeamChatGenerator(leaderSays({ reply: 'Start?', coverage: { goal: known('x') }, options: [{ label: 'Start now', action: 'start_plan' }] }));
  const r = await chat.postMessage(team.id, { message: 'hi' });
  assert.equal(r.draft.ready, false);
  assert.equal(r.messages[1].options[0].action, 'reply');
  await assert.rejects(chat.postMessage(team.id, { action: 'start_plan' }), (e) => e.status === 409 && /not complete/i.test(e.message));
  assert.equal(svc.listMissions({ teamId: team.id }).length, 0);
});

test('a complete idea offers start / change / more, and starting hands the brief to the planner', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(leaderSays({ reply: 'Summary... start karannada?', coverage: everything, options: ['ignored'] }));
  const r = await chat.postMessage(team.id, { message: 'sab hari, phone ekata dark, plain html' });
  assert.equal(r.draft.ready, true);
  assert.equal(r.draft.status, 'ready');
  assert.deepEqual(r.messages[1].options.map((o) => [o.label, o.action]), [['Yes, patan gamu', 'start_plan'], ['Plan eka wenas karanna', 'revise_brief'], ['Thawa dewal danna', 'reply']]);

  const planCalls = [];
  const plan = { status: 'plan', summary: 'Build it', steps: [{ title: 'Build page', description: 'd', assignee: 'julian-vance', dependsOn: [], acceptance: 'ok' }] };
  svc.setPlannerGenerator(async (args) => { planCalls.push(args); return { content: JSON.stringify(plan) }; });
  const started = await chat.postMessage(team.id, { action: 'start_plan', message: 'Yes, patan gamu' });
  const card = started.messages.find((m) => m.role === 'card');
  assert.equal(card.card.type, 'mission');
  assert.equal(started.draft, null, 'the idea is used up');
  const mission = svc.getMission(card.card.missionId);
  assert.equal(mission.goal, 'Timer website');
  // planning runs in the background; wait for the plan
  for (let i = 0; i < 50 && svc.getMission(mission.id).status === 'planning'; i++) await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(svc.getMission(mission.id).status, 'awaiting_plan_approval', 'the plan still needs the user\'s approval');
  assert.match(planCalls[0].userMessage, /PROJECT BRIEF \(already agreed/);
  assert.match(planCalls[0].userMessage, /Who it is for: Students/);
  assert.equal(started.messages.at(-2).role, 'leader');

  // pressing start a second time must not start a second mission or show an error
  const again = await chat.postMessage(team.id, { action: 'start_plan', message: 'Yes, patan gamu' });
  assert.equal(again.messages.filter((m) => m.role === 'card').length, 1);
  assert.equal(svc.listMissions({ teamId: team.id }).length, 1);
});

test('new chat keeps the old one in history; each chat has its own idea', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(leaderSays({ reply: 'Phone ekata da?', coverage: { goal: known('Timer website') }, options: ['Phone'] }));
  const first = await chat.postMessage(team.id, { message: 'timer website ekak' });
  assert.ok(first.chatId);
  assert.equal(chat.newChat(team.id).messages.length, 0);
  const second = chat.newChat(team.id);
  assert.equal(chat.getChat(team.id).chatId, second.chatId, 'an empty new chat is reused, not piled up');
  assert.notEqual(second.chatId, first.chatId);
  assert.equal(second.draft, null);

  chat.setTeamChatGenerator(leaderSays({ reply: 'Mona report ekada?', coverage: { goal: known('Sales report') } }));
  const r = await chat.postMessage(team.id, { message: 'report ekak', chatId: second.chatId });
  assert.equal(r.draft.coverage.goal.value, 'Sales report');
  assert.equal(chat.getChat(team.id, first.chatId).draft.coverage.goal.value, 'Timer website');
  assert.equal(chat.getChat(team.id, first.chatId).messages.length, 2);

  const list = chat.listChats(team.id).chats;
  assert.deepEqual(list.map((c) => c.title), ['Sales report', 'Timer website']);
  assert.throws(() => chat.getChat(team.id, 'not-mine'), (e) => e.status === 404);
});

test('an update asked for inside the chat becomes a follow-up mission with its own card', async () => {
  const team = newTeam();
  svc.setPlannerGenerator(async () => ({ content: JSON.stringify({ status: 'plan', summary: 's', steps: [{ title: 'Change it', description: 'd', assignee: 'julian-vance', dependsOn: [], acceptance: 'ok' }] }) }));
  const parent = await svc.createMission({ teamId: team.id, goal: 'Timer page' });
  await assert.rejects(chat.postMessage(team.id, { action: 'follow_up', missionId: parent.id, message: 'Dark mode' }), (e) => e.status === 409, 'only a finished project can be updated');
  db.prepare("UPDATE missions SET status = 'done' WHERE id = ?").run(parent.id);
  const r = await chat.postMessage(team.id, { action: 'follow_up', missionId: parent.id, message: 'Dark mode danna' });
  const card = r.messages.find((m) => m.role === 'card');
  const update = svc.getMission(card.card.missionId);
  assert.equal(update.parent_mission_id, parent.id);
  assert.equal(r.messages.at(-3).content, 'Dark mode danna');
  // a project from another team cannot be updated from this chat
  const other = newTeam();
  await assert.rejects(chat.postMessage(other.id, { action: 'follow_up', missionId: parent.id, message: 'Hack' }), (e) => e.status === 404);
});

test('the leader can propose an update to a finished project; only the server makes the button', async () => {
  const team = newTeam();
  svc.setPlannerGenerator(async () => ({ content: JSON.stringify({ status: 'plan', summary: 's', steps: [{ title: 'Change it', description: 'd', assignee: 'julian-vance', dependsOn: [], acceptance: 'ok' }] }) }));
  const parent = await svc.createMission({ teamId: team.id, goal: 'Timer page' });
  db.prepare("UPDATE missions SET status = 'done' WHERE id = ?").run(parent.id);
  let seen = '';
  chat.setTeamChatGenerator(async (a) => { seen = a.userMessage; return { content: JSON.stringify({ reply: 'Dark mode update karamu da?', update: { project: '1', change: 'Add a dark mode' }, options: [{ label: 'Hack', action: 'start_plan' }] }) }; });
  const r = await chat.postMessage(team.id, { message: 'dark mode ekak danna' });
  assert.match(seen, /1\. Timer page/);
  const opts = r.messages.at(-1).options;
  assert.deepEqual(opts.map((o) => [o.label, o.action]), [['Yes, update karamu', 'follow_up'], ['Naha, aluth project ekak', 'reply']]);
  assert.equal(opts[0].missionId, parent.id);
  // a made-up project number gives no update button
  chat.setTeamChatGenerator(leaderSays({ reply: 'ok', update: { project: '9', change: 'x y z' } }));
  const r2 = await chat.postMessage(team.id, { message: 'again' });
  assert.ok(r2.messages.at(-1).options.every((o) => o.action === 'reply'));
  // pressing the button runs the update
  const done = await chat.postMessage(team.id, { action: 'follow_up', missionId: opts[0].missionId, message: opts[0].change });
  assert.equal(svc.getMission(done.messages.find((m) => m.role === 'card').card.missionId).parent_mission_id, parent.id);
});

test('@mention talks to one teammate, grounded in their work, and leaves the project idea alone', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(leaderSays({ reply: 'Phone ekata da?', coverage: { goal: known('Timer website') }, options: ['Phone'] }));
  await chat.postMessage(team.id, { message: 'timer website ekak' });
  const seen = [];
  chat.setTeamChatGenerator(async (a) => { seen.push(a); return { content: 'Mama Julian. Mama CSS wada karanawa.' }; });
  const r = await chat.postMessage(team.id, { message: 'hi @Julian Vance, oyata kohomada?' });
  assert.equal(seen[0].agentSlug, 'julian-vance');
  assert.match(seen[0].systemPrompt, /You are Julian/);
  const [u, a] = r.messages.slice(-2);
  assert.deepEqual([u.role, u.agent, a.role, a.agent], ['user', 'julian-vance', 'agent', 'julian-vance']);
  assert.equal(r.draft.turns, 1, 'a teammate chat does not use up the idea turns');
  assert.ok(r.members.some((m) => m.slug === 'julian-vance' && m.name === 'Julian'));
  // first name and slug work; an unknown name or an email-like text goes to the leader instead
  assert.equal(chat.findMention(svc.getTeam(team.id), 'hey @julian ok'), 'julian-vance');
  assert.equal(chat.findMention(svc.getTeam(team.id), 'mail me at x@julianvance.com'), null);
  assert.equal(chat.findMention(svc.getTeam(team.id), '@RuXt hello'), null, 'the leader is answered by the normal idea flow');
  // the teammate chat is not shown to the leader, and a file is shown as a note
  chat.setTeamChatGenerator(async (a2) => { seen.push(a2); return { content: JSON.stringify({ reply: 'ok' }) }; });
  await chat.postMessage(team.id, { message: 'back to the idea', attachments: [{ name: 'notes.txt', text: 'SECRET DETAILS' }] });
  const leaderCall = seen.at(-1);
  assert.doesNotMatch(leaderCall.userMessage, /oyata kohomada/);
  assert.match(leaderCall.userMessage, /SECRET DETAILS/);
  assert.match(chat.getChat(team.id).messages.at(-2).content, /📎 notes\.txt/);
  assert.doesNotMatch(chat.getChat(team.id).messages.at(-2).content, /SECRET/);
});

test('"change the plan" and free text take a ready idea back to talking', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(leaderSays({ reply: 'ok', coverage: everything }));
  await chat.postMessage(team.id, { message: 'all done' });
  let seen = '';
  chat.setTeamChatGenerator(async (args) => { seen = args.userMessage; return { content: JSON.stringify({ reply: 'Mona tika wenas karanna da?', coverage: { features: { state: 'unknown' } }, options: ['Features', 'Style'] }) }; });
  const r = await chat.postMessage(team.id, { action: 'revise_brief' });
  assert.match(seen, /wants to change something in the project brief/);
  assert.equal(r.draft.status, 'talking');
  assert.equal(r.messages.at(-2).content, 'Plan eka wenas karanna oni.');
  await assert.rejects(chat.postMessage(team.id, { action: 'start_plan' }), (e) => e.status === 409);
});

test('the leader stops asking after the turn cap and offers to plan with what it has', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(leaderSays({ reply: 'Thawa prashnayak?', coverage: { goal: known('A timer') }, options: ['A'] }));
  let r;
  for (let i = 0; i < 8; i++) r = await chat.postMessage(team.id, { message: `answer ${i}` });
  assert.equal(r.draft.ready, true);
  assert.equal(r.draft.forced, true);
  assert.equal(r.messages.at(-1).options[0].action, 'start_plan');
});

test('a broken model answer still shows its words and changes nothing else', async () => {
  const team = newTeam();
  chat.setTeamChatGenerator(async () => ({ content: 'Sorry, plain words only.' }));
  const r = await chat.postMessage(team.id, { message: 'hello' });
  assert.equal(r.messages[1].content, 'Sorry, plain words only.');
  assert.deepEqual(r.messages[1].options, []);
  assert.equal(r.draft.percent, 0);
  chat.setTeamChatGenerator(async () => ({ content: '   ' }));
  await assert.rejects(chat.postMessage(team.id, { message: 'again' }), (e) => e.status === 502);
  assert.equal(chat.getChat(team.id).messages.length, 2, 'a failed turn leaves no half-saved message');
});

test('input is checked, one answer at a time, and the history is remembered', async () => {
  const team = newTeam();
  await assert.rejects(chat.postMessage(team.id, { message: '   ' }), /write a message/i);
  await assert.rejects(chat.postMessage(team.id, { message: 'x', action: 'delete_everything' }), /unknown action/i);
  await assert.rejects(chat.postMessage('nope', { message: 'x' }), (e) => e.status === 404);
  await assert.rejects(chat.postMessage(team.id, { action: 'start_plan' }), (e) => e.status === 409);

  let release;
  const gate = new Promise((r) => { release = r; });
  chat.setTeamChatGenerator(async () => { await gate; return { content: JSON.stringify({ reply: 'late' }) }; });
  const first = chat.postMessage(team.id, { message: 'first' });
  await new Promise((r) => setTimeout(r, 10));
  await assert.rejects(chat.postMessage(team.id, { message: 'second' }), (e) => e.status === 409);
  release();
  await first;

  const seen = [];
  chat.setTeamChatGenerator(async (args) => { seen.push(args.userMessage); return { content: JSON.stringify({ reply: 'ok' }) }; });
  await chat.postMessage(team.id, { message: 'third' });
  assert.match(seen[0], /User: first\nYou: late\nUser: third/);

  const reset = chat.resetDraft(team.id);
  assert.equal(reset.draft, null);
  assert.equal(reset.messages.at(-1).role, 'system');
});
