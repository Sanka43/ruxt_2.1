import { Router } from 'express';
import { mcpClientManager } from '../services/mcpClientManager.js';
import { isRelayToken } from '../services/hostRelay.js';

// UI support for the live browser panel: which agents have a browser open, what they are doing, a preview image,
// and the user's controls (pause, take over, hand back, stop). Only agents with the built-in browser can be reached.
const router = Router();
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const shotBusy = new Set();

function slugOr400(req, res) {
  if (!SLUG_RE.test(req.params.slug)) { res.status(400).json({ success: false, error: 'bad agent slug' }); return null; }
  return req.params.slug;
}

const parseText = (r) => JSON.parse(r?.content?.find((c) => c.type === 'text')?.text || '{}');

// A browser server that an AI host launched announces its loopback control port here (every few seconds).
router.post('/register', (req, res) => {
  const { token, agentSlug, port, controlToken } = req.body || {};
  if (!isRelayToken(token)) return res.status(403).json({ success: false, error: 'bad token' });
  if (!SLUG_RE.test(String(agentSlug || '')) || !Number.isInteger(port) || port < 1 || port > 65535 || !controlToken) {
    return res.status(400).json({ success: false, error: 'agentSlug, port and controlToken are required' });
  }
  mcpClientManager.registerHostBrowser(agentSlug, { port, controlToken });
  res.json({ success: true });
});

// Agents whose browser is running, with their current page and recent steps. One call keeps the panel's polling cheap.
router.get('/sessions', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const sessions = [];
  for (const slug of mcpClientManager.activeBrowserAgents()) {
    try { sessions.push({ slug, ...parseText(await mcpClientManager.controlBrowser(slug, 'ruxt_ctl_status')) }); } catch (_) { /* gone between the two calls */ }
  }
  res.json({ success: true, sessions });
});

router.get('/:slug/screenshot', async (req, res) => {
  const slug = slugOr400(req, res); if (!slug) return;
  if (shotBusy.has(slug)) return res.status(429).json({ success: false, error: 'A capture is already running' });
  shotBusy.add(slug);
  try {
    const r = await mcpClientManager.controlBrowser(slug, 'ruxt_ctl_screenshot');
    const img = r?.content?.find((c) => c.type === 'image');
    if (r?.isError || !img) return res.status(404).json({ success: false, error: 'No page to show yet' });
    res.set('Cache-Control', 'no-store');
    res.type('jpeg').send(Buffer.from(img.data, 'base64'));
  } catch (err) {
    res.status(err.code === 'NOT_RUNNING' ? 404 : 502).json({ success: false, error: err.message });
  } finally {
    shotBusy.delete(slug);
  }
});

const MODES = { pause: 'paused', takeover: 'user', resume: 'agent', handback: 'agent' };
router.post('/:slug/:action', async (req, res) => {
  const slug = slugOr400(req, res); if (!slug) return;
  const { action } = req.params;
  try {
    if (action === 'stop') await mcpClientManager.controlBrowser(slug, 'ruxt_ctl_stop');
    else if (MODES[action]) await mcpClientManager.controlBrowser(slug, 'ruxt_ctl_mode', { mode: MODES[action] });
    else return res.status(400).json({ success: false, error: 'action must be pause, takeover, resume, handback or stop' });
    res.json({ success: true, action });
  } catch (err) {
    res.status(err.code === 'NOT_RUNNING' ? 404 : 502).json({ success: false, error: err.message });
  }
});

export default router;
