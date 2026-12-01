import { Router } from 'express';
import {
  listPendingApprovals,
  resolveApproval,
  listGrants,
  revokeTool,
  authorizeTool,
  auditToolCall
} from '../services/agentTools.js';
import { isRelayToken } from '../services/hostRelay.js';

const router = Router();

// Tool calls waiting for the user's yes/no (shown as a prompt in the app)
router.get('/', (_req, res) => {
  res.json({ success: true, pending: listPendingApprovals() });
});

// A built-in MCP server that an AI host launched asks here before running a tool. Fails closed.
router.post('/relay', async (req, res) => {
  const { token, agentSlug, tool, args } = req.body || {};
  if (!isRelayToken(token)) return res.status(403).json({ success: false, error: 'bad token' });
  if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(String(agentSlug || '')) || typeof tool !== 'string' || !tool) {
    return res.status(400).json({ success: false, error: 'agentSlug and tool are required' });
  }
  const started = Date.now();
  const { approved, policy } = await authorizeTool(agentSlug, tool, args && typeof args === 'object' ? args : {});
  if (policy !== 'never') auditToolCall(agentSlug, tool, args || {}, { status: approved ? 'approved-via-relay' : 'denied', policy, ms: Date.now() - started });
  res.json({ success: true, approved });
});

router.post('/:id', (req, res) => {
  const result = resolveApproval(req.params.id, req.body?.decision);
  res.status(result.success ? 200 : result.error === 'No such approval is pending' ? 404 : 400).json(result);
});

// Tools the user chose to stop being asked about ("first-use" approvals)
router.get('/grants/list', (_req, res) => {
  res.json({ success: true, grants: listGrants() });
});

router.delete('/grants/:agentSlug/:tool', (req, res) => {
  const removed = revokeTool(req.params.agentSlug, req.params.tool);
  res.status(removed ? 200 : 404).json({ success: removed });
});

export default router;
