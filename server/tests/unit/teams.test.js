import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateAgentManifest } from '../../services/manifestValidator.js';
import * as dev from '../../../agent-kit/dev-team/roster.mjs';
import * as marketing from '../../../agent-kit/marketing-team/roster.mjs';
import { buildTeamDoc } from '../../../agent-kit/new-team-agent.mjs';

const agentsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../agents');
const kitDir = path.resolve(agentsDir, '../agent-kit');

const TEAMS = [
  { name: 'dev', team: dev, count: 9, extraKnown: ['docs/BACKLOG.md', 'CHANGELOG.md'] },
  { name: 'marketing', team: marketing, count: 11, extraKnown: [] }
];

test('team slugs are unique across all teams', () => {
  const all = TEAMS.flatMap((t) => t.team.ROSTER.map((d) => d.slug));
  assert.equal(new Set(all).size, all.length);
});

for (const { name, team, count, extraKnown } of TEAMS) {
  test(`${name} team has the planned agents`, () => {
    assert.equal(team.ROSTER.length, count);
  });

  for (const def of team.ROSTER) {
    test(`${name}: ${def.slug} is a complete, valid package`, () => {
      const dir = path.join(agentsDir, def.slug);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      const verdict = validateAgentManifest(manifest, dir);
      assert.deepEqual(verdict.errors, []);
      assert.equal(manifest.slug, def.slug);
      assert.equal(manifest.team.id, team.TEAM_DIR);
      assert.ok(fs.existsSync(path.join(dir, 'agent.md')));
      assert.ok(fs.existsSync(path.join(dir, manifest.adapters.skill)));
    });

    test(`${name}: ${def.slug} is prompt-only (no code, no desktop control)`, () => {
      const manifest = JSON.parse(fs.readFileSync(path.join(agentsDir, def.slug, 'manifest.json'), 'utf8'));
      assert.equal(manifest.mcpServers, undefined);
      assert.equal(manifest.app, undefined);
      assert.equal(manifest.permissions.desktopControl, false);
    });

    test(`${name}: ${def.slug} only uses known handoff files`, () => {
      const known = new Set(Object.keys(team.HANDOFF_FILES).concat(extraKnown));
      for (const f of [...def.reads, ...def.writes]) assert.ok(known.has(f), `${def.slug}: unknown handoff file ${f}`);
    });
  }

  test(`${name}: every file an agent reads is written by some teammate`, () => {
    const written = new Set(team.ROSTER.flatMap((d) => d.writes));
    for (const d of team.ROSTER) for (const f of d.reads) assert.ok(written.has(f), `${d.slug} reads ${f} but nobody writes it`);
  });

  test(`${name}: every handoff file has exactly one writer`, () => {
    const writers = {};
    for (const d of team.ROSTER) for (const f of d.writes) (writers[f] ||= []).push(d.slug);
    for (const f of Object.keys(team.HANDOFF_FILES)) {
      if (f === 'README.md' && name === 'dev') continue;
      assert.equal((writers[f] || []).length, 1, `${f} should have one writer, has ${(writers[f] || []).length}`);
    }
  });

  test(`${name}: TEAM.md in agent-kit is up to date with the roster`, () => {
    const onDisk = fs.readFileSync(path.join(kitDir, team.TEAM_DIR, 'TEAM.md'), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(onDisk, buildTeamDoc(team).replace(/\r\n/g, '\n'));
  });
}

test('marketing agents never ask for credentials or publish on their own', () => {
  for (const def of marketing.ROSTER) {
    const persona = fs.readFileSync(path.join(agentsDir, def.slug, 'agent.md'), 'utf8');
    assert.match(persona, /never publish/i, `${def.slug} persona should say it never publishes`);
    assert.match(persona, /passwords or API keys/i);
  }
});
