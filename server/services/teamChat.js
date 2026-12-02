import { randomUUID } from 'crypto';
import db from '../db.js';
import { MissionError, getTeam, getMission, createMission, createFollowUp, extractJson, listMissions } from './missionService.js';
import { resolveSettings } from './stepRunner.js';
import { buildFacts } from './missionAgents.js';
import {
  AREAS, MAX_TURNS, MAX_OPTIONS, emptyCoverage, mergeCoverage, coverageStatus, cleanOptions, briefText, DELEGATE_LABEL, READY_OPTIONS
} from './briefCoverage.js';

/**
 * The team chat: the user talks to the team leader to shape a project idea until it is complete,
 * then the leader offers to start. Starting hands the agreed brief to the normal planner; the plan
 * approval gate and everything after it are unchanged.
 *
 * The LLM only talks and reports what it learned. The server decides when the idea is complete
 * (briefCoverage.js) and only the server creates the buttons that DO something (start, change the brief).
 */

const clip = (s, n) => String(s ?? '').slice(0, n);
const parse = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch (_) { return fb; } };
const MESSAGE_LIMIT = 2000;
const CONTEXT_MESSAGES = 24;

let generatorOverride = null;
/** Tests only: replace the model call. */
export function setTeamChatGenerator(fn) { generatorOverride = fn; }

const agentRow = (slug) => db.prepare('SELECT name, slug, role, description FROM agents WHERE slug = ?').get(slug);
const busy = new Set(); // one leader answer at a time per team

// ───────────────────────── storage ─────────────────────────

/**
 * A team can have many chats. Every function below works on one chat (chatId). Without a chatId it
 * means the most recently used chat; the first one adopts messages saved before chats existed.
 */
function resolveChat(teamId, chatId) {
  if (chatId) {
    const row = db.prepare('SELECT id FROM team_chats WHERE id = ? AND team_id = ?').get(String(chatId), teamId);
    if (!row) throw new MissionError('Chat not found', 404);
    return row.id;
  }
  const latest = db.prepare('SELECT id FROM team_chats WHERE team_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(teamId);
  if (latest) return latest.id;
  const id = randomUUID();
  db.transaction(() => {
    db.prepare('INSERT INTO team_chats (id, team_id) VALUES (?, ?)').run(id, teamId);
    db.prepare('UPDATE team_messages SET chat_id = ? WHERE team_id = ? AND chat_id IS NULL').run(id, teamId);
    db.prepare('UPDATE project_drafts SET chat_id = ? WHERE team_id = ? AND chat_id IS NULL').run(id, teamId);
  })();
  return id;
}

function activeDraft(chatId) {
  const row = db.prepare("SELECT * FROM project_drafts WHERE chat_id = ? AND status IN ('talking','ready') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(chatId);
  return row ? { ...row, coverage: mergeCoverage(null, parse(row.coverage, {})) } : null;
}

function newDraft(teamId, chatId) {
  const id = randomUUID();
  db.prepare("INSERT INTO project_drafts (id, team_id, chat_id, status, coverage, turns) VALUES (?, ?, ?, 'talking', ?, 0)").run(id, teamId, chatId, JSON.stringify(emptyCoverage()));
  return activeDraft(chatId);
}

function addMessage(teamId, chatId, role, content, { card = null, options = null, multi = false, agent = null } = {}) {
  db.prepare('INSERT INTO team_messages (team_id, chat_id, role, content, card, options, multi, agent_slug) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(teamId, chatId, role, clip(content, 6000), card ? JSON.stringify(card) : null, options && options.length ? JSON.stringify(options) : null, multi ? 1 : 0, agent);
  db.prepare('UPDATE team_chats SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(chatId);
}

const shapeDraft = (d) => (d ? { id: d.id, status: d.status, turns: d.turns, coverage: d.coverage, ...coverageStatus(d.coverage, d.turns) } : null);

export function getChat(teamId, chatId = null) {
  const team = getTeam(teamId);
  if (!team) throw new MissionError('Team not found', 404);
  const chat = resolveChat(teamId, chatId);
  const leader = agentRow(team.leader_slug);
  const messages = db.prepare('SELECT id, role, content, card, options, multi, agent_slug, created_at FROM team_messages WHERE chat_id = ? ORDER BY id DESC LIMIT 200').all(chat).reverse()
    .map((m) => ({ id: m.id, role: m.role, content: m.content, card: parse(m.card, null), options: parse(m.options, []), multi: !!m.multi, agent: m.agent_slug || null, created_at: m.created_at }));
  const members = team.members.map((m) => { const a = agentRow(m.slug); return { slug: m.slug, name: a?.name || m.slug, role: a?.role || m.role || '', description: clip(a?.description, 120), leader: m.slug === team.leader_slug }; });
  return { chatId: chat, members, leader: { slug: team.leader_slug, name: leader?.name || 'Leader', role: leader?.role || 'Team Leader' }, messages, draft: shapeDraft(activeDraft(chat)) };
}

/** Forget the idea being shaped in this chat and start over. Finished and running missions are not touched. */
export function resetDraft(teamId, chatId = null) {
  if (!getTeam(teamId)) throw new MissionError('Team not found', 404);
  const chat = resolveChat(teamId, chatId);
  db.prepare("UPDATE project_drafts SET status = 'dropped', updated_at = CURRENT_TIMESTAMP WHERE chat_id = ? AND status IN ('talking','ready')").run(chat);
  addMessage(teamId, chat, 'system', 'Started over. Tell the leader about a new project.');
  return getChat(teamId, chat);
}

/** A fresh, empty chat. If the latest chat is still empty it is reused, so "New chat" cannot pile up blanks. */
export function newChat(teamId) {
  if (!getTeam(teamId)) throw new MissionError('Team not found', 404);
  const latest = db.prepare('SELECT id FROM team_chats WHERE team_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1').get(teamId);
  if (latest && !db.prepare('SELECT 1 FROM team_messages WHERE chat_id = ? LIMIT 1').get(latest.id)) return getChat(teamId, latest.id);
  resolveChat(teamId, null); // adopt any older messages into the first chat before adding another
  const id = randomUUID();
  db.prepare('INSERT INTO team_chats (id, team_id) VALUES (?, ?)').run(id, teamId);
  return getChat(teamId, id);
}

/** The team's past chats, newest first, for the history list. Empty chats are left out. */
export function listChats(teamId) {
  if (!getTeam(teamId)) throw new MissionError('Team not found', 404);
  resolveChat(teamId, null);
  const rows = db.prepare('SELECT id, created_at, updated_at FROM team_chats WHERE team_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 100').all(teamId);
  const out = [];
  for (const c of rows) {
    const count = db.prepare("SELECT COUNT(*) AS n FROM team_messages WHERE chat_id = ? AND role IN ('user','leader')").get(c.id).n;
    if (!count) continue;
    const first = db.prepare("SELECT content FROM team_messages WHERE chat_id = ? AND role = 'user' ORDER BY id LIMIT 1").get(c.id)?.content;
    const draft = db.prepare("SELECT coverage, status, mission_id FROM project_drafts WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(c.id);
    const goal = draft ? mergeCoverage(null, parse(draft.coverage, {})).goal?.value : '';
    const mission = draft?.mission_id ? db.prepare('SELECT goal, status FROM missions WHERE id = ?').get(draft.mission_id) : null;
    out.push({
      id: c.id, title: clip(mission?.goal || goal || first || 'New chat', 70), messages: count, updated_at: c.updated_at,
      state: mission ? 'started' : draft?.status === 'ready' ? 'ready' : 'talking', missionStatus: mission?.status || null
    });
  }
  return { chats: out };
}

// ───────────────────────── the leader's side of the conversation ─────────────────────────

function roster(team) {
  return team.members.filter((m) => m.slug !== team.leader_slug).map((m) => {
    const a = agentRow(m.slug);
    return `- ${a?.name || m.slug}: ${a?.role || m.role || 'specialist'}`;
  }).join('\n');
}

function systemPrompt(team) {
  const leader = agentRow(team.leader_slug);
  return [
    `You are ${leader?.name || 'the team leader'}, ${leader?.role || 'Team Leader'}. You are chatting with the user to understand a project fully BEFORE your team starts. You do not plan steps yet; you only talk.`,
    `YOUR TEAM:\n${roster(team) || '(just you)'}`,
    'RULES:',
    '- Reply in the language and style the user writes in (Sinhala, Singlish or English). Keep replies short.',
    '- Ask ONE short question per message: the most useful thing still missing. Never repeat a question the user already answered. Do not ask about things your team can decide.',
    '- Offer 2-5 short answer options that fit YOUR question (each under 60 characters, in the user\'s language). Set "multi": true only when several can be picked together (for example features).',
    '- If the user tells you to decide ("leader decide karanna", "you choose"), pick a sensible default, record it as "assumed" with your choice, and move on.',
    `- Keep "coverage" up to date. Areas: ${AREAS.join(', ')}. State is one of known (the user said it), assumed (you chose it), unknown, or na (does not apply, for example style for a data script). A known or assumed area needs a short value.`,
    `- When goal, deliverables, features, audience, tech and success are ALL known or assumed, ask nothing more: summarise the project in 3-5 short lines and ask whether to start.`,
    '- Never say work has started. Nothing starts until the user presses the start button.',
    '- If the user asks for a change to a project the team already finished, do not run the idea questions: confirm the change in one line and let the update button appear.',
    'Answer with ONE JSON object and nothing else: {"reply":"...","coverage":{"goal":{"state":"known","value":"..."}},"options":["..."],"multi":false}. Include in "coverage" every area that changed.'
  ].join('\n');
}

function transcript(chatId, pending) {
  const lastCard = db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM team_messages WHERE chat_id = ? AND role = 'card'").get(chatId).id;
  const rows = db.prepare("SELECT role, content FROM team_messages WHERE chat_id = ? AND id > ? AND agent_slug IS NULL AND role IN ('user','leader') ORDER BY id DESC LIMIT ?").all(chatId, lastCard, CONTEXT_MESSAGES).reverse();
  const lines = rows.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`);
  if (pending) lines.push(`User: ${pending}`);
  return lines.join('\n');
}

const finishedProjects = (teamId) => listMissions({ teamId, status: 'done' }).slice(0, 5);

async function askLeader(team, chatId, draft, userText, hint, { settings, generate }) {
  const finished = finishedProjects(team.id).map((m, i) => `${i + 1}. ${clip(m.goal, 120)}`).join('\n');
  const user = [
    finished ? `PROJECTS THIS TEAM ALREADY FINISHED (numbered). If the user wants a CHANGE to one of these (not a brand new project), add "update":{"project":"<its number>","change":"<the change, one clear sentence>"} to your JSON and ask whether to update it:\n${finished}\n` : '',
    `WHAT WE KNOW SO FAR:\n${JSON.stringify(draft.coverage)}`,
    `YOUR TURN NUMBER: ${draft.turns + 1} (after ${MAX_TURNS} turns wrap up and offer to start with what you have).`,
    hint ? `NOTE: ${hint}` : '',
    `CONVERSATION:\n${transcript(chatId, userText)}`
  ].filter(Boolean).join('\n\n');

  const cfg = await resolveSettings(settings);
  const provider = cfg.active_provider || 'antigravity';
  const model = cfg[`${provider}_model`] || (provider === 'antigravity' ? 'flash' : '');
  const leader = agentRow(team.leader_slug);
  const fn = generate || generatorOverride || (await import('./aiProvider.js')).generateAIResponse;
  const res = await fn({
    provider, model, systemPrompt: systemPrompt(team), userMessage: user, history: [],
    settings: { ...cfg, temperature: 0.4 },
    conversationTitle: `Team chat: ${team.name}`.slice(0, 80),
    agentSlug: team.leader_slug, agentName: leader?.name || 'Leader', agentRole: leader?.role || 'Team Leader'
  });
  return typeof res === 'string' ? res : (res?.content || '');
}

/** The leader's answer as safe data. If it is not the JSON we asked for, its words are still shown and nothing else changes. */
export function readLeaderAnswer(text) {
  const raw = String(text || '').trim();
  const json = extractJson(raw);
  if (json && typeof json.reply === 'string' && json.reply.trim()) {
    const u = json.update && typeof json.update === 'object' ? { project: Number.parseInt(json.update.project, 10), change: clip(json.update.change, 1000).trim() } : null;
    return { reply: clip(json.reply, 4000).trim(), coverage: json.coverage, options: cleanOptions(json.options), multi: json.multi === true, update: u && u.project > 0 && u.change.length >= 3 ? u : null };
  }
  const plain = raw.replace(/```(?:json)?/gi, '').trim();
  return { reply: clip(plain, 4000), coverage: null, options: [], multi: false };
}

// ───────────────────────── the user's side ─────────────────────────

/**
 * message: free text, or a chip label. action: 'reply' (default), 'revise_brief' or 'start_plan'.
 * start_plan is allowed only when the idea is complete (decided here, not by the model).
 */
export async function postMessage(teamId, { message = '', action = 'reply', chatId = null, missionId = null, attachments = [] } = {}, { settings = {}, generate = null } = {}) {
  const team = getTeam(teamId);
  if (!team) throw new MissionError('Team not found', 404);
  if (!['reply', 'revise_brief', 'start_plan', 'follow_up'].includes(action)) throw new MissionError('Unknown action.');
  const chat = resolveChat(teamId, chatId);
  if (busy.has(chat)) throw new MissionError('The leader is still answering. Wait a moment.', 409);
  busy.add(chat);
  try {
    if (action === 'start_plan') return await startFromDraft(team, chat, message, { settings, generate });
    if (action === 'follow_up') return await startUpdate(team, chat, missionId, message, { settings, generate });

    const text = action === 'revise_brief' ? 'Plan eka wenas karanna oni.' : clip(message, MESSAGE_LIMIT).trim();
    const files = cleanAttachments(attachments);
    if (!text && !files.length) throw new MissionError('Write a message first.');
    const mentioned = action === 'reply' ? findMention(team, text) : null;
    if (mentioned) return await talkToTeammate(team, chat, mentioned, text, files, { settings, generate });
    let draft = activeDraft(chat) || newDraft(teamId, chat);
    const hint = action === 'revise_brief' ? 'The user wants to change something in the project brief. Ask which part, with the area names as options.' : '';

    const answer = readLeaderAnswer(await askLeader(team, chat, draft, withFiles(text, files), hint, { settings, generate }));
    if (!answer.reply) throw new MissionError('The leader did not answer. Try again.', 502);

    const coverage = mergeCoverage(draft.coverage, answer.coverage);
    const turns = draft.turns + 1;
    const status = coverageStatus(coverage, turns);
    let options = answer.options;
    let multi = answer.multi;
    // the leader may say a message is a change to a finished project: the server checks it and makes the update button
    const target = answer.update ? finishedProjects(teamId)[answer.update.project - 1] : null;
    if (target) {
      options = [{ label: 'Yes, update karamu', action: 'follow_up', missionId: target.id, change: answer.update.change }, { label: 'Naha, aluth project ekak', action: 'reply' }];
      multi = false;
    } else if (status.ready) { options = READY_OPTIONS; multi = false; }
    else if (!multi && options.length && !options.some((o) => o.label.toLowerCase() === DELEGATE_LABEL.toLowerCase())) options = [...options.slice(0, MAX_OPTIONS), { label: DELEGATE_LABEL, action: 'reply' }];

    db.transaction(() => {
      addMessage(teamId, chat, 'user', shownText(text, files));
      addMessage(teamId, chat, 'leader', answer.reply, { options, multi });
      db.prepare('UPDATE project_drafts SET coverage = ?, turns = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(JSON.stringify(coverage), turns, status.ready ? 'ready' : 'talking', draft.id);
    })();
    return getChat(teamId, chat);
  } finally {
    busy.delete(chat);
  }
}

async function startFromDraft(team, chat, label, { settings, generate }) {
  const draft = activeDraft(chat);
  if (!draft) {
    // pressed twice: the first press already started it, so show where things stand instead of an error
    const last = db.prepare('SELECT role FROM team_messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chat);
    if (last?.role === 'card') return getChat(team.id, chat);
    throw new MissionError('There is no project idea to start yet. Tell the leader what you need first.', 409);
  }
  const status = coverageStatus(draft.coverage, draft.turns);
  if (draft.status !== 'ready' || !status.ready) throw new MissionError(`The idea is not complete yet (still missing: ${status.missing.join(', ')}). Keep talking with the leader.`, 409);

  const goal = clip(draft.coverage.goal?.value, 300) || clip(db.prepare("SELECT content FROM team_messages WHERE chat_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1").get(chat)?.content, 300);
  const mission = await createMission({ teamId: team.id, goal, brief: briefText(draft.coverage), wait: false, settings, generate });
  db.transaction(() => {
    addMessage(team.id, chat, 'user', clip(label, 80) || READY_OPTIONS[0].label);
    addMessage(team.id, chat, 'leader', 'Hari, plan eka hadanawa. Hadala iwara unama meke pennanawa. Approve karanna kalin balanna.');
    addMessage(team.id, chat, 'card', '', { card: { type: 'mission', missionId: mission.id } });
    db.prepare("UPDATE project_drafts SET status = 'started', mission_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(mission.id, draft.id);
  })();
  return getChat(team.id, chat);
}

/** An update to a finished project, asked for inside the chat: a follow-up mission that shares the files. */
async function startUpdate(team, chat, missionId, change, { settings, generate }) {
  const parent = db.prepare('SELECT id, team_id FROM missions WHERE id = ?').get(String(missionId || ''));
  if (!parent || parent.team_id !== team.id) throw new MissionError('That project was not found in this team.', 404);
  const text = clip(change, 4000).trim();
  const mission = await createFollowUp(parent.id, { change: text, settings, generate });
  db.transaction(() => {
    addMessage(team.id, chat, 'user', text);
    addMessage(team.id, chat, 'leader', 'Hari, me wenas kama plan karanawa. Plan eka hadala iwara unama approve karanna kalin balanna.');
    addMessage(team.id, chat, 'card', '', { card: { type: 'mission', missionId: mission.id } });
  })();
  return getChat(team.id, chat);
}


// ───────────────────────── talking to one teammate (@mention) ─────────────────────────

const FILE_LIMIT = 12000;
/** Text files the user attached: only plain text is accepted, a few, each clipped. */
function cleanAttachments(list) {
  return (Array.isArray(list) ? list : []).slice(0, 3)
    .map((f) => ({ name: clip(f?.name, 80).replace(/[\r\n]/g, ' '), text: clip(f?.text, FILE_LIMIT) }))
    .filter((f) => f.name && f.text.trim());
}
const withFiles = (text, files) => [text, ...files.map((f) => `[Attached file ${f.name}]\n${f.text}`)].filter(Boolean).join('\n\n');
const shownText = (text, files) => [text, ...files.map((f) => `📎 ${f.name}`)].filter(Boolean).join('\n');

/** The teammate named with @ in the message (full name, first name or slug), or null. The leader is not a teammate here. */
export function findMention(team, text) {
  const t = String(text || '').toLowerCase();
  if (!t.includes('@')) return null;
  let best = null;
  for (const m of team.members) {
    if (m.slug === team.leader_slug) continue;
    const a = agentRow(m.slug);
    const names = [a?.name, a?.name?.split(' ')[0], m.slug].filter(Boolean).map((n) => n.toLowerCase());
    for (const n of names) {
      const at = t.indexOf(`@${n}`);
      const end = at + n.length + 1;
      if (at >= 0 && !/[a-z0-9]/.test(t[end] || ' ') && (!best || at < best.at || (at === best.at && n.length > best.len))) best = { slug: m.slug, at, len: n.length };
    }
  }
  return best ? best.slug : null;
}

function teammateFacts(team, slug) {
  const missions = listMissions({ teamId: team.id }).slice(0, 8);
  const list = missions.map((m) => `- ${clip(m.goal, 100)} (${m.status})`).join('\n');
  let facts = '';
  for (const m of missions) {
    const full = getMission(m.id);
    if (full && full.steps.some((s) => s.assignee_slug === slug)) { facts = buildFacts(full, slug); break; }
  }
  return [`THE TEAM'S PROJECTS:\n${list || '(none yet)'}`, facts ? `THE LATEST PROJECT YOU WORKED ON:\n${facts}` : 'You have not worked on any of this team\'s projects yet.'].join('\n\n');
}

async function talkToTeammate(team, chat, slug, text, files, { settings, generate }) {
  const a = agentRow(slug);
  const prior = db.prepare("SELECT role, content FROM team_messages WHERE chat_id = ? AND agent_slug = ? ORDER BY id DESC LIMIT 12").all(chat, slug).reverse();
  const convo = prior.length ? `CONVERSATION SO FAR:\n${prior.map((m) => `${m.role === 'user' ? 'User' : 'You'}: ${m.content}`).join('\n')}\n\n` : '';
  const system = [
    `You are ${a?.name || slug}, ${a?.role || 'a specialist'}. ${clip(a?.description, 300)}`,
    `You are a member of a team led by ${agentRow(team.leader_slug)?.name || 'the leader'}. The user is talking to you directly in the team chat.`,
    'Answer in the language and style the user writes in (Sinhala, Singlish or English). Keep it short and concrete.',
    'Use ONLY the facts below for anything about the projects. If something is not in the facts, say you do not know. In this chat you cannot run commands, open files or change anything, so never say you did. Refer to files by their workspace name only; never write links or disk paths. If the user wants the work changed or a new project started, tell them to write it to the leader without @.',
    teammateFacts(team, slug)
  ].join('\n\n');
  const cfg = await resolveSettings(settings);
  const provider = cfg.active_provider || 'antigravity';
  const model = cfg[`${provider}_model`] || (provider === 'antigravity' ? 'flash' : '');
  const fn = generate || generatorOverride || (await import('./aiProvider.js')).generateAIResponse;
  const res = await fn({
    provider, model, systemPrompt: system, userMessage: `${convo}User: ${withFiles(text, files)}`, history: [],
    settings: { ...cfg, temperature: 0.3 },
    conversationTitle: `Team chat with ${a?.name || slug}`.slice(0, 80),
    agentSlug: slug, agentName: a?.name || slug, agentRole: a?.role || ''
  });
  const reply = clip(typeof res === 'string' ? res : (res?.content || ''), 6000).trim();
  if (!reply) throw new MissionError('The teammate did not answer. Try again.', 502);
  db.transaction(() => {
    addMessage(team.id, chat, 'user', shownText(text, files), { agent: slug });
    addMessage(team.id, chat, 'agent', reply, { agent: slug });
  })();
  return getChat(team.id, chat);
}
