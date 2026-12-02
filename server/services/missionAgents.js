import db from '../db.js';
import { MissionError, getMission } from './missionService.js';
import { resolveSettings } from './stepRunner.js';

/**
 * What each teammate is doing in a mission, and a chat with one teammate about their own work.
 * The chat is grounded: the teammate is only given the real facts of the mission (their steps, outputs,
 * review notes, files, recent events) and is told it cannot run or change anything here.
 */

const clip = (s, n) => String(s ?? '').slice(0, n);
const parse = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch (_) { return fb; } };
const MESSAGE_LIMIT = 2000;
const HISTORY_TURNS = 12;

let chatOverride = null;
/** Tests only: replace the model call. */
export function setAgentChatGenerator(fn) { chatOverride = fn; }

const agentRow = (slug) => db.prepare('SELECT name, slug, role, description FROM agents WHERE slug = ?').get(slug);

/** working / needs_you / stuck / waiting / done, from the teammate's own steps. */
export function agentState(steps) {
  const s = steps.map((x) => x.status);
  if (s.includes('awaiting_approval')) return 'needs_you';
  if (s.includes('running')) return 'working';
  if (s.some((x) => ['failed', 'blocked', 'rejected'].includes(x))) return 'stuck';
  if (s.every((x) => ['done', 'skipped'].includes(x))) return 'done';
  if (s.includes('done')) return 'waiting';
  return 'waiting';
}

function participants(mission) {
  const seen = [];
  for (const s of mission.steps) if (!seen.includes(s.assignee_slug)) seen.push(s.assignee_slug);
  return seen;
}

export function missionAgents(missionId) {
  const mission = getMission(missionId);
  if (!mission) throw new MissionError('Mission not found', 404);
  return { agents: participants(mission).map((slug) => describe(mission, slug)) };
}

function describe(mission, slug) {
  const a = agentRow(slug);
  const steps = mission.steps.filter((s) => s.assignee_slug === slug);
  const running = steps.find((s) => s.status === 'running') || steps.find((s) => s.status === 'awaiting_approval');
  const next = steps.find((s) => ['pending', 'ready'].includes(s.status));
  const files = [];
  let last = null;
  for (const e of mission.events) {
    if (e.actor !== slug) continue;
    last = e;
    if (e.type === 'files_saved') for (const f of e.data?.files || []) if (!files.includes(f.path)) files.push(f.path);
  }
  return {
    slug, name: a?.name || slug, role: a?.role || '',
    state: agentState(steps),
    current: running ? running.title : (next ? `Next: ${next.title}` : null),
    steps: steps.map((s) => ({ idx: s.idx, title: s.title, status: s.status, reviewScore: s.review_score ?? null, reviewCritique: s.review_critique || '', error: s.error || '', startedAt: s.started_at || null, finishedAt: s.finished_at || null, excerpt: clip(s.output, 500) })),
    files,
    lastEvent: last ? { type: last.type, message: last.message, at: last.created_at } : null,
    chatCount: db.prepare('SELECT COUNT(*) AS n FROM mission_chats WHERE mission_id = ? AND agent_slug = ?').get(mission.id, slug).n
  };
}

export function agentChatHistory(missionId, slug) {
  if (!getMission(missionId)) throw new MissionError('Mission not found', 404);
  return { messages: db.prepare('SELECT id, role, content, created_at FROM mission_chats WHERE mission_id = ? AND agent_slug = ? ORDER BY id ASC LIMIT 200').all(missionId, slug) };
}

/** The facts a teammate may talk about. Nothing here is invented. */
export function buildFacts(mission, slug) {
  const mine = mission.steps.filter((s) => s.assignee_slug === slug);
  const lines = [`MISSION GOAL: ${clip(mission.goal, 1500)}`, `MISSION STATUS: ${mission.status}`];
  if (mission.parent_mission_id) lines.push('This mission is an UPDATE to an earlier finished project.');
  lines.push('', 'THE WHOLE TEAM PLAN:');
  for (const s of mission.steps) lines.push(`${s.idx + 1}. ${s.title} (${s.assignee_slug}): ${s.status}${s.assignee_slug === slug ? '  <- yours' : ''}`);
  lines.push('', 'YOUR STEPS IN DETAIL:');
  let budget = 7000;
  for (const s of mine) {
    const out = clip(s.output, Math.min(2500, Math.max(0, budget)));
    budget -= out.length;
    lines.push(`Step ${s.idx + 1} "${s.title}" - ${s.status}${s.error ? ` - problem: ${clip(s.error, 400)}` : ''}${s.review_score != null ? ` - reviewer score ${s.review_score}/100` : ''}${s.review_critique ? ` - reviewer said: ${clip(s.review_critique, 500)}` : ''}`);
    if (s.description) lines.push(`  What was asked: ${clip(s.description, 500)}`);
    if (out) lines.push(`  What you produced:\n${out}`);
  }
  lines.push('', `FILES IN THE SHARED WORKSPACE: ${mission.workspace.files.map((f) => f.path).join(', ') || '(none yet)'}`);
  const recent = mission.events.filter((e) => e.actor === slug || e.type === 'created').slice(-8).map((e) => `- ${e.message}`);
  if (recent.length) lines.push('', 'YOUR RECENT ACTIVITY:', ...recent);
  return lines.join('\n');
}

function systemPrompt(slug, mission) {
  const a = agentRow(slug);
  return [
    `You are ${a?.name || slug}, ${a?.role || 'a specialist'}. ${clip(a?.description, 300)}`,
    'You are a member of a team working on a mission, and the user is checking in with you about it.',
    'Answer in the language and style the user writes in (if they write Sinhala or Singlish, reply the same way). Keep it short and concrete.',
    'Use ONLY the facts below. If something is not in the facts, say you do not know. In this chat you cannot run commands, open files or change anything, so never say you did. Refer to files by their workspace name only (for example site/app.js); never write links or full disk paths. If the user wants something changed, tell them to use "Ask for a change" on the finished mission.',
    `FACTS:\n${buildFacts(mission, slug)}`
  ].join('\n\n');
}

export async function chatWithAgent(missionId, slug, message, { settings = {}, generate = null } = {}) {
  const mission = getMission(missionId);
  if (!mission) throw new MissionError('Mission not found', 404);
  if (!participants(mission).includes(slug)) throw new MissionError('That agent is not part of this mission.', 404);
  const text = clip(message, MESSAGE_LIMIT).trim();
  if (!text) throw new MissionError('Write a message first.');

  const prior = db.prepare('SELECT role, content FROM mission_chats WHERE mission_id = ? AND agent_slug = ? ORDER BY id DESC LIMIT ?').all(missionId, slug, HISTORY_TURNS).reverse();
  const convo = prior.length ? `CONVERSATION SO FAR:\n${prior.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n')}\n\n` : '';

  const cfg = await resolveSettings(settings);
  const provider = cfg.active_provider || 'antigravity';
  const model = cfg[`${provider}_model`] || (provider === 'antigravity' ? 'flash' : '');
  const a = agentRow(slug);
  const fn = generate || chatOverride || (await import('./aiProvider.js')).generateAIResponse;
  const res = await fn({
    provider, model, systemPrompt: systemPrompt(slug, mission), userMessage: `${convo}User: ${text}`, history: [],
    settings: { ...cfg, temperature: 0.3 },
    conversationTitle: `Mission chat: ${a?.name || slug}`.slice(0, 80),
    agentSlug: slug, agentName: a?.name || slug, agentRole: a?.role || ''
  });
  const reply = clip(typeof res === 'string' ? res : (res?.content || ''), 6000).trim();
  if (!reply) throw new MissionError('The teammate did not answer. Try again.', 502);

  const ins = db.prepare('INSERT INTO mission_chats (mission_id, agent_slug, role, content) VALUES (?, ?, ?, ?)');
  db.transaction(() => { ins.run(missionId, slug, 'user', text); ins.run(missionId, slug, 'agent', reply); })();
  return { reply, ...agentChatHistory(missionId, slug) };
}
