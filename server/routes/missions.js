import { Router } from 'express';
import {
  MissionError, listTeams, getTeam, createTeam, updateTeam, deleteTeam, importLegacyTeams,
  createMission, getMission, listMissions, answerQuestions, resolvePlanApproval, cancelMission, deleteMission
} from '../services/missionService.js';

import { startMission, pauseMission, resumeMission, resolveApproval } from '../services/missionRunner.js';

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
router.post('/missions/:id/cancel', wrap((req) => ({ mission: cancelMission(req.params.id) })));
router.delete('/missions/:id', wrap((req) => { deleteMission(req.params.id); return {}; }));

export default router;
