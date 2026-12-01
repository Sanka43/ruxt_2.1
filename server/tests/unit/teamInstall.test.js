import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { parseTeamJson, readBundle, stageMembers, commitStaged, createStagingStore, MAX_TEAM_MEMBERS } from '../../services/teamInstall.js';
import { makeBundle, tmp, sha } from './helpers/teamFixtures.js';

const unpack = (b) => {
  const work = tmp('team-work-');
  const bundle = readBundle(b.bundleFile, path.join(work, 'bundle'));
  return { work, ...bundle };
};

test('parseTeamJson accepts a valid team and rejects bad ones', () => {
  const good = { id: 'my-team', name: 'My', lead: 'a-agent', members: [{ slug: 'a-agent', file: 'packages/a-agent.ruxt', sha256: 'a'.repeat(64), size: 10 }] };
  assert.equal(parseTeamJson(good).members.length, 1);
  assert.throws(() => parseTeamJson({ ...good, id: 'Bad Id' }), /team id/);
  assert.throws(() => parseTeamJson({ ...good, members: [] }), /no members/);
  assert.throws(() => parseTeamJson({ ...good, members: [{ ...good.members[0], slug: 'ruxt', file: 'packages/ruxt.ruxt' }] }), /slug/);
  assert.throws(() => parseTeamJson({ ...good, members: [{ ...good.members[0], file: 'packages/../evil.ruxt' }] }), /file/);
  assert.throws(() => parseTeamJson({ ...good, members: [{ ...good.members[0], sha256: 'zz' }] }), /sha256/);
  assert.throws(() => parseTeamJson({ ...good, members: [good.members[0], good.members[0]] }), /duplicate/);
  const many = Array.from({ length: MAX_TEAM_MEMBERS + 1 }, (_, i) => ({ ...good.members[0], slug: `agent-${i}`, file: `packages/agent-${i}.ruxt` }));
  assert.throws(() => parseTeamJson({ ...good, members: many }), /more than/);
  assert.equal(parseTeamJson({ ...good, lead: 'nobody' }).lead, 'a-agent');
});

test('readBundle verifies every member against team.json', () => {
  const ok = unpack(makeBundle(['one-agent', 'two-agent']));
  assert.deepEqual(ok.team.members.map((m) => m.slug), ['one-agent', 'two-agent']);
  assert.ok(fs.existsSync(ok.packageFile('one-agent')));

  assert.throws(() => unpack(makeBundle(['one-agent', 'two-agent'], { tamper: 'two-agent' })), /two-agent.*(size|checksum)/);
  assert.throws(() => unpack(makeBundle(['one-agent'], { teamJson: (j) => ({ ...j, members: [{ ...j.members[0], sha256: 'b'.repeat(64) }] }) })), /checksum/);
  assert.throws(() => unpack(makeBundle(['one-agent'], { teamJson: (j) => ({ ...j, members: [{ ...j.members[0], file: 'packages/ghost-agent.ruxt', slug: 'ghost-agent' }] }) })), /missing/);
});

test('readBundle rejects an archive that is not a team file', () => {
  const dir = tmp();
  const notBundle = path.join(dir, 'x.ruxtteam');
  fs.writeFileSync(notBundle, 'not a tar');
  assert.throws(() => readBundle(notBundle, path.join(dir, 'out')));
});

test('stageMembers stages safe agents, skips installed ones, and flags unsafe ones', () => {
  const b = makeBundle(['safe-agent', 'have-agent', 'code-agent', 'script-agent', 'desk-agent'], {
    mutate: {
      'code-agent': (m) => { m.mcpServers = { x: { command: 'python', args: ['x.py'] } }; },
      'script-agent': (m, d) => fs.writeFileSync(path.join(d, 'run.ps1'), 'x'),
      'desk-agent': (m) => { m.permissions.desktopControl = true; }
    }
  });
  const { work, team, packageFile } = unpack(b);
  const r = stageMembers(team, packageFile, path.join(work, 'staged'), new Set(['have-agent']));
  assert.deepEqual(r.ready.map((x) => x.slug), ['safe-agent']);
  assert.deepEqual(r.skipped, ['have-agent']);
  const text = r.problems.join('\n');
  assert.match(text, /code-agent.*MCP/);
  assert.match(text, /script-agent.*run\.ps1/);
  assert.match(text, /desk-agent.*desktop/);
  assert.ok(r.ready[0].access.summary.length > 0);
});

test('stageMembers flags a member whose hash differs from the catalog', () => {
  const { work, team, packageFile } = unpack(makeBundle(['one-agent']));
  const r = stageMembers(team, packageFile, path.join(work, 'staged'), new Set(), { 'one-agent': 'c'.repeat(64) });
  assert.equal(r.ready.length, 0);
  assert.match(r.problems[0], /catalog/);
});

test('a manifest whose slug differs from the member slug is rejected', () => {
  const { work, team, packageFile } = unpack(makeBundle(['one-agent'], { mutate: { 'one-agent': (m) => { m.slug = 'other-agent'; } } }));
  const r = stageMembers(team, packageFile, path.join(work, 'staged'));
  assert.equal(r.ready.length, 0);
  assert.match(r.problems.join(' '), /slug/);
});

test('commitStaged installs all or none', () => {
  const { work, team, packageFile } = unpack(makeBundle(['aa-agent', 'bb-agent', 'cc-agent']));
  const { ready } = stageMembers(team, packageFile, path.join(work, 'staged'));
  const agents = tmp('agents-');
  assert.equal(commitStaged(ready, agents).length, 3);
  assert.deepEqual(fs.readdirSync(agents).sort(), ['aa-agent', 'bb-agent', 'cc-agent']);

  const agents2 = tmp('agents-');
  fs.mkdirSync(path.join(agents2, 'cc-agent'));
  assert.throws(() => commitStaged(ready, agents2), /meantime/);
  assert.deepEqual(fs.readdirSync(agents2), ['cc-agent'], 'aa and bb were rolled back');
});

test('staging store tokens are single use and expire', () => {
  let t = 1000;
  const store = createStagingStore({ ttlMs: 100, now: () => t });
  const wd1 = tmp(); const wd2 = tmp();
  const a = store.put({ workDir: wd1 });
  assert.equal(store.size(), 1);
  assert.ok(store.take(a));
  assert.equal(store.take(a), null);
  store.put({ workDir: wd2 });
  t += 200;
  assert.equal(store.size(), 0);
  assert.equal(fs.existsSync(wd2), false, 'expired work folder is removed');
  assert.equal(store.take('nope'), null);
  assert.equal(sha('x').length, 64);
});
