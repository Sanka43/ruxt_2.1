import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import db from '../db.js';
import { missionDir, resolveSettings } from './stepRunner.js';
import { pickProvider } from './modelRouter.js';
import { listWorkspace, siteEntry, workspaceDir, setWorkspaceOwnerResolver } from './missionFiles.js';

// An update (follow-up mission) keeps working in the files of the mission it updates.
setWorkspaceOwnerResolver((id) => db.prepare('SELECT workspace_id FROM missions WHERE id = ?').get(id)?.workspace_id || id);
const TERMINAL = ['rejected', 'cancelled', 'done', 'plan_failed', 'needs_attention'];

/**
 * Team Action Flow, part 1: teams, missions, the leader's plan and the user's plan approval (Gate 1).
 *
 *   user goal -> leader asks questions (optional) -> leader plans (steps, owners, sample)
 *             -> Gate 1: user approves / asks for changes / rejects -> "approved" (ready to run)
 *
 * Running the steps (workers, action approvals, milestone review) is the next phase and builds on `approved`.
 * Nothing here invents work: if the leader cannot produce a valid plan the mission says so.
 */

const MAX_STEPS = 12;
const MAX_REVISIONS = 8;
const SAMPLE_LIMIT = 20_000;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class MissionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

let plannerOverride = null;
/** Tests only: replace the model call. */
export function setPlannerGenerator(fn) { plannerOverride = fn; }

const now = () => new Date().toISOString();
const clip = (s, n) => String(s ?? '').slice(0, n);
const parseJson = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch (_) { return fallback; } };

// ───────────────────────── events ─────────────────────────

export function logEvent(missionId, type, actor, message, data = null) {
  db.prepare('INSERT INTO mission_events (mission_id, type, actor, message, data) VALUES (?, ?, ?, ?, ?)')
    .run(missionId, type, actor || null, clip(message, 2000), data ? JSON.stringify(data) : null);
}

// ───────────────────────── teams ─────────────────────────

function agentRow(slug) {
  return db.prepare('SELECT name, slug, role, description, manifest FROM agents WHERE slug = ?').get(slug);
}

function cleanMembers(members, leaderSlug) {
  if (!Array.isArray(members)) throw new MissionError('members must be a list');
  const seen = new Set();
  const out = [];
  for (const m of members) {
    const slug = typeof m === 'string' ? m : m?.slug;
    if (!SLUG_RE.test(String(slug || ''))) throw new MissionError(`Invalid agent slug: ${slug}`);
    if (seen.has(slug)) continue;
    if (!agentRow(slug)) throw new MissionError(`Agent is not installed: ${slug}`);
    seen.add(slug);
    out.push({ slug, role: clip(typeof m === 'object' ? m.role : '', 80) });
  }
  if (!out.some((m) => m.slug !== leaderSlug)) throw new MissionError('A team needs at least one member besides its leader');
  return out;
}

function writeMembers(teamId, members) {
  db.prepare('DELETE FROM team_members WHERE team_id = ?').run(teamId);
  const ins = db.prepare('INSERT INTO team_members (team_id, agent_slug, role, position) VALUES (?, ?, ?, ?)');
  members.forEach((m, i) => ins.run(teamId, m.slug, m.role, i));
}

export function getTeam(id) {
  const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(id);
  if (!team) return null;
  team.members = db.prepare(`
    SELECT tm.agent_slug AS slug, tm.role AS team_role, a.name, a.role, a.description
    FROM team_members tm LEFT JOIN agents a ON a.slug = tm.agent_slug
    WHERE tm.team_id = ? ORDER BY tm.position ASC
  `).all(id);
  return team;
}

export function listTeams() {
  return db.prepare('SELECT id FROM teams ORDER BY created_at DESC').all().map((r) => getTeam(r.id));
}

export function createTeam({ name, description = '', leader = 'ruxt', supervisor = null, members, sourceTeamId = null, legacyId = null } = {}) {
  // a team installed again from the same catalog/file replaces the earlier copy instead of piling up
  const source = sourceTeamId ? clip(sourceTeamId, 120) : null;
  if (source) {
    const existing = db.prepare('SELECT id FROM teams WHERE source_team_id = ?').get(source);
    if (existing) return updateTeam(existing.id, { name, description, leader, supervisor, members });
  }
  const cleanName = clip(name, 80).trim();
  if (!cleanName) throw new MissionError('Team name is required');
  if (!SLUG_RE.test(leader) || !agentRow(leader)) throw new MissionError(`Leader is not installed: ${leader}`);
  if (supervisor && (!SLUG_RE.test(supervisor) || !agentRow(supervisor))) throw new MissionError(`Supervisor is not installed: ${supervisor}`);
  const list = cleanMembers(members, leader);
  const id = randomUUID();
  db.transaction(() => {
    db.prepare('INSERT INTO teams (id, name, description, leader_slug, supervisor_slug, source_team_id, legacy_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, cleanName, clip(description, 500), leader, supervisor || null, source, legacyId ? clip(legacyId, 120) : null);
    writeMembers(id, list);
  })();
  return getTeam(id);
}

/**
 * Teams that used to live only in the browser (localStorage) move to the server once.
 * Agents that are not installed are dropped; a team left with nobody is skipped and reported.
 */
export function importLegacyTeams(list) {
  const imported = [], skipped = [];
  for (const t of (Array.isArray(list) ? list : []).slice(0, 50)) {
    const legacyId = clip(t?.id, 120);
    const title = clip(t?.title, 80).trim();
    try {
      if (!legacyId || !title) throw new MissionError('missing id or title');
      if (db.prepare('SELECT 1 FROM teams WHERE legacy_id = ?').get(legacyId)) { skipped.push({ id: legacyId, title, reason: 'already imported' }); continue; }
      const slugs = [...new Set((Array.isArray(t.agentSlugs) ? t.agentSlugs : []).map(String))].filter((s) => s !== 'ruxt' && SLUG_RE.test(s) && agentRow(s));
      if (!slugs.length) throw new MissionError('none of its specialists are installed');
      const team = createTeam({ name: title, description: t.description || '', members: slugs, legacyId, sourceTeamId: t.sourceTeamId || null });
      imported.push({ id: legacyId, teamId: team.id, title });
    } catch (err) {
      skipped.push({ id: legacyId, title, reason: err.message });
    }
  }
  return { imported, skipped };
}

export function updateTeam(id, patch = {}) {
  const team = getTeam(id);
  if (!team) throw new MissionError('Team not found', 404);
  const leader = patch.leader ?? team.leader_slug;
  const supervisor = patch.supervisor === undefined ? team.supervisor_slug : patch.supervisor;
  if (!SLUG_RE.test(leader) || !agentRow(leader)) throw new MissionError(`Leader is not installed: ${leader}`);
  if (supervisor && (!SLUG_RE.test(supervisor) || !agentRow(supervisor))) throw new MissionError(`Supervisor is not installed: ${supervisor}`);
  const name = patch.name === undefined ? team.name : clip(patch.name, 80).trim();
  if (!name) throw new MissionError('Team name is required');
  const members = patch.members === undefined
    ? team.members.map((m) => ({ slug: m.slug, role: m.team_role || '' }))
    : cleanMembers(patch.members, leader);
  if (patch.members === undefined && !members.some((m) => m.slug !== leader)) throw new MissionError('A team needs at least one member besides its leader');
  db.transaction(() => {
    db.prepare('UPDATE teams SET name = ?, description = ?, leader_slug = ?, supervisor_slug = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(name, patch.description === undefined ? team.description : clip(patch.description, 500), leader, supervisor || null, id);
    writeMembers(id, members);
  })();
  return getTeam(id);
}

export function deleteTeam(id) {
  const busy = db.prepare("SELECT COUNT(*) AS n FROM missions WHERE team_id = ? AND status NOT IN ('rejected','cancelled','done','plan_failed','needs_attention')").get(id).n;
  if (busy) throw new MissionError('This team has missions in progress. Cancel them first.', 409);
  db.transaction(() => {
    for (const m of db.prepare('SELECT id FROM missions WHERE team_id = ?').all(id)) deleteMissionRows(m.id);
    db.prepare('DELETE FROM team_messages WHERE team_id = ?').run(id);
    db.prepare('DELETE FROM project_drafts WHERE team_id = ?').run(id);
    db.prepare('DELETE FROM team_chats WHERE team_id = ?').run(id);
    db.prepare('DELETE FROM team_members WHERE team_id = ?').run(id);
    return db.prepare('DELETE FROM teams WHERE id = ?').run(id).changes;
  })();
  return true;
}

function deleteMissionRows(missionId) {
  for (const t of ['mission_events', 'mission_approvals', 'mission_steps', 'mission_chats']) db.prepare(`DELETE FROM ${t} WHERE mission_id = ?`).run(missionId);
  db.prepare('DELETE FROM missions WHERE id = ?').run(missionId);
}

// ───────────────────────── plan validation ─────────────────────────

/** Pulls the first JSON object out of a model answer (fences and chatter tolerated). */
export function extractJson(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch (_) { return null; } }
  }
  return null;
}

/**
 * Checks the leader's answer. Steps may only depend on EARLIER steps (so the plan is always a valid DAG) and
 * may only be given to the team (members + leader). Returns {ok, plan} or {ok:false, errors}.
 */
export function validatePlan(raw, allowedSlugs) {
  const errors = [];
  if (!raw || typeof raw !== 'object') return { ok: false, errors: ['The answer was not a JSON object.'] };

  if (raw.status === 'needs_clarification') {
    const questions = (Array.isArray(raw.questions) ? raw.questions : []).map((q) => clip(q, 300).trim()).filter(Boolean).slice(0, 5);
    return questions.length ? { ok: true, clarify: questions } : { ok: false, errors: ['needs_clarification without any questions.'] };
  }

  const steps = Array.isArray(raw.steps) ? raw.steps : [];
  if (steps.length < 1) errors.push('The plan has no steps.');
  if (steps.length > MAX_STEPS) errors.push(`The plan has ${steps.length} steps; the maximum is ${MAX_STEPS}.`);
  const allowed = new Set(allowedSlugs);
  const clean = steps.slice(0, MAX_STEPS).map((s, i) => {
    const title = clip(s?.title, 140).trim();
    if (!title) errors.push(`Step ${i}: missing title.`);
    const assignee = String(s?.assignee || '').trim();
    if (!allowed.has(assignee)) errors.push(`Step ${i}: assignee "${assignee}" is not on the team (${[...allowed].join(', ')}).`);
    const deps = Array.isArray(s?.dependsOn) ? s.dependsOn : [];
    for (const d of deps) if (!Number.isInteger(d) || d < 0 || d >= i) errors.push(`Step ${i}: dependsOn ${JSON.stringify(d)} must be the index of an EARLIER step.`);
    return {
      title, assignee,
      description: clip(s?.description, 1500).trim(),
      acceptance: clip(s?.acceptance, 600).trim(),
      requiresApproval: s?.requiresApproval === true,
      approvalReason: clip(s?.approvalReason, 300).trim(),
      dependsOn: [...new Set(deps.filter((d) => Number.isInteger(d) && d >= 0 && d < i))]
    };
  });
  if (errors.length) return { ok: false, errors };

  let sample = null;
  if (raw.sample && typeof raw.sample === 'object' && String(raw.sample.content || '').trim()) {
    sample = {
      title: clip(raw.sample.title, 120).trim() || 'Sample',
      format: raw.sample.format === 'html' ? 'html' : 'markdown',
      content: clip(raw.sample.content, SAMPLE_LIMIT)
    };
  }
  const strList = (v, n) => (Array.isArray(v) ? v : []).map((x) => clip(x, 300).trim()).filter(Boolean).slice(0, n);
  const minutes = Number(raw.estimate?.minutes);
  return {
    ok: true,
    plan: {
      summary: clip(raw.summary, 1200).trim(),
      steps: clean,
      risks: strList(raw.risks, 8),
      approvalsNeeded: strList(raw.approvalsNeeded, 8),
      estimateMinutes: Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : null,
      sample
    }
  };
}

// ───────────────────────── leader planner ─────────────────────────

function memberCapabilities(m) {
  const a = agentRow(m.slug);
  let skills = [];
  try { const man = JSON.parse(a?.manifest || '{}'); skills = [...(man.tags || []), ...(man.skills || [])].filter((x) => typeof x === 'string').slice(0, 12); } catch (_) {}
  return `- ${m.slug} (${a?.name || m.slug}): ${a?.role || m.role || 'specialist'}${m.team_role ? ` [team role: ${m.team_role}]` : ''}. ${clip(a?.description, 200)}${skills.length ? ` Skills: ${skills.join(', ')}.` : ''}`;
}

function plannerPrompts(team, mission, { feedback = '', previousPlan = null, errors = [] } = {}) {
  const leader = agentRow(team.leader_slug);
  const roster = team.members.filter((m) => m.slug !== team.leader_slug).map(memberCapabilities).join('\n');
  const system = [
    `You are ${leader?.name || 'the team leader'}, ${leader?.role || 'Team Leader'}. A user gave you a task. You manage a real team and plan the work; you do not do it yet.`,
    `TEAM MEMBERS (assign work ONLY to these slugs, or to yourself "${team.leader_slug}" for integration/summary steps):\n${roster}`,
    `Reply with ONE JSON object and nothing else.`,
    `If the goal is too vague to plan well, ask at most 5 short questions: {"status":"needs_clarification","questions":["..."]}.`,
    `Otherwise: {"status":"plan","summary":"what will be delivered and how","steps":[{"title":"","description":"what exactly to do","assignee":"<slug>","dependsOn":[<indexes of EARLIER steps only>],"acceptance":"how we know it is done","requiresApproval":false,"approvalReason":"set requiresApproval true ONLY for a step that does something real-world or hard to undo (publish, send, spend, delete, sign in, deploy) and say why"}],` +
      `"risks":["..."],"approvalsNeeded":["real-world actions the user must approve first, e.g. publishing, sending, spending, deleting, signing in"],"estimate":{"minutes":0},` +
      `"sample":{"title":"","format":"markdown|html","content":"a SHORT preview of the result (outline, mock-up or example) so the user can judge the direction before work starts"}}`,
    `Rules: 1-${MAX_STEPS} steps; use each member only where their skills fit; independent steps should not depend on each other so they can run in parallel; every step has a concrete acceptance check.`
  ].join('\n\n');

  const parts = [`USER GOAL:\n${mission.goal}`];
  if (mission.brief) parts.push(`PROJECT BRIEF (already agreed with the user in chat; plan from it and do not ask again):\n${mission.brief}`);
  if (mission.parent_mission_id) {
    const files = listWorkspace(mission.id).map((f) => `- ${f.path} (${f.bytes} bytes)`).join('\n') || '(none)';
    const earlier = db.prepare("SELECT goal, summary FROM missions WHERE workspace_id = ? OR id = ? ORDER BY created_at ASC").all(mission.workspace_id || mission.parent_mission_id, mission.workspace_id || mission.parent_mission_id)
      .filter((x) => x.goal !== mission.goal).map((x, i) => `${i + 1}. ${clip(x.goal, 300)}${x.summary ? ` -> ${clip(x.summary, 300)}` : ''}`).join('\n');
    parts.unshift([
      'THIS IS AN UPDATE to a project the team already finished. The finished files are in the shared workspace; the USER GOAL below is the change they now want.',
      `WHAT THE TEAM ALREADY DELIVERED:\n${earlier || '(see the files)'}`,
      `FILES IN THE WORKSPACE:\n${files}`,
      'Plan only the steps this change needs (often 1-3), use only the members whose skills fit, do not redo work that is already finished, and tell each step to change the existing files rather than start again.'
    ].join('\n\n'));
  }
  const answers = parseJson(mission.answers, null);
  if (answers && answers.length) parts.push(`USER ANSWERS TO YOUR QUESTIONS:\n${answers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join('\n')}`);
  if (previousPlan) parts.push(`YOUR PREVIOUS PLAN:\n${JSON.stringify(previousPlan)}`);
  if (feedback) parts.push(`THE USER ASKED FOR CHANGES:\n${feedback}\nRevise the plan accordingly.`);
  if (errors.length) parts.push(`YOUR LAST ANSWER WAS REJECTED. Fix these problems and answer again:\n- ${errors.join('\n- ')}`);
  return { system, user: parts.join('\n\n') };
}

async function callLeader(team, mission, ctx, settings, generate) {
  const cfg = await resolveSettings(settings);
  let provider = cfg.active_provider || 'antigravity';
  let model = cfg[`${provider}_model`] || (provider === 'antigravity' ? 'flash' : '');
  // Planning is reasoning work: with the router on, use the strongest connected LLM for it
  const route = pickProvider({ task: { title: 'plan strategy', agent_id: team.leader_slug }, settings: cfg });
  if (route) { provider = route.provider; model = route.model; }
  const leader = agentRow(team.leader_slug);
  const { system, user } = plannerPrompts(team, mission, ctx);
  const fn = generate || plannerOverride || (await import('./aiProvider.js')).generateAIResponse;
  const res = await fn({
    provider, model, systemPrompt: system, userMessage: user, history: [],
    settings: { ...cfg, temperature: 0.3 },
    conversationTitle: `Plan: ${mission.goal}`.slice(0, 80),
    agentSlug: team.leader_slug, agentName: leader?.name || 'Leader', agentRole: leader?.role || 'Team Leader'
  });
  return typeof res === 'string' ? res : (res?.content || '');
}

/** Asks the leader for a plan; up to 3 attempts, feeding validation errors back. Returns the validated result. */
async function leaderPlan(team, mission, { feedback, previousPlan }, settings, generate) {
  const allowed = [...new Set([...team.members.map((m) => m.slug), team.leader_slug])];
  let errors = [];
  for (let attempt = 1; attempt <= 3; attempt++) {
    const text = await callLeader(team, mission, { feedback, previousPlan, errors }, settings, generate);
    const verdict = validatePlan(extractJson(text), allowed);
    if (verdict.ok) return verdict;
    errors = verdict.errors;
    logEvent(mission.id, 'plan_rejected', 'system', `Plan attempt ${attempt} was invalid`, { errors });
  }
  throw new MissionError(`The leader could not produce a valid plan: ${errors.join(' ')}`, 502);
}

// ───────────────────────── missions ─────────────────────────

function setStatus(id, status, extra = {}) {
  db.prepare('UPDATE missions SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, extra.error || null, id);
}

function saveSample(missionId, revision, sample) {
  if (!sample) return null;
  try {
    const dir = missionDir(missionId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `plan-sample-v${revision}.${sample.format === 'html' ? 'html' : 'md'}`);
    fs.writeFileSync(file, sample.content, 'utf8');
    return file;
  } catch (_) { return null; }
}

function storePlan(mission, plan, revision) {
  const samplePath = saveSample(mission.id, revision, plan.sample);
  db.transaction(() => {
    db.prepare('DELETE FROM mission_steps WHERE mission_id = ?').run(mission.id);
    const ins = db.prepare('INSERT INTO mission_steps (id, mission_id, idx, title, description, assignee_slug, depends_on, acceptance, requires_approval, approval_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    plan.steps.forEach((s, i) => ins.run(randomUUID(), mission.id, i, s.title, s.description, s.assignee, JSON.stringify(s.dependsOn), s.acceptance, s.requiresApproval ? 1 : 0, s.approvalReason || null));
    db.prepare("UPDATE missions SET plan = ?, summary = ?, revision = ?, status = 'awaiting_plan_approval', error = NULL, questions = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run(JSON.stringify(plan), plan.summary, revision, mission.id);
    db.prepare("UPDATE mission_approvals SET status = 'superseded', resolved_at = CURRENT_TIMESTAMP WHERE mission_id = ? AND gate = 'plan' AND status = 'pending'").run(mission.id);
    db.prepare('INSERT INTO mission_approvals (id, mission_id, gate, status, revision, payload) VALUES (?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), mission.id, 'plan', 'pending', revision, JSON.stringify({ summary: plan.summary, steps: plan.steps, risks: plan.risks, approvalsNeeded: plan.approvalsNeeded, estimateMinutes: plan.estimateMinutes, sample: plan.sample, samplePath }));
  })();
  logEvent(mission.id, 'plan_ready', team_leader(mission), `Plan v${revision} is ready for your approval (${plan.steps.length} steps)`);
}

function team_leader(mission) {
  return db.prepare('SELECT leader_slug FROM teams WHERE id = ?').get(mission.team_id)?.leader_slug || 'leader';
}

async function runPlanning(missionId, { feedback = '', settings = {}, generate = null } = {}) {
  const mission = db.prepare('SELECT * FROM missions WHERE id = ?').get(missionId);
  const team = getTeam(mission.team_id);
  const previousPlan = parseJson(mission.plan, null);
  setStatus(missionId, 'planning');
  logEvent(missionId, 'planning', team.leader_slug, feedback ? 'Revising the plan from your feedback' : 'Leader is planning the work');
  try {
    const verdict = await leaderPlan(team, mission, { feedback, previousPlan }, settings, generate);
    if (verdict.clarify) {
      db.prepare("UPDATE missions SET status = 'clarifying', questions = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(JSON.stringify(verdict.clarify), missionId);
      logEvent(missionId, 'clarifying', team.leader_slug, 'Leader has questions before planning', { questions: verdict.clarify });
    } else {
      storePlan(mission, verdict.plan, (mission.revision || 0) + 1);
    }
  } catch (err) {
    // keep an earlier approved-or-pending plan usable on a failed revision; otherwise mark the mission failed
    if (previousPlan) setStatus(missionId, 'awaiting_plan_approval', { error: err.message });
    else setStatus(missionId, 'plan_failed', { error: err.message });
    logEvent(missionId, 'plan_failed', 'system', err.message);
  }
  return getMission(missionId);
}

export function getMission(id) {
  const m = db.prepare('SELECT * FROM missions WHERE id = ?').get(id);
  if (!m) return null;
  return {
    ...m,
    plan: parseJson(m.plan, null),
    questions: parseJson(m.questions, null),
    answers: parseJson(m.answers, null),
    steps: db.prepare('SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY idx ASC').all(id).map((s) => ({ ...s, depends_on: parseJson(s.depends_on, []) })),
    workspace: (() => { const files = listWorkspace(id); return { dir: workspaceDir(id), files, entry: siteEntry(files) }; })(),
    // v1, v2, v3 ...: the first mission and every update that worked on the same files
    versions: (() => {
      const root = m.workspace_id || m.id;
      return db.prepare('SELECT id, goal, status, created_at FROM missions WHERE id = ? OR workspace_id = ? ORDER BY created_at ASC, rowid ASC').all(root, root).map((v, i) => ({ ...v, version: i + 1 }));
    })(),
    pendingApprovals: db.prepare("SELECT * FROM mission_approvals WHERE mission_id = ? AND status = 'pending' ORDER BY created_at ASC, rowid ASC").all(id).map((a) => ({ ...a, payload: parseJson(a.payload, null) })),
    pendingApproval: (() => {
      const a = db.prepare("SELECT * FROM mission_approvals WHERE mission_id = ? AND status = 'pending' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id);
      return a ? { ...a, payload: parseJson(a.payload, null) } : null;
    })(),
    events: db.prepare('SELECT * FROM mission_events WHERE mission_id = ? ORDER BY id ASC').all(id).map((e) => ({ ...e, data: parseJson(e.data, null) }))
  };
}

export function listMissions({ teamId = null, status = null } = {}) {
  const where = [], args = [];
  if (teamId) { where.push('team_id = ?'); args.push(teamId); }
  if (status) { where.push('status = ?'); args.push(status); }
  return db.prepare(`SELECT id, team_id, goal, status, summary, revision, parent_mission_id, created_at, updated_at FROM missions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT 200`).all(...args);
}

/** The user's chat message to the team leader becomes a mission; the leader plans it. */
export async function createMission({ teamId, goal, brief = '', wait = true, settings = {}, generate = null } = {}) {
  const team = getTeam(teamId);
  if (!team) throw new MissionError('Team not found', 404);
  const text = clip(goal, 4000).trim();
  if (text.length < 3) throw new MissionError('Tell the team leader what you need (goal is empty).');
  const id = randomUUID();
  db.prepare("INSERT INTO missions (id, team_id, goal, status, brief) VALUES (?, ?, ?, 'planning', ?)").run(id, teamId, text, clip(brief, 6000).trim() || null);
  logEvent(id, 'created', 'user', text);
  const planning = runPlanning(id, { settings, generate });
  // from the chat the plan is shown when it is ready; the screen polls the mission meanwhile
  if (!wait) { planning.catch(() => {}); return getMission(id); }
  return planning;
}

/**
 * "Update this": a change request on a finished mission. It becomes a new mission that shares the files of the
 * one it updates; the leader plans only what the change needs, and the same approval gates apply.
 * Only one update at a time per set of files, so two missions never write the same files together.
 */
export async function createFollowUp(parentId, { change, settings = {}, generate = null } = {}) {
  const parent = requireMission(parentId, 'done');
  const text = clip(change, 4000).trim();
  if (text.length < 3) throw new MissionError('Tell the team what should change.');
  const root = parent.workspace_id || parent.id;
  const marks = TERMINAL.map(() => '?').join(',');
  const busy = db.prepare(`SELECT COUNT(*) AS n FROM missions WHERE (id = ? OR workspace_id = ?) AND status NOT IN (${marks})`).get(root, root, ...TERMINAL).n;
  if (busy) throw new MissionError('An update to this project is already in progress. Finish or cancel it first.', 409);
  if (!getTeam(parent.team_id)) throw new MissionError('The team of this project was removed.', 404);
  const id = randomUUID();
  db.prepare("INSERT INTO missions (id, team_id, goal, status, parent_mission_id, workspace_id) VALUES (?, ?, ?, 'planning', ?, ?)").run(id, parent.team_id, text, parent.id, root);
  logEvent(id, 'created', 'user', `Update to: ${clip(parent.goal, 200)}`);
  logEvent(parent.id, 'update_requested', 'user', `Update asked: ${clip(text, 300)}`, { missionId: id });
  return runPlanning(id, { settings, generate });
}

function requireMission(id, ...statuses) {
  const m = db.prepare('SELECT * FROM missions WHERE id = ?').get(id);
  if (!m) throw new MissionError('Mission not found', 404);
  if (statuses.length && !statuses.includes(m.status)) throw new MissionError(`Mission is "${m.status}"; this needs ${statuses.join(' or ')}.`, 409);
  return m;
}

/** The user answers the leader's questions; the leader plans again. */
export async function answerQuestions(missionId, answers, { settings = {}, generate = null } = {}) {
  const m = requireMission(missionId, 'clarifying');
  const questions = parseJson(m.questions, []);
  const list = Array.isArray(answers) ? answers : [];
  if (list.length < 1 || list.every((a) => !String(a ?? '').trim())) throw new MissionError('Please answer at least one question.');
  const pairs = questions.map((q, i) => ({ question: q, answer: clip(typeof list[i] === 'object' ? list[i]?.answer : list[i], 1000).trim() })).filter((p) => p.answer);
  db.prepare('UPDATE missions SET answers = ? WHERE id = ?').run(JSON.stringify(pairs), missionId);
  logEvent(missionId, 'answered', 'user', `Answered ${pairs.length} question(s)`);
  return runPlanning(missionId, { settings, generate });
}

/**
 * Gate 1. decision: "approve" | "revise" | "reject".
 *  - revise + feedback: leader re-plans; revise + steps: the user's own edited steps replace the plan (validated).
 */
export async function resolvePlanApproval(missionId, { decision, feedback = '', steps = null } = {}, { settings = {}, generate = null } = {}) {
  const m = requireMission(missionId, 'awaiting_plan_approval');
  const pending = db.prepare("SELECT * FROM mission_approvals WHERE mission_id = ? AND gate = 'plan' AND status = 'pending' ORDER BY rowid DESC LIMIT 1").get(missionId);
  if (!pending) throw new MissionError('No plan is waiting for approval.', 409);
  const note = clip(feedback, 2000).trim();

  if (decision === 'approve') {
    db.transaction(() => {
      db.prepare("UPDATE mission_approvals SET status = 'approved', feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?").run(note || null, pending.id);
      setStatus(missionId, 'approved');
    })();
    logEvent(missionId, 'plan_approved', 'user', `Plan v${m.revision} approved${note ? `: ${note}` : ''}`);
    return getMission(missionId);
  }

  if (decision === 'reject') {
    db.transaction(() => {
      db.prepare("UPDATE mission_approvals SET status = 'rejected', feedback = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ?").run(note || null, pending.id);
      setStatus(missionId, 'rejected');
    })();
    logEvent(missionId, 'plan_rejected_by_user', 'user', note || 'Plan rejected');
    return getMission(missionId);
  }

  if (decision === 'revise') {
    if ((m.revision || 0) >= MAX_REVISIONS) throw new MissionError(`This plan was revised ${MAX_REVISIONS} times already. Approve it or start a new mission.`, 409);
    if (Array.isArray(steps)) {
      const team = getTeam(m.team_id);
      const allowed = [...new Set([...team.members.map((x) => x.slug), team.leader_slug])];
      const old = parseJson(m.plan, {});
      const verdict = validatePlan({ ...old, steps, status: 'plan' }, allowed);
      if (!verdict.ok) throw new MissionError(`Edited steps are not valid: ${verdict.errors.join(' ')}`);
      db.prepare('UPDATE mission_approvals SET feedback = ? WHERE id = ?').run(note || 'edited by user', pending.id);
      logEvent(missionId, 'plan_edited', 'user', 'You edited the steps');
      storePlan(m, { ...verdict.plan, sample: verdict.plan.sample || old.sample || null }, (m.revision || 0) + 1);
      return getMission(missionId);
    }
    if (!note) throw new MissionError('Tell the leader what to change (feedback is empty).');
    db.prepare('UPDATE mission_approvals SET feedback = ? WHERE id = ?').run(note, pending.id); // stays pending until a new plan replaces it
    logEvent(missionId, 'revision_requested', 'user', note);
    return runPlanning(missionId, { feedback: note, settings, generate });
  }

  throw new MissionError('decision must be approve, revise or reject');
}

export function cancelMission(missionId) {
  const m = requireMission(missionId);
  if (['done', 'cancelled', 'rejected', 'needs_attention', 'plan_failed'].includes(m.status)) throw new MissionError(`Mission is already ${m.status}.`, 409);
  db.prepare("UPDATE mission_approvals SET status = 'cancelled', resolved_at = CURRENT_TIMESTAMP WHERE mission_id = ? AND status = 'pending'").run(missionId);
  setStatus(missionId, 'cancelled');
  logEvent(missionId, 'cancelled', 'user', 'Mission cancelled');
  return getMission(missionId);
}

export function deleteMission(missionId) {
  const m = requireMission(missionId);
  if (!['rejected', 'cancelled', 'done', 'plan_failed', 'needs_attention'].includes(m.status)) throw new MissionError('Cancel the mission before deleting it.', 409);
  db.transaction(() => deleteMissionRows(missionId))();
  return true;
}

export default { importLegacyTeams, createTeam, updateTeam, deleteTeam, getTeam, listTeams, createMission, createFollowUp, answerQuestions, resolvePlanApproval, cancelMission, deleteMission, getMission, listMissions };
