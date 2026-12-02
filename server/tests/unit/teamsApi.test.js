import test from 'node:test';
import assert from 'node:assert/strict';
import { teamFromServer, readLegacyTeams, syncTeams, LEGACY_KEY, MIGRATED_KEY } from '../../../src/lib/teamsApi.js';

const memory = (init = {}) => { const m = { ...init }; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, _m: m }; };

test('a server team becomes the card shape the app already uses, without RuXt in the member list', () => {
  const t = teamFromServer({ id: 'x', name: 'Crew', description: 'd', leader_slug: 'ruxt', supervisor_slug: 'qa', source_team_id: 'cat', members: [{ slug: 'ruxt' }, { slug: 'julian-vance' }] });
  assert.deepEqual(t, { id: 'x', title: 'Crew', description: 'd', agentSlugs: ['julian-vance'], leader: 'ruxt', supervisor: 'qa', sourceTeamId: 'cat' });
});

test('legacy browser teams: junk is dropped, RuXt is removed from members', () => {
  const raw = JSON.stringify([{ id: 'a', title: 'A', agentSlugs: ['ruxt', 'x'] }, { id: 'b', title: ' ', agentSlugs: ['x'] }, { id: 'c', title: 'C', agentSlugs: ['ruxt'] }, null, { title: 'no id', agentSlugs: ['x'] }]);
  assert.deepEqual(readLegacyTeams(raw).map((t) => [t.id, t.agentSlugs]), [['a', ['x']]]);
  assert.deepEqual(readLegacyTeams('not json'), []);
  assert.deepEqual(readLegacyTeams(null), []);
  assert.deepEqual(readLegacyTeams('{"a":1}'), []);
});

function fakeServer(teams = []) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null });
    const ok = (json) => ({ ok: true, status: 200, json: async () => json });
    if (url.endsWith('/teams/import-legacy')) return ok({ success: true, imported: [], skipped: [] });
    if (url.endsWith('/teams')) return ok({ success: true, teams });
    return { ok: false, status: 500, json: async () => ({ success: false, error: 'boom' }) };
  };
  return calls;
}

test('first start: old teams go to the server once, then the flag stops it', async () => {
  const storage = memory({ [LEGACY_KEY]: JSON.stringify([{ id: 'team-core', title: 'Core', agentSlugs: ['julian-vance'] }]) });
  const calls = fakeServer([{ id: 's1', name: 'Core', members: [{ slug: 'julian-vance' }] }]);
  const teams = await syncTeams(storage);
  assert.deepEqual(calls.map((c) => c.url), ['/api/teams-flow/teams/import-legacy', '/api/teams-flow/teams']);
  assert.equal(calls[0].body.teams[0].id, 'team-core');
  assert.equal(storage._m[MIGRATED_KEY], '1');
  assert.equal(teams[0].title, 'Core');
  calls.length = 0;
  await syncTeams(storage);
  assert.deepEqual(calls.map((c) => c.url), ['/api/teams-flow/teams']);
});

test('nothing to migrate means no import call; a failing server does not set the flag', async () => {
  const empty = memory();
  const calls = fakeServer([]);
  assert.deepEqual(await syncTeams(empty), []);
  assert.deepEqual(calls.map((c) => c.url), ['/api/teams-flow/teams']);

  const storage = memory({ [LEGACY_KEY]: JSON.stringify([{ id: 'a', title: 'A', agentSlugs: ['x'] }]) });
  globalThis.fetch = async () => { throw new Error('server down'); };
  await assert.rejects(() => syncTeams(storage), /server down/);
  assert.equal(storage._m[MIGRATED_KEY], undefined);
});
