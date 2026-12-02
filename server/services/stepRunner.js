import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { mcpClientManager } from './mcpClientManager.js';
import { pickProvider, markFailed } from './modelRouter.js';

// Runs ONE pipeline step with a real agent instead of a canned template. Used for agents that have tools
// (an MCP server such as the browser): the agent gets the step brief plus what the earlier steps really
// produced, works through its tools, and its answer, the pages it used and the file it wrote are handed on.

const here = path.dirname(fileURLToPath(import.meta.url));
const agentsDir = () => process.env.RUXT_AGENTS_DIR || path.resolve(here, '../../agents');
const PERSONA_LIMIT = 12_000;
const HANDOFF_EXCERPT = 2_500;
const HANDOFF_TOTAL = 9_000;

const DEFAULT_SETTINGS = {
  active_provider: 'antigravity', antigravity_model: 'flash', stealth_host_mode: 'true',
  gemini_model: 'gemini-2.0-flash', claude_model: 'claude-3-7-sonnet-20250219', openai_model: 'gpt-4o-mini',
  ollama_host: 'http://localhost:11434', ollama_model: 'deepseek-r1:latest', global_system_rules: ''
};

let generatorOverride = null;
/** Tests only: replace the model call. */
export function setStepGenerator(fn) { generatorOverride = fn; }

/** True when the agent has tools of its own (an MCP server), so a canned template would be a lie. */
export function agentRunsForReal(agentSlug) {
  if (!agentSlug || agentSlug === 'ruxt') return false;
  try { return Object.keys(mcpClientManager.getAgentMcpManifest(agentSlug) || {}).length > 0; } catch (_) { return false; }
}

const safeName = (s) => String(s || 'x').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'x';

/** Per-mission folder where step outputs are written, so the next step (and the user) can open them. */
export function missionDir(boardroomId) {
  const root = process.env.RUXT_MISSIONS_DIR || path.join(process.env.USERPROFILE || process.env.HOME || os.homedir(), '.ruxt', 'workspace', 'missions');
  return path.join(root, safeName(boardroomId || 'adhoc'));
}

function readPersona(slug) {
  const dir = path.join(agentsDir(), slug);
  let out = '';
  try { out += fs.readFileSync(path.join(dir, 'agent.md'), 'utf8'); } catch (_) {}
  try {
    const skills = path.join(dir, 'skills');
    for (const e of fs.readdirSync(skills, { withFileTypes: true })) {
      if (e.isDirectory()) { try { out += `\n\n${fs.readFileSync(path.join(skills, e.name, 'SKILL.md'), 'utf8')}`; } catch (_) {} }
    }
  } catch (_) {}
  return out.slice(0, PERSONA_LIMIT);
}

/** Pages the agent really opened, from its tool calls and the "URL:" line of snapshots. Order kept, duplicates dropped. */
export function collectSources(mcpEvents = []) {
  const seen = new Set();
  const add = (u) => { try { const x = new URL(String(u)); if (/^https?:$/.test(x.protocol)) seen.add(x.href); } catch (_) {} };
  for (const e of mcpEvents) {
    if (e?.tool === 'browser_navigate' && e.args?.url && !e.result?.error) add(e.args.url);
    const m = /\nURL: (\S+)/.exec(String(e?.result?.text || ''));
    if (m) add(m[1]);
  }
  return [...seen];
}

/** What the agent is told: its task, and the real output of the steps before it. */
export function buildStepBrief({ task, prior = [] }) {
  const parts = [`# Your step: ${String(task.title).replace(/^\[.*?\]\s*/, '')}`];
  if (task.description) parts.push(String(task.description));
  let budget = HANDOFF_TOTAL;
  const blocks = [];
  for (const p of prior) {
    if (!p.deliverable_output || budget <= 0) continue;
    const excerpt = String(p.deliverable_output).slice(0, Math.min(HANDOFF_EXCERPT, budget));
    budget -= excerpt.length;
    blocks.push(`## From ${p.agent_id || 'a teammate'}: ${String(p.title).replace(/^\[.*?\]\s*/, '')}\n${excerpt}${p.deliverable_output.length > excerpt.length ? '\n...(shortened; the full text is in the file named above)' : ''}`);
  }
  if (blocks.length) parts.push(`# Work already done by the team (use it, do not redo it)\n${blocks.join('\n\n')}`);
  if (task.file_delivery) {
    const files = Array.isArray(task.workspace) ? task.workspace : [];
    if (files.length) {
      const shown = files.filter((f) => f.content != null).map((f) => `### ${f.path}\n${f.content}`).join('\n\n');
      parts.push(`# Files already in the shared team workspace\n${files.map((f) => `- ${f.path} (${f.bytes} bytes)${f.content == null ? ' (too large to show here)' : ''}`).join('\n')}${shown ? `\n\n${shown}` : ''}`);
    }
    parts.push([
      '# How you deliver (read carefully)',
      'You answer in text only. You cannot run commands, open files or use tools in this step, so do not say you ran, built, opened or tested anything.',
      'To deliver a file, write it like this (the system saves it into the shared team workspace; the path is relative to the workspace root):',
      '<<<FILE site/index.html>>>',
      '(the complete file content)',
      '<<<END FILE>>>',
      'Rules: put a website in site/ with site/index.html as the entry page (plain HTML, CSS and classic JavaScript linked with relative paths, opened by double-clicking: no build step and no ES module imports unless the step says otherwise); put documents in docs/. To change an existing file, write the WHOLE new file with the same path. Text and web files only.',
      'Use the files and handoffs above as your inputs. If something you truly need is missing, say exactly what.',
      'If your step is to review or test: you cannot run anything here, so do it by reading the files above and tracing the logic by hand. Report what you checked, the problems you found (with file and line or function), and state plainly that nothing was executed. That is a complete result: write STATUS: DONE. Write BLOCKED only if a file you need is really not shown above.',
      'End your answer with ONE final line: `STATUS: DONE` when you delivered what the step asks, or `STATUS: BLOCKED - <the exact reason>` when you could not. Never write DONE for work you did not deliver.'
    ].join('\n'));
  } else {
    parts.push('Do the step now with your tools. Finish with a clear result for the next teammate: what you found or did, and the page address each fact came from. If something blocked you, say exactly what.');
  }
  return parts.join('\n\n');
}

// aiProvider and secretStore pull in the database; load them only when a step really runs
export async function resolveSettings(given) {
  const merged = { ...DEFAULT_SETTINGS };
  if (!given || !given.active_provider) { try { const { loadSettingRows } = await import('./secretStore.js'); for (const r of loadSettingRows()) merged[r.key] = r.value; } catch (_) {} }
  return { ...merged, ...(given || {}) };
}

/**
 * @returns {{ deliverable: string, artifactPath: string|null, sources: string[], toolSteps: number, toolFailures: number }}
 * @throws when the agent could not run or produced nothing; the caller must not invent a result then.
 */
export async function runRealStep({ task, agent, prior = [], settings = {}, generate = null, shapeAnswer = null }) {
  const slug = task.agent_id;
  const cfg = await resolveSettings(settings);
  if (!generate) generate = generatorOverride || (await import('./aiProvider.js')).generateAIResponse;
  let provider = cfg.active_provider || 'antigravity';
  let model = cfg[`${provider}_model`] || (provider === 'antigravity' ? 'flash' : '');
  // Router: pick the best connected LLM for this step (only when the user turned router_mode on)
  const avoid = prior.map((p) => p.provider).filter(Boolean);
  const route = pickProvider({
    task: { ...task, role: agent.role }, settings: cfg,
    needsTools: agentRunsForReal(slug), avoid: /review|test|qa/i.test(task.title || '') ? avoid : []
  });
  if (route) { provider = route.provider; model = route.model; }
  const persona = readPersona(slug);
  const systemPrompt = [
    cfg.global_system_rules ? `--- GLOBAL RULES ---\n${cfg.global_system_rules}\n` : '',
    `You are ${agent.name}, ${agent.role}, working as one step of a team pipeline. Do only your step.`,
    persona
  ].filter(Boolean).join('\n\n');

  const callWith = (prov, mod) => generate({
    provider: prov, model: mod, systemPrompt,
    userMessage: buildStepBrief({ task, prior }),
    history: [], settings: cfg,
    conversationTitle: `Step: ${task.title}`.slice(0, 80),
    agentSlug: slug, agentName: agent.name, agentRole: agent.role
  });
  let result;
  const tryOrder = route ? [route.provider, ...route.fallbacks] : [provider];
  let lastErr = null;
  for (const prov of tryOrder) {
    try {
      provider = prov; model = prov === route?.provider ? route.model : (cfg[`${prov}_model`] || '');
      result = await callWith(provider, model);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      if (e?.afterTools || !route) throw e; // tools already changed the PC: never repeat them on another LLM
      markFailed(prov, 60_000, e);
    }
  }
  if (lastErr) throw lastErr;

  const events = Array.isArray(result?.mcpEvents) ? result.mcpEvents : [];
  const toolFailures = events.filter((e) => e.result?.error).length;
  const rawAnswer = String(result?.content || '').trim();
  const answer = rawAnswer && shapeAnswer ? String(shapeAnswer(rawAnswer) ?? rawAnswer).trim() : rawAnswer;
  if (!answer) {
    throw new Error(events.length
      ? `${agent.name} ran ${events.length} tool step(s) (${toolFailures} failed) but gave no result.`
      : `${agent.name} gave no result.`);
  }

  const sources = collectSources(events);
  const nn = safeName(task.file_tag) !== 'x' && task.file_tag ? safeName(task.file_tag) : String((prior.length || 0) + 1).padStart(2, '0');
  let artifactPath = null;
  try {
    const dir = missionDir(task.boardroom_id);
    fs.mkdirSync(dir, { recursive: true });
    artifactPath = path.join(dir, `${nn}-${safeName(slug)}.md`);
    const body = [
      `# ${String(task.title).replace(/^\[.*?\]\s*/, '')}`,
      `_By ${agent.name} (${slug}) - ${new Date().toISOString()}_`,
      '', answer, '',
      sources.length ? `## Pages used\n${sources.map((s) => `- ${s}`).join('\n')}` : '',
      events.length ? `\n## Tool steps (${events.length}, ${toolFailures} failed)\n${events.map((e) => `- ${e.tool}${e.result?.error ? ' (failed)' : ''}`).join('\n')}` : ''
    ].join('\n');
    fs.writeFileSync(artifactPath, body, 'utf8');
  } catch (_) { artifactPath = null; /* the answer itself still travels in the task */ }

  const deliverable = [
    `### [DELIVERABLE by ${agent.name}] ${String(task.title).replace(/^\[.*?\]\s*/, '')}`,
    '', answer,
    sources.length ? `\n**Pages used:**\n${sources.map((s) => `- ${s}`).join('\n')}` : '',
    artifactPath ? `\n**Saved to:** \`${artifactPath}\`` : '',
    events.length ? `\n_${events.length} tool step${events.length === 1 ? '' : 's'}${toolFailures ? `, ${toolFailures} failed` : ''}._` : ''
  ].filter((x) => x !== '').join('\n');

  return { deliverable, artifactPath, sources, toolSteps: events.length, toolFailures, rawAnswer, provider, model, routeReason: route ? route.reason : null };
}
