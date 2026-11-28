import { Router } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { bridgeCall, liveStatus } from '../services/blenderBridge.js';

// UI support for the Blender expert agent's live panel (agents/omer-balika/ui). Status and viewport
// screenshots are read-only; starting Blender goes through the agent's own governed tool call.
const router = Router();
const AGENT_SLUG = 'omer-balika';
const UI_DIR = path.join(os.homedir(), '.ruxt', 'blender-ui');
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
