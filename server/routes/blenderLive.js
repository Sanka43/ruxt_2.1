import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { bridgeCall, bridgeFilePath, liveStatus } from '../services/blenderBridge.js';

// UI support for the Blender expert agent's live panel (agents/omer-balika/ui). Status and viewport
// screenshots are read-only; starting Blender goes through the agent's own governed tool call.
const router = Router();
const AGENT_SLUG = 'omer-balika';
const UI_DIR = path.join(path.dirname(bridgeFilePath()), 'blender-ui');
const STEP_DIR = path.join(UI_DIR, 'steps');
let screenshotBusy = false;
let starting = null;

router.get('/status', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, ...(await liveStatus()) });
});

// PNG of the live 3D viewport. One capture at a time so a polling UI cannot pile up work on Blender's main thread.
router.get('/screenshot', async (_req, res) => {
  if (screenshotBusy) return res.status(429).json({ success: false, error: 'A capture is already running' });
  screenshotBusy = true;
  try {
    fs.mkdirSync(UI_DIR, { recursive: true });
    const file = path.join(UI_DIR, 'view.png');
    fs.rmSync(file, { force: true });
    await bridgeCall('screenshot', { path: file }, { timeoutMs: 20000 });
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
      return res.status(502).json({ success: false, error: 'Blender produced no image' });
    }
    res.set('Cache-Control', 'no-store');
    res.type('png').send(fs.readFileSync(file));
  } catch (err) {
    res.status(err.code === 'NO_BRIDGE' ? 409 : 502).json({ success: false, error: err.message });
  } finally {
    screenshotBusy = false;
  }
});

// The live build timeline: finished steps (title, what was created, snapshot) plus the step running right now.
// Answered by the add-on's socket thread, so it stays responsive while a script is executing.
router.get('/steps', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    res.json({ success: true, connected: true, ...(await bridgeCall('steps', {}, { timeoutMs: 4000 })) });
  } catch (err) {
    res.json({ success: true, connected: false, steps: [], current: null, reason: err.code === 'NO_BRIDGE' ? 'not_running' : err.message });
  }
});

// Snapshot taken after a step. Only files the add-on wrote as step-NNN.png in its own folder are ever served.
router.get('/steps/:n/image', (req, res) => {
  if (!/^\d{1,4}$/.test(req.params.n)) return res.status(400).json({ success: false, error: 'bad step number' });
  const file = path.join(STEP_DIR, `step-${String(req.params.n).padStart(3, '0')}.png`);
  if (!fs.existsSync(file)) return res.status(404).json({ success: false, error: 'no snapshot for that step' });
  res.set('Cache-Control', 'no-store');
  res.type('png').send(fs.readFileSync(file));
});

// Open Blender with the bridge (same tool the agent uses, so approval policy, audit log and the app lock apply).
router.post('/start', async (_req, res) => {
  try {
    if (!starting) {
      starting = (async () => {
        // loaded on demand: status and screenshots must work without the database module
        const [{ executeAgentTool }, { mcpClientManager }] = await Promise.all([
          import('../services/agentTools.js'),
          import('../services/mcpClientManager.js')
        ]);
        await mcpClientManager.ensureAgentMcpTools(AGENT_SLUG);
        return executeAgentTool(AGENT_SLUG, 'live_start', {});
      })().finally(() => { starting = null; });
    }
    const result = await starting;
    res.status(result.isError ? 502 : 200).json({ success: !result.isError, message: result.text });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
