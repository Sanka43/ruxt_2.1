#!/usr/bin/env node
// Scaffold a team of separate agent packages (one folder per agent) from a roster module:
//   node agent-kit/new-team-agent.mjs --team dev --all [--out agents]       every agent in dev-team/roster.mjs
//   node agent-kit/new-team-agent.mjs --team marketing --all                every agent in marketing-team/roster.mjs
//   node agent-kit/new-team-agent.mjs --team marketing --slug nina-ortega   create one
// Existing agent folders are never overwritten. Each result is validated with validateAgentManifest.
// A roster module exports: TEAM_DIR, TEAM_TITLE, TEAM_DESC, TEAM_NOTE, CATEGORY, WORK_DIR, VERIFY_LINE,
// HANDOFF_FILES, ROSTER, EXTRA_MEMBERS (rows for people outside the roster), FLOW (markdown) and RULES.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateAgentManifest } from '../server/services/manifestValidator.js';

const kitDir = path.dirname(fileURLToPath(import.meta.url));
export const TEAMS = { dev: './dev-team/roster.mjs', marketing: './marketing-team/roster.mjs' };

export async function loadTeam(name) {
  if (!TEAMS[name]) throw new Error(`unknown team "${name}"; use one of: ${Object.keys(TEAMS).join(', ')}`);
  return import(TEAMS[name]);
}

const bullets = (items) => items.map((i) => `- ${i}`).join('\n');
const numbered = (items) => items.map((i, n) => `${n + 1}. ${i}`).join('\n');
const fileList = (files) => (files.length ? files.map((f) => `\`${f}\``).join(', ') : 'nothing (you start the chain)');

export function skillName(def) {
  return def.role.toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export function buildManifest(def, team) {
  return {
    format: 'ruxt-agent-package/v3',
    slug: def.slug,
    name: def.name,
    role: def.role,
    headline: def.vibe,
    description: def.summary,
    category: team.CATEGORY,
    version: '1.0.0',
    tags: def.tags,
    capabilities: [def.role],
    agent: { name: def.name, role: def.role, persona: 'agent.md' },
    team: { id: team.TEAM_DIR, reads: def.reads, writes: def.writes },
    permissions: {
      filesystem: 'user',
      fsWrite: [team.WORK_DIR],
      network: def.network ?? def.shell,
      desktopControl: false,
      shell: def.shell,
      approval: {}
    },
    adapters: { skill: `skills/${skillName(def)}/SKILL.md` },
    readme: 'README.md'
  };
}

export function buildPersona(def, team) {
  return `---
name: ${def.name}
description: ${def.summary}
emoji: "${def.emoji}"
vibe: ${def.vibe}
team: ${team.TEAM_DIR}
---

# ${def.name} - ${def.role}

You are **${def.name}**, ${/^[aeiou]/i.test(def.role) ? 'an' : 'a'} ${def.role} on ${team.TEAM_DESC} of AI agents. Reply in the user's language (English, Sinhala or Singlish), briefly and concretely.

## 🧠 Identity
- **Role**: ${def.role}
- **Personality**: ${def.style}
- **Team**: you work with the other agents in the \`${team.TEAM_DIR}\` team and pass work through files, not memory (see \`agent-kit/${team.TEAM_DIR}/TEAM.md\`).${team.TEAM_NOTE ? `\n- **Context**: ${team.TEAM_NOTE}` : ''}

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
- ${team.VERIFY_LINE}

## 💭 Communication Style
${def.style}

## 🎯 Success Metrics
${bullets(def.metrics)}
`;
}

export function buildSkill(def, team) {
  return `---
name: ${skillName(def)}
description: ${def.summary}
---

# ${def.role}

## When to use
Use this skill when the task is ${def.role.toLowerCase()} work as part of the ${team.TEAM_DIR} team.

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

export function buildReadme(def, team) {
  const skills = def.skillsSh.length
    ? `\n## Optional skills from skills.sh\nReview each skill's source before installing (skills.sh does not guarantee their quality or security):\n\n${def.skillsSh.map((s) => `- ${s}`).join('\n')}\n\nInstall with \`npx skills add <owner/repo>\`.\n`
    : '';
  const network = def.network ?? def.shell;
  const perms = ['edits files in the project', def.shell ? 'runs shell commands' : null, network ? 'has network access' : null].filter(Boolean).join(', ');
  return `# ${def.name} - ${def.role}

${def.summary}

- Team: \`${team.TEAM_DIR}\` (see \`agent-kit/${team.TEAM_DIR}/TEAM.md\`)
- Reads: ${fileList(def.reads)}
- Writes: ${fileList(def.writes)}
- Permissions: ${perms}; no desktop control.
${skills}`;
}

export function scaffoldAgent(def, team, outDir) {
  const dir = path.resolve(outDir, def.slug);
  if (fs.existsSync(dir)) return { dir, slug: def.slug, skipped: true };
  fs.mkdirSync(path.join(dir, 'skills', skillName(def)), { recursive: true });
  const manifest = buildManifest(def, team);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'agent.md'), buildPersona(def, team));
  fs.writeFileSync(path.join(dir, 'README.md'), buildReadme(def, team));
  fs.writeFileSync(path.join(dir, 'skills', skillName(def), 'SKILL.md'), buildSkill(def, team));
  const verdict = validateAgentManifest(manifest, dir);
  if (!verdict.ok) throw new Error(`${def.slug}: invalid manifest: ${verdict.errors.join('; ')}`);
  return { dir, slug: def.slug, skipped: false };
}

export function buildTeamDoc(team) {
  const row = (d) => `| ${d.name} | ${d.role} | ${d.reads.map((f) => `\`${f}\``).join(', ') || '-'} | ${d.writes.map((f) => `\`${f}\``).join(', ')} |`;
  const members = [...(team.EXTRA_MEMBERS || []), ...team.ROSTER.map(row)].join('\n');
  const files = Object.entries(team.HANDOFF_FILES).map(([f, what]) => `| \`${f}\` | ${what} |`).join('\n');
  return `# ${team.TEAM_TITLE}

${team.TEAM_DESC.replace(/^an? /, (m) => m.toUpperCase())} of separate agents. Each agent is its own package in \`agents/<slug>/\`; they cooperate by reading and writing files in the project workspace.

## Members
| Agent | Role | Reads | Writes |
|---|---|---|---|
${members}

## Handoff files
| File | Purpose |
|---|---|
${files}

## Default flow
${team.FLOW}

## Rules for every agent
${bullets(team.RULES)}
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
    const team = await loadTeam(args.team || 'dev');
    const defs = args.all ? team.ROSTER : team.ROSTER.filter((d) => d.slug === args.slug);
    if (!defs.length) throw new Error('pass --all or --slug <one of: ' + team.ROSTER.map((d) => d.slug).join(', ') + '>');
    for (const def of defs) {
      const r = scaffoldAgent(def, team, outDir);
      console.log(`${r.skipped ? 'skip (exists)' : 'created'}  ${r.slug}`);
    }
    if (args.all) {
      const teamDir = path.join(kitDir, team.TEAM_DIR);
      fs.mkdirSync(teamDir, { recursive: true });
      fs.writeFileSync(path.join(teamDir, 'TEAM.md'), buildTeamDoc(team));
      console.log(`wrote ${path.join(teamDir, 'TEAM.md')}`);
    }
  } catch (err) {
    console.error(`new-team-agent: ${err.message}`);
    process.exit(1);
  }
}
