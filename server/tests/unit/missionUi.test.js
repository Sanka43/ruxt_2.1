import test from 'node:test';
import assert from 'node:assert/strict';
import {
  workspaceUrl, statusInfo, stepInfo, isLive, isTerminal, controlsFor, dependsLabel, progressOf, attentionOf, GATE_OPTIONS, buildReportMarkdown, timeLabel, BOARD_COLUMNS, boardColumnOf, groupBoard, teamActivityLabel, agentStateInfo, QUICK_QUESTIONS, versionsInfo, coverageRows, chipsFor, joinChoices, feedEvents
} from '../../../src/lib/missionUi.js';

test('every server status has a friendly label; unknown ones do not crash', () => {
  for (const s of ['planning', 'clarifying', 'awaiting_plan_approval', 'approved', 'running', 'awaiting_action_approval', 'awaiting_milestone', 'paused', 'done', 'needs_attention', 'plan_failed', 'rejected', 'cancelled']) {
    assert.ok(statusInfo(s).label && !statusInfo(s).label.includes('_'), s);
  }
  assert.equal(statusInfo('weird').label, 'weird');
  assert.equal(stepInfo('awaiting_approval').tone, 'you');
  assert.equal(stepInfo('blocked').label, 'Blocked');
  assert.equal(stepInfo(undefined).label, '');
});

test('live and terminal states', () => {
  assert.ok(isLive('running') && isLive('planning') && !isLive('paused'));
  assert.ok(isTerminal('done') && isTerminal('needs_attention') && !isTerminal('awaiting_milestone'));
});

test('controls match what the server accepts', () => {
  assert.deepEqual(controlsFor({ status: 'approved' }), { canStart: true, canPause: false, canResume: false, canCancel: true, canDelete: false, canRetry: false });
  assert.equal(controlsFor({ status: 'needs_attention', steps: [{ status: 'blocked' }] }).canRetry, true);
  assert.equal(controlsFor({ status: 'needs_attention', steps: [{ status: 'done' }] }).canRetry, false);
  assert.equal(controlsFor({ status: 'running' }).canPause, true);
  assert.equal(controlsFor({ status: 'awaiting_action_approval' }).canPause, true);
  assert.equal(controlsFor({ status: 'paused' }).canResume, true);
  assert.equal(controlsFor({ status: 'done' }).canDelete, true);
  assert.equal(controlsFor({ status: 'done' }).canCancel, false);
  assert.equal(controlsFor(null).canCancel, false);
});

test('steps are numbered the way people count', () => {
  assert.equal(dependsLabel({ depends_on: [] }), 'can start now');
  assert.equal(dependsLabel({ depends_on: [0, 2] }), 'after 1, 3');
  assert.equal(dependsLabel({ dependsOn: [1] }), 'after 2');
  assert.deepEqual(progressOf([{ status: 'done' }, { status: 'running' }, { status: 'done' }, { status: 'pending' }]), { done: 2, total: 4, percent: 50 });
  assert.deepEqual(progressOf([]), { done: 0, total: 0, percent: 0 });
});

test('attention points at what the user must handle', () => {
  assert.deepEqual(attentionOf({ status: 'clarifying', questions: ['a', 'b'] }), { kind: 'questions', count: 2 });
  assert.deepEqual(attentionOf({ status: 'running', pendingApprovals: [{ gate: 'action' }, { gate: 'review' }] }), { kind: 'action', count: 2 });
  assert.deepEqual(attentionOf({ status: 'awaiting_milestone', pendingApproval: { gate: 'milestone' } }), { kind: 'milestone', count: 1 });
  assert.equal(attentionOf({ status: 'running', pendingApprovals: [] }), null);
  assert.equal(attentionOf(null), null);
});

test('gate buttons use the exact decisions the server accepts', () => {
  const d = (g) => GATE_OPTIONS[g].map((o) => o.decision);
  assert.deepEqual(d('plan'), ['approve', 'revise', 'reject']);
  assert.deepEqual(d('action'), ['approve', 'reject']);
  assert.deepEqual(d('review'), ['accept', 'retry', 'skip']);
  assert.deepEqual(d('milestone'), ['approve', 'revise', 'reject']);
  for (const g of ['plan', 'milestone']) assert.ok(GATE_OPTIONS[g].find((o) => o.decision === 'revise').needsNote);
});

test('the report holds the goal, every step and its review', () => {
  const md = buildReportMarkdown({
    goal: 'Ship a page', summary: 'Plan summary',
    steps: [
      { idx: 0, title: 'Research', assignee_slug: 'amara', status: 'done', review_score: 88, review_critique: 'Good', output: 'FACTS', artifact_path: 'C:/x/01.md' },
      { idx: 1, title: 'Build', assignee_slug: 'julian', status: 'failed', error: 'boom' }
    ]
  });
  assert.match(md, /^# Ship a page/);
  assert.match(md, /1 of 2 steps finished/);
  assert.match(md, /## 1\. Research \(amara\) - Done - review 88\/100/);
  assert.match(md, /FACTS/);
  assert.match(md, /_boom_/);
  assert.equal(buildReportMarkdown(null), '');
});

test('time labels tolerate sqlite and ISO timestamps and garbage', () => {
  assert.ok(timeLabel('2026-12-02 10:11:12').length > 0);
  assert.ok(timeLabel('2026-12-02T10:11:12.000Z').length > 0);
  assert.equal(timeLabel('nope'), '');
  assert.equal(timeLabel(null), '');
});

test('board cards land in the right column and problems stay visible', () => {
  const col = (status) => boardColumnOf({ status });
  assert.equal(col('pending'), 'waiting');
  assert.equal(col('ready'), 'waiting');
  assert.equal(col('running'), 'working');
  assert.equal(col('awaiting_approval'), 'you');
  for (const s of ['done', 'failed', 'blocked', 'rejected', 'skipped']) assert.equal(col(s), 'done');
  const g = groupBoard([{ status: 'running' }, { status: 'done' }, { status: 'failed' }]);
  assert.deepEqual(Object.keys(g), BOARD_COLUMNS.map((c) => c.key));
  assert.equal(g.working.length, 1);
  assert.equal(g.done.length, 2);
  assert.equal(groupBoard().waiting.length, 0);
});

test('team activity says who needs the user first', () => {
  const att = { perTeam: { a: 2, b: 1 }, working: { a: 1, c: 3 } };
  assert.deepEqual(teamActivityLabel('a', att), { tone: 'you', text: '2 need you' });
  assert.deepEqual(teamActivityLabel('b', att), { tone: 'you', text: '1 needs you' });
  assert.deepEqual(teamActivityLabel('c', att), { tone: 'busy', text: '3 working' });
  assert.equal(teamActivityLabel('z', att), null);
  assert.equal(teamActivityLabel('a', null), null);
});

test('teammate states, quick questions and versions', () => {
  for (const s of ['working', 'needs_you', 'stuck', 'waiting', 'done']) assert.ok(agentStateInfo(s).label);
  assert.equal(agentStateInfo('weird').tone, 'idle');
  assert.ok(QUICK_QUESTIONS.length >= 3);
  const v = versionsInfo({ id: 'b', versions: [{ id: 'a', status: 'done', version: 1 }, { id: 'b', status: 'running', version: 2 }] });
  assert.deepEqual(v.map((x) => [x.current, x.active]), [[false, false], [true, true]]);
  assert.deepEqual(versionsInfo(null), []);
  assert.deepEqual(versionsInfo({ id: 'a' }), []);
});

test('the project idea card, answer chips and chat feed helpers', () => {
  const rows = coverageRows({ goal: { state: 'known', value: 'A timer' }, tech: { state: 'assumed', value: 'HTML' }, style: { state: 'na' } });
  assert.equal(rows.length, 7);
  assert.deepEqual(rows.filter((r) => r.state !== 'unknown').map((r) => [r.key, r.mark]), [['goal', '✓'], ['tech', '~'], ['style', '–']]);
  assert.equal(rows.find((r) => r.key === 'success').mark, '○');
  assert.equal(coverageRows(null).length, 7);

  const opts = [{ label: 'Dark', action: 'reply' }, { label: 'Light', action: 'reply' }, { label: 'Auto', action: 'reply' }];
  // chips belong to the leader's last message only; once the user replies they are gone
  assert.equal(chipsFor([{ id: 1, role: 'leader', options: opts }]).options.length, 3);
  assert.equal(chipsFor([{ id: 1, role: 'leader', options: opts }, { id: 2, role: 'user' }]), null);
  assert.equal(chipsFor([{ id: 1, role: 'leader', options: [] }]), null);
  assert.equal(chipsFor([]), null);
  assert.equal(chipsFor([{ id: 1, role: 'leader', options: opts }, { id: 2, role: 'user', agent: 'julian' }, { id: 3, role: 'agent', agent: 'julian' }]).options.length, 3, 'a teammate chat keeps the leader chips');
  assert.equal(chipsFor([{ id: 3, role: 'leader', options: opts, multi: true }]).multi, true);
  // a multi pick keeps the order the leader offered, whatever order the user clicked
  assert.equal(joinChoices(opts, ['Auto', 'Dark']), 'Dark, Auto');

  const ev = (type, i) => ({ id: i, type, message: type });
  assert.deepEqual(feedEvents([ev('created', 1), ev('step_done', 2), ev('review_started', 3), ev('finished', 4)]).map((e) => e.type), ['step_done', 'finished']);
  assert.equal(feedEvents(Array.from({ length: 20 }, (_, i) => ev('step_done', i)), 5).length, 5);
  assert.deepEqual(feedEvents(null), []);
});

test('file links are encoded per segment so folders keep working', () => {
  assert.equal(workspaceUrl('m 1', 'site/my page.html'), '/api/teams-flow/missions/m%201/workspace/site/my%20page.html');
});
