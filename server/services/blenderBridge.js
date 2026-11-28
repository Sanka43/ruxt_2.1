// Node client for the RuXt Blender add-on (agents/omer-balika/addon/ruxt_blender_addon.py).
// The add-on listens on 127.0.0.1 only and writes its port + token to ~/.ruxt/blender_bridge.json.
// This is used by the read-only UI route (status, viewport screenshot); the agent itself goes through its MCP tools.
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function bridgeFilePath() {
  return process.env.RUXT_BRIDGE_FILE || path.join(os.homedir(), '.ruxt', 'blender_bridge.json');
}

/** { port, token } of the running add-on, or null (missing/garbled file, non-local host). */
export function readBridgeInfo(file = bridgeFilePath()) {
  try {
    const info = JSON.parse(fs.readFileSync(file, 'utf8'));
    const port = Number(info.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (!LOCAL_HOSTS.has(String(info.host || '127.0.0.1'))) return null;
    if (typeof info.token !== 'string' || !info.token) return null;
    return { port, token: info.token };
  } catch (_) {
    return null;
  }
}

/** Sends one command; resolves with the add-on's result, rejects with an Error (code 'NO_BRIDGE' when not running). */
export function bridgeCall(cmd, args = {}, { timeoutMs = 15000, file } = {}) {
  const info = readBridgeInfo(file);
  if (!info) {
    return Promise.reject(Object.assign(new Error('No live Blender session'), { code: 'NO_BRIDGE' }));
  }
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port: info.port });
    let buf = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, Object.assign(new Error('Blender did not answer in time'), { code: 'TIMEOUT' })), timeoutMs);
    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: randomBytes(4).toString('hex'), token: info.token, cmd, args }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      try {
        const reply = JSON.parse(buf.slice(0, nl));
        if (reply.ok) finish(resolve, reply.result);
        else finish(reject, new Error(reply.error || 'Blender command failed'));
      } catch (err) {
        finish(reject, err);
      }
    });
    sock.on('error', () => finish(reject, Object.assign(new Error('Blender is not reachable'), { code: 'NO_BRIDGE' })));
    sock.on('close', () => finish(reject, Object.assign(new Error('Blender closed the connection'), { code: 'NO_BRIDGE' })));
  });
}

/** Compact status for the UI: never rejects. */
export async function liveStatus(opts) {
  try {
    const scene = await bridgeCall('scene_info', { max_objects: 60 }, { timeoutMs: 8000, ...opts });
    return {
      connected: true,
      blender_version: scene.blender_version,
      file: scene.file,
      is_dirty: scene.is_dirty,
      scene: scene.scene,
      object_count: scene.object_count,
      objects: scene.objects.map((o) => ({ name: o.name, type: o.type, materials: o.materials, modifiers: o.modifiers })),
      selected: scene.selected,
      active_object: scene.active_object,
      materials: scene.materials,
      frame: scene.frame,
      render: scene.render
    };
  } catch (err) {
    return { connected: false, reason: err.code === 'NO_BRIDGE' ? 'not_running' : err.message };
  }
}
