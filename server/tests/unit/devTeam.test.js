import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateAgentManifest } from '../../services/manifestValidator.js';
import { ROSTER, HANDOFF_FILES } from '../../../agent-kit/dev-team/roster.mjs';

const agentsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../agents');

test('dev team has the planned 9 new agents with unique slugs', () => {
  assert.equal(ROSTER.length, 9);
  assert.equal(new Set(ROSTER.map((d) => d.slug)).size, ROSTER.length);
});

for (const def of ROSTER) {
  test(`dev-team agent ${def.slug} is a complete, valid package`, () => {
    const dir = path.join(agentsDir, def.slug);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const verdict = validateAgentManifest(manifest, dir);
    assert.deepEqual(verdict.errors, []);
    assert.equal(manifest.slug, def.slug);
    assert.ok(fs.existsSync(path.join(dir, 'agent.md')));
    assert.ok(fs.existsSync(path.join(dir, manifest.adapters.skill)));
  });

  test(`dev-team agent ${def.slug} only uses known handoff files`, () => {
    const known = new Set(Object.keys(HANDOFF_FILES).concat(['docs/BACKLOG.md', 'CHANGELOG.md']));
    for (const f of [...def.reads, ...def.writes]) assert.ok(known.has(f), `${def.slug}: unknown handoff file ${f}`);
  });
}

test('every file read by an agent is written by some teammate', () => {
  const written = new Set(ROSTER.flatMap((d) => d.writes));
  for (const d of ROSTER) for (const f of d.reads) assert.ok(written.has(f), `${d.slug} reads ${f} but nobody writes it`);
});
