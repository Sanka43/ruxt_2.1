import db from '../db.js';
import { listWorkspace, siteEntry } from './missionFiles.js';
import { getTeam, MissionError } from './missionService.js';

// Read-only views over a team's missions, for the My teams screen.

const HIDDEN = ['cancelled', 'rejected', 'plan_failed'];

/** Every step of the team's live missions, with the mission it belongs to (the Board tab groups them). */
export function teamBoard(teamId) {
  if (!getTeam(teamId)) throw new MissionError('Team not found', 404);
  const marks = HIDDEN.map(() => '?').join(',');
  const cards = db.prepare(`
    SELECT s.id, s.mission_id, s.idx, s.title, s.assignee_slug, s.status, s.review_score, s.error,
           m.goal AS mission_goal, m.status AS mission_status
    FROM mission_steps s JOIN missions m ON m.id = s.mission_id
    WHERE m.team_id = ? AND m.status NOT IN (${marks})
    ORDER BY m.created_at DESC, s.idx ASC LIMIT 400`).all(teamId, ...HIDDEN);
  return { cards };
}

/** The files the team made, per mission, newest mission first. */
export function teamFiles(teamId) {
  if (!getTeam(teamId)) throw new MissionError('Team not found', 404);
  const missions = db.prepare('SELECT id, goal, status, created_at FROM missions WHERE team_id = ? ORDER BY created_at DESC LIMIT 100').all(teamId);
  const out = [];
  for (const m of missions) {
    const files = listWorkspace(m.id);
    if (files.length) out.push({ missionId: m.id, goal: m.goal, status: m.status, entry: siteEntry(files), files });
  }
  return { missions: out };
}

/** What each team is waiting on the user for. One entry per team that needs the user. */
export function attention() {
  const waiting = db.prepare(`
    SELECT m.id, m.team_id, m.goal, m.status, t.name AS team_name,
           (SELECT COUNT(*) FROM mission_approvals a WHERE a.mission_id = m.id AND a.status = 'pending') AS pending
    FROM missions m JOIN teams t ON t.id = m.team_id
    WHERE m.status IN ('clarifying', 'awaiting_plan_approval', 'awaiting_action_approval', 'awaiting_milestone')
    ORDER BY m.updated_at DESC LIMIT 100`).all();
  const items = waiting.map((m) => ({ missionId: m.id, teamId: m.team_id, teamName: m.team_name, goal: m.goal, status: m.status }));
  const perTeam = {};
  for (const it of items) perTeam[it.teamId] = (perTeam[it.teamId] || 0) + 1;
  const working = db.prepare("SELECT team_id, COUNT(*) AS n FROM missions WHERE status IN ('planning', 'running') GROUP BY team_id").all();
  return { items, total: items.length, perTeam, working: Object.fromEntries(working.map((w) => [w.team_id, w.n])) };
}
