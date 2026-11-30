import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-bridge-'));
const bridgeFile = path.join(dir, 'blender_bridge.json');
process.env.RUXT_BRIDGE_FILE = bridgeFile;

const { bridgeCall, liveStatus, readBridgeInfo } = await import('../../services/blenderBridge.js');

const TOKEN = 'secret-token';
const SCENE = {
  blender_version: '4.2.0', file: 'C:\\p\\scene.blend', is_dirty: true, scene: 'Scene', object_count: 2,
  objects: [{ name: 'Cube', type: 'MESH', materials: [], modifiers: ['BEVEL'] }, { name: 'Cam', type: 'CAMERA' }],
  selected: ['Cube'], active_object: 'Cube', materials: ['Mat'],
  frame: { start: 1, end: 250, current: 1, fps: 24 }, render: { engine: 'CYCLES', resolution: [1920, 1080] }
};

const STEPS = { steps: [{ n: 1, title: 'Body', ok: true, created: ['Body'], created_count: 1, image: 'step-001.png' }], current: { n: 2, title: 'Head', running_ms: 300 } };

function startFakeBlender() {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        let reply;
        if (req.token !== TOKEN) reply = { id: req.id, ok: false, error: 'unauthorized' };
        else if (req.cmd === 'scene_info') reply = { id: req.id, ok: true, result: SCENE };
        else if (req.cmd === 'steps') reply = { id: req.id, ok: true, result: STEPS };
        else if (req.cmd === 'animation_info') reply = { id: req.id, ok: true, result: { fps: 24, frame_start: 1, frame_end: 24, frame: 3, playing: false, animated: [{ name: 'rig', keys: 375, looping: true }] } };
        else if (req.cmd === 'set_frame') reply = { id: req.id, ok: true, result: { frame: req.args.frame } };
        else if (req.cmd === 'play') reply = { id: req.id, ok: true, result: { playing: req.args.action === 'start', frame: 3 } };
        else if (req.cmd === 'screenshot') {
          fs.writeFileSync(req.args.path, Buffer.from('89504e470d0a1a0a', 'hex'));
          reply = { id: req.id, ok: true, result: { path: req.args.path, method: 'viewport' } };
        } else reply = { id: req.id, ok: false, error: `Unknown command '${req.cmd}'` };
        sock.write(JSON.stringify(reply) + '\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const writeBridge = (port, extra = {}) =>
  fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port, token: TOKEN, ...extra }));

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('without a bridge file everything reports "not running" instead of throwing', async () => {
  fs.rmSync(bridgeFile, { force: true });
  assert.equal(readBridgeInfo(), null);
  await assert.rejects(() => bridgeCall('ping'), (e) => e.code === 'NO_BRIDGE');
  assert.deepEqual(await liveStatus(), { connected: false, reason: 'not_running' });
});

test('a bridge file that points at a non-local host or has no token is ignored', () => {
  fs.writeFileSync(bridgeFile, JSON.stringify({ host: '10.0.0.5', port: 9876, token: 'x' }));
  assert.equal(readBridgeInfo(), null);
  fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port: 9876 }));
  assert.equal(readBridgeInfo(), null);
  fs.writeFileSync(bridgeFile, '{ not json');
  assert.equal(readBridgeInfo(), null);
});

test('a stale bridge file (nothing listening) is reported as not running', async () => {
  const probe = await startFakeBlender();
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  writeBridge(port);
  assert.equal((await liveStatus()).connected, false);
});

test('liveStatus summarises the live scene and bridgeCall surfaces Blender errors', async () => {
  const server = await startFakeBlender();
  try {
    writeBridge(server.address().port);
    const s = await liveStatus();
    assert.equal(s.connected, true);
    assert.equal(s.blender_version, '4.2.0');
    assert.equal(s.object_count, 2);
    assert.deepEqual(s.selected, ['Cube']);
    assert.deepEqual(s.objects[0], { name: 'Cube', type: 'MESH', materials: [], modifiers: ['BEVEL'] });
    await assert.rejects(() => bridgeCall('nope'), /Unknown command/);
    writeBridge(server.address().port, { token: 'wrong' });
    await assert.rejects(() => bridgeCall('scene_info'), /unauthorized/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('GET /screenshot returns the PNG from the bridge; GET /status works without Blender', async () => {
  const express = (await import('express')).default;
  const router = (await import('../../routes/blenderLive.js')).default;
  const app = express();
  app.use('/api/blender-live', router);
  const web = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${web.address().port}/api/blender-live`;
  const blender = await startFakeBlender();
  try {
    fs.rmSync(bridgeFile, { force: true });
    assert.equal((await (await fetch(`${base}/status`)).json()).connected, false);
    assert.equal((await fetch(`${base}/screenshot`)).status, 409);

    writeBridge(blender.address().port);
    assert.equal((await (await fetch(`${base}/status`)).json()).connected, true);
    const res = await fetch(`${base}/screenshot`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())].slice(0, 4), [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    await new Promise((r) => web.close(r));
    await new Promise((r) => blender.close(r));
  }
});

test('build timeline: /steps relays the step log, /steps/:n/image serves only step snapshots', async () => {
  const express = (await import('express')).default;
  const router = (await import('../../routes/blenderLive.js')).default;
  const app = express();
  app.use('/api/blender-live', router);
  const web = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${web.address().port}/api/blender-live`;
  const blender = await startFakeBlender();
  const stepDir = path.join(path.dirname(bridgeFile), 'blender-ui', 'steps');
  try {
    fs.rmSync(bridgeFile, { force: true });
    const off = await (await fetch(`${base}/steps`)).json();
    assert.equal(off.connected, false);
    assert.deepEqual(off.steps, []);

    writeBridge(blender.address().port);
    const on = await (await fetch(`${base}/steps`)).json();
    assert.equal(on.connected, true);
    assert.equal(on.steps[0].title, 'Body');
    assert.equal(on.current.title, 'Head');

    fs.mkdirSync(stepDir, { recursive: true });
    fs.writeFileSync(path.join(stepDir, 'step-001.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    assert.equal((await fetch(`${base}/steps/1/image`)).status, 200);
    assert.equal((await fetch(`${base}/steps/2/image`)).status, 404);
    for (const bad of ['abc', '1.5', '12345']) assert.equal((await fetch(`${base}/steps/${bad}/image`)).status, 400, bad);
    assert.notEqual((await fetch(`${base}/steps/${encodeURIComponent('../../x')}/image`)).status, 200); // no route / not a number: never a file
  } finally {
    await new Promise((r) => web.close(r));
    await new Promise((r) => blender.close(r));
  }
});

test('animation card: /animation, the preview video, and bounded /frame and /play commands', async () => {
  const express = (await import('express')).default;
  const router = (await import('../../routes/blenderLive.js')).default;
  const app = express();
  app.use('/api/blender-live', router);
  const web = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${web.address().port}/api/blender-live`;
  const blender = await startFakeBlender();
  const uiDir = path.join(path.dirname(bridgeFile), 'blender-ui');
  const post = (p, body) => fetch(`${base}/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    fs.rmSync(bridgeFile, { force: true });
    fs.rmSync(path.join(uiDir, 'playblast.mp4'), { force: true });
    const off = await (await fetch(`${base}/animation`)).json();
    assert.equal(off.connected, false);
    assert.deepEqual(off.animated, []);
    assert.equal(off.playblast.exists, false);
    assert.equal((await fetch(`${base}/playblast.mp4`)).status, 404);
    assert.equal((await post('frame', { frame: 3 })).status, 409);

    writeBridge(blender.address().port);
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(path.join(uiDir, 'playblast.mp4'), Buffer.from('000000186674797069736f6d00000000', 'hex'));
    const on = await (await fetch(`${base}/animation`)).json();
    assert.equal(on.connected, true);
    assert.equal(on.frame_end, 24);
    assert.equal(on.playblast.exists, true);
    assert.equal(on.animated[0].looping, true);

    const vid = await fetch(`${base}/playblast.mp4`);
    assert.equal(vid.status, 200);
    assert.equal(vid.headers.get('content-type'), 'video/mp4');
    const part = await fetch(`${base}/playblast.mp4`, { headers: { Range: 'bytes=4-7' } });
    assert.equal(part.status, 206, 'the player can seek');
    assert.equal(Buffer.from(await part.arrayBuffer()).toString(), 'ftyp');

    assert.equal((await (await post('frame', { frame: 12 })).json()).frame, 12);
    for (const bad of [{ frame: -1 }, { frame: 1.5 }, { frame: '3' }, { frame: 100001 }, {}]) assert.equal((await post('frame', bad)).status, 400, JSON.stringify(bad));
    assert.equal((await (await post('play', { action: 'start' })).json()).playing, true);
    for (const bad of [{ action: 'rewind' }, {}]) assert.equal((await post('play', bad)).status, 400, JSON.stringify(bad));
  } finally {
    await new Promise((r) => web.close(r));
    await new Promise((r) => blender.close(r));
  }
});
