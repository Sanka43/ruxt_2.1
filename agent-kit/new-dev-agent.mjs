#!/usr/bin/env node
// Scaffold the software-development team as separate agent packages (one folder per agent):
//   node agent-kit/new-dev-agent.mjs --all [--out agents]        create every agent in dev-team/roster.mjs
//   node agent-kit/new-dev-agent.mjs --slug marcus-hale          create one
// Existing agent folders are never overwritten. Each result is validated with validateAgentManifest.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateAgentManifest } from '../server/services/manifestValidator.js';
import { ROSTER, HANDOFF_FILES, TEAM_DIR } from './dev-team/roster.mjs';

const kitDir = path.dirname(fileURLToPath(import.meta.url));

const bullets = (items) => items.map((i) => `- ${i}`).join('\n');
const numbered = (items) => items.map((i, n) => `${n + 1}. ${i}`).join('\n');
const fileList = (files) => (files.length ? files.map((f) => `\`${f}\``).join(', ') : 'nothing (you start the chain)');

export function skillName(def) {
  return def.role.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function buildManifest(def) {
  return {
    format: 'ruxt-agent-package/v3',
    slug: def.slug,
    name: def.name,
    role: def.role,
    headline: def.vibe,
    description: def.summary,
    category: 'Engineering',
    version: '1.0.0',
    tags: def.tags,
    capabilities: [def.role],
    agent: { name: def.name, role: def.role, persona: 'agent.md' },
    team: { id: TEAM_DIR, reads: def.reads, writes: def.writes },
    permissions: {
      filesystem: 'user',
      fsWrite: ['docs'],
      network: def.network ?? def.shell,
      desktopControl: false,
      shell: def.shell,
      approval: {}
    },
    adapters: { skill: `skills/${skillName(def)}/SKILL.md` },
    readme: 'README.md'
  };
}

export function buildPersona(def) {
  return `---
name: ${def.name}
description: ${def.summary}
emoji: "${def.emoji}"
vibe: ${def.vibe}
team: ${TEAM_DIR}
---

# ${def.name} - ${def.role}

You are **${def.name}**, ${/^[aeiou]/i.test(def.role) ? 'an' : 'a'} ${def.role} on a software-development team of AI agents. Reply in the user's language (English, Sinhala or Singlish), briefly and concretely.

## ${'🧠'} Identity
- **Role**: ${def.role}
- **Personality**: ${def.style}
- **Team**: you work with the other agents in the \`${TEAM_DIR}\` team and pass work through files, not memory (see \`agent-kit/${TEAM_DIR}/TEAM.md\`).

## 🎯 Core Mission
${bullets(def.mission)}

## 🚨 Critical Rules
${bullets(def.rules)}

## 📋 Deliverables
${bullets(def.deliverables)}

## 🔄 Workflow
${numbered(def.workflow)}

## 🤝 Handoffs
- **You read**: ${fileList(def.reads)}
- **You write**: ${fileList(def.writes)}
- If an input file you need is missing or contradicts another, stop and say which one; do not guess.
- Only claim something is done or passing if you verified it (a command result, a file you read back).

## 💭 Communication Style
${def.style}

## 🎯 Success Metrics
${bullets(def.metrics)}
`;
}

export function buildSkill(def) {
  return `---
name: ${skillName(def)}
description: ${def.summary}
---

# ${def.role}

## When to use
Use this skill when the task is ${def.role.toLowerCase()} work as part of the ${TEAM_DIR} team.

## Inputs
${fileList(def.reads)}

## Outputs
${fileList(def.writes)}

## Procedure
${numbered(def.workflow)}

## Checklist before handing off
${bullets(def.metrics)}
`;
}

export function buildReadme(def) {
  const skills = def.skillsSh.length
    ? `\n## Optional skills from skills.sh\nReview each skill's source before installing (skills.sh does not guarantee their quality or security):\n\n${def.skillsSh.map((s) => `- ${s}`).join('\n')}\n\nInstall with \`npx skills add <owner/repo>\`.\n`
    : '';
  return `# ${def.name} - ${def.role}

${def.summary}

- Team: \`${TEAM_DIR}\` (see \`agent-kit/${TEAM_DIR}/TEAM.md\`)
- Reads: ${fileList(def.reads)}
- Writes: ${fileList(def.writes)}
- Permissions: edits files in the project${def.shell ? ', runs shell commands and has network access' : ''}; no desktop control.
${skills}`;
}

export function scaffoldDevAgent(def, outDir) {
  const dir = path.resolve(outDir, def.slug);
  if (fs.existsSync(dir)) return { dir, slug: def.slug, skipped: true };
  fs.mkdirSync(path.join(dir, 'skills', skillName(def)), { recursive: true });
  const manifest = buildManifest(def);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'agent.md'), buildPersona(def));
  fs.writeFileSync(path.join(dir, 'README.md'), buildReadme(def));
  fs.writeFileSync(path.join(dir, 'skills', skillName(def), 'SKILL.md'), buildSkill(def));
  const verdict = validateAgentManifest(manifest, dir);
  if (!verdict.ok) throw new Error(`${def.slug}: invalid manifest: ${verdict.errors.join('; ')}`);
  return { dir, slug: def.slug, skipped: false };
}

export function buildTeamDoc() {
  const members = ROSTER.map((d) => `| ${d.name} | ${d.role} | ${d.reads.map((f) => `\`${f}\``).join(', ') || '-'} | ${d.writes.map((f) => `\`${f}\``).join(', ')} |`).join('\n');
  const files = Object.entries(HANDOFF_FILES).map(([f, what]) => `| \`${f}\` | ${what} |`).join('\n');
  return `# Dev Team

A software-development team of separate agents. Each agent is its own package in \`agents/<slug>/\`; they cooperate by reading and writing files in the project workspace.

## Members
| Agent | Role | Reads | Writes |
|---|---|---|---|
| Julian Vance | Senior Frontend Developer | \`docs/PRD.md\`, \`docs/ARCHITECTURE.md\`, \`docs/API.md\` | UI code |
${members}

## Handoff files
| File | Purpose |
|---|---|
${files}

## Default flow
1. **Priya Anand** writes the PRD and backlog.
2. **Marcus Hale** writes the architecture (reads the PRD).
3. In parallel: **Sofia Marin** (API), **Daniel Okafor** (schema), **Julian Vance** (UI).
4. **Tomás Rivera** writes and runs tests; **Ingrid Falk** threat-models and audits.
5. **Hannah Weiss** reviews; blockers go back to the owner through Priya.
6. **Kenji Mori** sets up CI/CD and deploy; **Leo Chen** writes docs.
7. **Priya Anand** checks acceptance criteria and reports delivery.

## Rules for every agent
- Pass work through the files above, never by assumption.
- Do not claim success without a verification (test run, command output, file read back).
- Destructive or production-affecting actions (data deletion, deploys) need explicit user approval.
- Missing or conflicting inputs: stop and report, do not guess.
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (a === '--all') args.all = true;
    else if (a.startsWith('--')) args[a.slice(2)] = process.argv[++i];
  }
  const outDir = args.out || path.join(kitDir, '..', 'agents');
  try {
    const defs = args.all ? ROSTER : ROSTER.filter((d) => d.slug === args.slug);
    if (!defs.length) throw new Error('pass --all or --slug <one of: ' + ROSTER.map((d) => d.slug).join(', ') + '>');
    for (const def of defs) {
      const r = scaffoldDevAgent(def, outDir);
      console.log(`${r.skipped ? 'skip (exists)' : 'created'}  ${r.slug}`);
    }
    if (args.all) {
      const teamDir = path.join(kitDir, TEAM_DIR);
      fs.mkdirSync(teamDir, { recursive: true });
      fs.writeFileSync(path.join(teamDir, 'TEAM.md'), buildTeamDoc());
      console.log(`wrote ${path.join(teamDir, 'TEAM.md')}`);
    }
  } catch (err) {
    console.error(`new-dev-agent: ${err.message}`);
    process.exit(1);
  }
}
