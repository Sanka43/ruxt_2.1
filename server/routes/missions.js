import { Router } from 'express';
import {
  MissionError, listTeams, getTeam, createTeam, updateTeam, deleteTeam, importLegacyTeams,
  createMission, createFollowUp, getMission, listMissions, answerQuestions, resolvePlanApproval, cancelMission, deleteMission
} from '../services/missionService.js';
import { missionAgents, agentChatHistory, chatWithAgent } from '../services/missionAgents.js';

import { startMission, pauseMission, resumeMission, resolveApproval, retryFailedSteps } from '../services/missionRunner.js';
import { resolveWorkspaceFile } from '../services/missionFiles.js';
import { teamBoard, teamFiles, attention } from '../services/teamHub.js';
import { getChat, postMessage, resetDraft, newChat, listChats } from '../services/teamChat.js';
import { llmStats } from '../services/llmStats.js';

// Team Action Flow API: teams, and missions the user gives to a team leader.
//   POST /api/teams-flow/missions            { teamId, goal }            -> leader plans (or asks questions)
//   POST /api/teams-flow/missions/:id/answers { answers: [...] }          -> leader plans again
//   POST /api/teams-flow/missions/:id/plan-approval { decision, feedback, steps? }   (Gate 1)
const router = Router();

const wrap = (fn) => async (req, res) => {
  try {
    res.json({ success: true, ...(await fn(req)) });
  } catch (err) {
    const status = err instanceof MissionError ? err.status : 500;
    res.status(status).json({ success: false, error: err.message });
  }
};

// ── teams ──
router.get('/teams', wrap(() => ({ teams: listTeams() })));
router.get('/teams/:id', wrap((req) => {
  const team = getTeam(req.params.id);
  if (!team) throw new MissionError('Team not found', 404);
  return { team };
}));
// The chat with the team leader: shape the project idea, then start (the plan approval gate comes after)
router.get('/teams/:id/chat', wrap((req) => getChat(req.params.id, req.query?.chat || null)));
router.post('/teams/:id/chat', wrap((req) => postMessage(req.params.id, { message: req.body?.message, action: req.body?.action, chatId: req.body?.chatId || null, missionId: req.body?.missionId || null, attachments: req.body?.attachments })));
router.post('/teams/:id/chat/reset', wrap((req) => resetDraft(req.params.id, req.body?.chatId || null)));
router.get('/teams/:id/chats', wrap((req) => listChats(req.params.id)));
router.post('/teams/:id/chats', wrap((req) => newChat(req.params.id)));
router.get('/attention', wrap(() => attention()));
router.get('/llm-stats', wrap(() => llmStats()));
router.get('/teams/:id/board', wrap((req) => teamBoard(req.params.id)));
router.get('/teams/:id/files', wrap((req) => teamFiles(req.params.id)));
router.post('/teams/import-legacy', wrap((req) => importLegacyTeams(req.body?.teams)));
router.post('/teams', wrap((req) => ({ team: createTeam(req.body || {}) })));
router.put('/teams/:id', wrap((req) => ({ team: updateTeam(req.params.id, req.body || {}) })));
router.delete('/teams/:id', wrap((req) => { deleteTeam(req.params.id); return {}; }));

// ── missions ──
router.get('/missions', wrap((req) => ({ missions: listMissions({ teamId: req.query.teamId || null, status: req.query.status || null }) })));
router.get('/missions/:id', wrap((req) => {
  const mission = getMission(req.params.id);
  if (!mission) throw new MissionError('Mission not found', 404);
  return { mission };
}));
router.post('/missions', wrap(async (req) => ({ mission: await createMission({ teamId: req.body?.teamId, goal: req.body?.goal }) })));
// "Update this": a change request on a finished mission (a new mission that shares its files)
router.post('/missions/:id/follow-up', wrap(async (req) => ({ mission: await createFollowUp(req.params.id, { change: req.body?.change }) })));
// What each teammate is doing, and a chat with one teammate about their own work
router.get('/missions/:id/agents', wrap((req) => missionAgents(req.params.id)));
router.get('/missions/:id/agents/:slug/chat', wrap((req) => agentChatHistory(req.params.id, req.params.slug)));
router.post('/missions/:id/agents/:slug/chat', wrap((req) => chatWithAgent(req.params.id, req.params.slug, req.body?.message)));
router.post('/missions/:id/answers', wrap(async (req) => ({ mission: await answerQuestions(req.params.id, req.body?.answers) })));
router.post('/missions/:id/plan-approval', wrap(async (req) => ({ mission: await resolvePlanApproval(req.params.id, req.body || {}) })));
// ── running the approved plan ──
router.post('/missions/:id/start', wrap(async (req) => ({ mission: await startMission(req.params.id) })));
router.post('/missions/:id/pause', wrap((req) => ({ mission: pauseMission(req.params.id) })));
router.post('/missions/:id/resume', wrap(async (req) => ({ mission: await resumeMission(req.params.id) })));
// Gates while the team works. Body by approval type:
//   action    (Gate 2) { decision: 'approve'|'reject', feedback }
//   review    (escalated review) { decision: 'accept'|'retry'|'skip', feedback }
//   milestone (Gate 3) { decision: 'approve'|'revise'|'reject', feedback, stepIdxs? }
router.post('/missions/:id/approvals/:approvalId', wrap(async (req) => ({ mission: await resolveApproval(req.params.id, req.params.approvalId, req.body || {}) })));
router.post('/missions/:id/retry', wrap(async (req) => ({ mission: await retryFailedSteps(req.params.id, { note: req.body?.note }) })));

// The files the team made (the website lives in site/). They are agent-written, so they are served
// in a sandbox: scripts may run, but the page cannot touch this app or its API.
//
// index.js also mounts this BEFORE the request guard: a page in the sandbox has an opaque origin, so its
// own stylesheet and scripts look "cross-site" to the guard. Only these read-only files get that exception,
// and the Host must still be loopback (no DNS rebinding).
export function serveWorkspaceFile(req, res) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (!['localhost', '127.0.0.1', '[::1]'].includes(name)) return res.status(403).type('text/plain').send('Forbidden: invalid host');
  if (!getMission(req.params.id)) return res.status(404).type('text/plain').send('Mission not found');
  const file = resolveWorkspaceFile(req.params.id, req.params[0]);
  if (!file) return res.status(404).type('text/plain').send('File not found');
  res.set({
    'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups allow-modals',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store'
  });
  res.sendFile(file);
}
router.get('/missions/:id/workspace/*', serveWorkspaceFile);
router.post('/missions/:id/cancel', wrap((req) => ({ mission: cancelMission(req.params.id) })));
router.delete('/missions/:id', wrap((req) => { deleteMission(req.params.id); return {}; }));

export default router;
