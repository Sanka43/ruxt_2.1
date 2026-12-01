import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createArchive } from '../../../services/safeArchive.js';

export const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
export const tmp = (p = 'team-test-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

/** A valid prompt-only v3 agent folder; `mutate(manifest, dir)` can break it on purpose. */
export function makeAgentFolder(root, slug, mutate) {
  const dir = path.join(root, `src-${slug}`);
  fs.mkdirSync(path.join(dir, 'skills'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent.md'), `# ${slug}\n`);
  fs.writeFileSync(path.join(dir, 'skills', 'SKILL.md'), '# Skill\n');
  const manifest = {
    format: 'ruxt-agent-package/v3', slug, name: `Agent ${slug}`, role: 'Tester', version: '1.0.0',
    agent: { persona: 'agent.md' }, adapters: { skill: 'skills/SKILL.md' },
    permissions: { filesystem: 'user', network: false, shell: false, desktopControl: false }
  };
  mutate?.(manifest, dir);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return dir;
}

/**
 * Builds a .ruxtteam bundle in a fresh folder.
 * options.mutate:  { [slug]: (manifest, dir) => void }   break a member's package
 * options.tamper:  slug whose package bytes are changed after team.json recorded their hash
 * options.teamJson: (json) => json                       edit team.json before it is written
 */
export function makeBundle(slugs, options = {}) {
  const root = tmp();
  const stage = path.join(root, 'stage');
  fs.mkdirSync(path.join(stage, 'packages'), { recursive: true });
  const members = [];
  for (const slug of slugs) {
    const dir = makeAgentFolder(root, slug, options.mutate?.[slug]);
    const pkg = path.join(stage, 'packages', `${slug}.ruxt`);
    createArchive(dir, pkg);
    const bytes = fs.readFileSync(pkg);
    members.push({ slug, name: `Agent ${slug}`, role: 'Tester', version: '1.0.0', file: `packages/${slug}.ruxt`, sha256: sha(bytes), size: bytes.length });
    if (options.tamper === slug) fs.appendFileSync(pkg, Buffer.alloc(512, 1));
  }
  let teamJson = { schema: 1, id: options.id || 'test-team', name: 'Test Team', description: 'A team for tests', lead: slugs[0], members };
  if (options.teamJson) teamJson = options.teamJson(teamJson);
  fs.writeFileSync(path.join(stage, 'team.json'), JSON.stringify(teamJson));
  const bundleFile = path.join(root, `${teamJson.id}.ruxtteam`);
  createArchive(stage, bundleFile);
  return { root, bundleFile, teamJson, bytes: fs.readFileSync(bundleFile) };
}
