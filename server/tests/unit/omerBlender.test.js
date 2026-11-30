import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import net from 'net';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { McpProcessClient } from '../../services/mcpClientManager.js';

// These tests drive Omer's real MCP server against a FAKE blender (fixtures/fake-blender).
// They prove the plumbing, path safety and script guard. They do not prove real Blender behaviour.

const here = path.dirname(fileURLToPath(import.meta.url));
const omerDir = path.resolve(here, '../../../agents/omer-balika');
const serverPy = path.join(omerDir, 'mcp', 'blender_server.py');
const fakeDir = path.join(here, 'fixtures', 'fake-blender');
const hasPython = spawnSync('python', ['--version']).status === 0;
const skip = !hasPython && 'python not available';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'omer-test-'));
const workspace = path.join(tmp, 'workspace');
const launcher = path.join(tmp, process.platform === 'win32' ? 'blender.cmd' : 'blender');
const fakePy = path.join(fakeDir, 'fake_blender.py');
const bridgeFile = path.join(tmp, 'blender_bridge.json');
const fakeLive = { seen: [] }; // commands the fake live Blender received
if (process.platform === 'win32') fs.writeFileSync(launcher, `@python "${fakePy}" %*\r\n`);
else { fs.writeFileSync(launcher, `#!/bin/sh\nexec python "${fakePy}" "$@"\n`); fs.chmodSync(launcher, 0o755); }

let client;
const call = async (name, args = {}) => {
  const res = await client.callTool(name, args);
  const text = res.content[0].text;
  let body; try { body = JSON.parse(text); } catch (_) { body = text; }
  return { isError: !!res.isError, body };
};

test.before(async () => {
  if (skip) return;
  client = new McpProcessClient('omer:blender', {
    command: 'python', args: [serverPy, '--workspace', workspace], env: { BLENDER_BIN: launcher, RUXT_BRIDGE_FILE: bridgeFile }
  }, omerDir);
  await client.start();
});
test.after(() => { client?.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('server lists all Omer tools', { skip }, () => {
  assert.deepEqual(client.tools.map((t) => t.name).sort(), [
    'app_status', 'build_plan', 'create_project', 'list_projects',
    'live_animate', 'live_animation_info', 'live_build_status', 'live_camera_frame',
    'live_deliver', 'live_export', 'live_filmstrip', 'live_import',
    'live_inspect', 'live_lighting', 'live_metarig_joints', 'live_object_info',
    'live_open', 'live_play', 'live_playblast', 'live_render',
    'live_review', 'live_rig_human', 'live_run_script', 'live_save',
    'live_scatter', 'live_scene_info', 'live_screenshot', 'live_set_frame',
    'live_snap_to_ground', 'live_start', 'live_status', 'live_terrain',
    'live_views', 'open_in_blender', 'render_preview', 'run_script',
    'scene_info', 'validate_output'
  ]);
});

test('every approval entry in the manifest names a real tool', { skip }, () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(omerDir, 'manifest.json'), 'utf8'));
  const names = new Set(client.tools.map((t) => t.name));
  for (const tool of Object.keys(manifest.permissions.approval)) assert.ok(names.has(tool), tool);
  for (const tool of names) assert.ok(tool in manifest.permissions.approval, `${tool} has no approval rule`);
});

test('app_status finds the configured Blender and reports its version', { skip }, async () => {
  const { body } = await call('app_status');
  assert.equal(body.installed, true);
  assert.match(body.version, /Blender 4\.2\.0/);
  assert.ok(body.projects_root.startsWith(workspace));
});

test('full workflow: create, script, scene_info, render, validate', { skip }, async () => {
  const created = (await call('create_project', { name: 'Low Poly Car!' })).body;
  assert.match(created.project_id, /^low-poly-car-[0-9a-f]{6}$/);
  const pid = created.project_id;
  assert.ok(fs.statSync(created.dir).isDirectory());

  const ran = await call('run_script', {
    project_id: pid,
    script: 'import bpy\nbpy.data.objects.new("Body")\nbpy.data.objects.new("Wheel")\n',
    save_as: 'car.blend'
  });
  assert.equal(ran.isError, false, JSON.stringify(ran.body));
  assert.equal(ran.body.saved_file, 'car.blend');
  assert.ok(ran.body.new_files.includes('car.blend'));
  assert.ok(fs.existsSync(path.join(workspace, 'outputs', 'blender-projects', ran.body.script_log)), 'script kept as audit log');

  // new work starts empty: the default Cube must not be there
  const info = (await call('scene_info', { project_id: pid, file: 'car.blend' })).body;
  assert.deepEqual(info.scene.objects.map((o) => o.name), ['Body', 'Wheel']);

  // continuing an existing file keeps its content
  const more = await call('run_script', {
    project_id: pid, open_file: 'car.blend', save_as: 'car.blend',
    script: 'import bpy\nbpy.data.objects.new("Light", "LIGHT")\n'
  });
  assert.equal(more.isError, false, JSON.stringify(more.body));
  const info2 = (await call('scene_info', { project_id: pid, file: 'car.blend' })).body;
  assert.deepEqual(info2.scene.objects.map((o) => o.name), ['Body', 'Wheel', 'Light']);

  const render = (await call('render_preview', { project_id: pid, file: 'car.blend', resolution_percentage: 25 })).body;
  assert.equal(render.ok, true);
  const png = fs.readFileSync(path.join(workspace, 'outputs', 'blender-projects', render.preview));
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  const valid = (await call('validate_output', { project_id: pid, file: 'car.blend' })).body;
  assert.equal(valid.valid, true);
  assert.equal(valid.object_count, 3);

  const listed = (await call('list_projects')).body;
  assert.deepEqual(listed.projects.find((p) => p.project_id === pid).blend_files, ['car.blend']);
});

test('a failing script is reported with its error and does not crash the server', { skip }, async () => {
  const { project_id } = (await call('create_project', { name: 'fail' })).body;
  const res = await call('run_script', { project_id, script: 'raise ValueError("boom from script")', save_as: 'x.blend' });
  assert.equal(res.isError, true);
  assert.match(res.body.stderr_tail, /boom from script/);
  assert.equal((await call('app_status')).body.installed, true, 'server still answers');
});

test('a script cannot write outside its project, start programs or use the network', { skip }, async () => {
  const { project_id } = (await call('create_project', { name: 'guard' })).body;
  const victim = path.join(tmp, 'outside.txt');
  for (const script of [
    `open(r"${victim}", "w").write("pwned")`,
    'import subprocess; subprocess.run(["cmd", "/c", "echo hi"])',
    'import socket; socket.create_connection(("127.0.0.1", 9), timeout=1)'
  ]) {
    const res = await call('run_script', { project_id, script });
    assert.equal(res.isError, true, script);
    assert.match(res.body.stderr_tail, /script guard blocked/, script);
  }
  assert.equal(fs.existsSync(victim), false);
});

test('validate_output rejects a file that is not a Blender file', { skip }, async () => {
  const { project_id, dir } = (await call('create_project', { name: 'bad' })).body;
  fs.writeFileSync(path.join(dir, 'fake.blend'), 'not a blend file');
  const res = (await call('validate_output', { project_id, file: 'fake.blend' })).body;
  assert.equal(res.valid, false);
  const missing = (await call('validate_output', { project_id, file: 'nope.blend' })).body;
  assert.equal(missing.valid, false);
});

test('ids, file names and options are validated', { skip }, async () => {
  const { project_id } = (await call('create_project', { name: 'v' })).body;
  for (const [tool, args] of [
    ['scene_info', { project_id: '../etc', file: 'a.blend' }],
    ['scene_info', { project_id: 'Nope', file: 'a.blend' }],
    ['scene_info', { project_id, file: '../a.blend' }],
    ['scene_info', { project_id, file: 'sub/a.blend' }],
    ['scene_info', { project_id, file: 'a.txt' }],
    ['run_script', { project_id, script: '   ' }],
    ['run_script', { project_id, script: 'pass', save_as: '..\\x.blend' }],
    ['run_script', { project_id, script: 'pass', timeout_s: 100000 }],
    ['run_script', { project_id: 'missing-project', script: 'pass' }],
    ['render_preview', { project_id, file: 'a.blend', engine: 'EVIL' }],
    ['render_preview', { project_id, file: 'a.blend', resolution_percentage: 500 }],
    ['render_preview', { project_id, file: 'a.blend', output_name: '../x.png' }]
  ]) {
    const res = await call(tool, args);
    assert.equal(res.isError, true, `${tool} ${JSON.stringify(args)}`);
  }
});

test('script guard blocks outside writes, deletes, programs and network but allows project and temp files', { skip }, () => {
  const project = path.join(tmp, 'guard-project');
  const outside = path.join(tmp, 'guard-outside');
  const projectTmp = path.join(project, '_tmp');
  const env = { ...process.env, TEMP: projectTmp, TMP: projectTmp, TMPDIR: projectTmp };
  const run = spawnSync('python', [path.join(fakeDir, 'guard_probe.py'), path.join(omerDir, 'mcp'), project, outside, os.tmpdir()], { encoding: 'utf8', env });
  assert.equal(run.status, 0, run.stderr);
  const r = JSON.parse(run.stdout.trim().split('\n').pop());
  for (const ok of ['write_inside', 'write_temp', 'read_outside', 'delete_inside']) assert.equal(r[ok], 'allowed', ok);
  for (const bad of ['write_real_system_temp', 'write_outside', 'append_outside', 'delete_outside', 'rename_outside', 'rmtree_outside', 'traversal', 'subprocess', 'os_system', 'network']) {
    assert.equal(r[bad], 'blocked', bad);
  }
  assert.equal(r.victim_intact, true);
});

test('live tools: not connected is a normal answer, then they drive a (fake) live Blender and keep paths inside the project', { skip }, async () => {
  const off = await call('live_status');
  assert.equal(off.isError, false);
  assert.equal(off.body.connected, false);
  assert.equal((await call('live_scene_info')).isError, true);

  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      fakeLive.seen.push(req);
      let result = { pong: true, blender_version: '4.2.0', file: null };
      if (req.cmd === 'execute_code') result = { executed: true, output: 'ok\n' };
      if (req.cmd === 'screenshot') { fs.writeFileSync(req.args.path, 'PNG'); result = { path: req.args.path, method: 'viewport' }; }
      if (req.cmd === 'capture') {
        const shots = req.args.views.map((view) => {
          const file = path.join(req.args.dir, `${req.args.prefix}-${view}.png`);
          fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
          return { view, path: file };
        });
        result = { shots, shading: req.args.shading || 'MATERIAL' };
      }
      if (req.cmd === 'inspect') result = { part_count: 2, floating_parts: [{ name: 'Floater', gap_to_nearest_part: 1.4 }], asymmetric_pairs: [] };
      if (req.cmd === 'steps') result = { steps: [{ n: 1, title: 'Body', ok: true, created: ['Body'] }], current: null };
      sock.write(JSON.stringify({ id: req.id, ok: req.token === 'tok', result, error: 'unauthorized' }) + '\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'tok' }));
    assert.equal((await call('live_status')).body.connected, true);

    const pid = (await call('create_project', { name: 'live test' })).body.project_id;
    const ran = await call('live_run_script', { project_id: pid, script: 'print("hi")', step: 'Beak', new_build: true });
    assert.equal(ran.body.ok, true);
    const sent = fakeLive.seen.find((r) => r.cmd === 'execute_code');
    assert.equal(sent.args.step, 'Beak');
    assert.equal(sent.args.new_build, true);
    assert.equal(sent.args.snapshot, true);
    assert.deepEqual(sent.args.allowed_dirs, [path.join(workspace, 'outputs', 'blender-projects', pid)]);
    assert.ok(fs.existsSync(path.join(workspace, 'outputs', 'blender-projects', pid, ran.body.script_log.split('/').slice(1).join('/'))));

    const shot = await call('live_screenshot', { project_id: pid });
    assert.equal(shot.body.ok, true);
    assert.ok(shot.body.shots[0].preview.endsWith('previews/live-current.png'));
    for (const bad of ['../x.png', 'a/b.png', 'x.exe']) {
      assert.equal((await call('live_screenshot', { project_id: pid, output_name: bad })).isError, true, bad);
    }
    assert.equal((await call('live_save', { project_id: pid, file: '../evil.blend' })).isError, true);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(bridgeFile, { force: true });
  }
});

test('Microsoft Store Blender: found as a live-only install, headless tools explain why instead of saying "not installed"', { skip }, async () => {
  const local = path.join(tmp, 'localappdata');
  fs.mkdirSync(path.join(local, 'Microsoft', 'WindowsApps'), { recursive: true });
  fs.writeFileSync(path.join(local, 'Microsoft', 'WindowsApps', 'blender-launcher.exe'), '');
  const store = new McpProcessClient('omer:store', {
    command: 'python', args: [serverPy, '--workspace', path.join(tmp, 'ws2')],
    env: { BLENDER_BIN: '', LOCALAPPDATA: local, ProgramFiles: path.join(tmp, 'none'), ProgramW6432: path.join(tmp, 'none'), 'ProgramFiles(x86)': path.join(tmp, 'none'), PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || '').split(path.delimiter).filter((d) => !fs.existsSync(path.join(d, 'blender.exe')) && !fs.existsSync(path.join(d, 'blender'))).join(path.delimiter) }
  }, omerDir);
  await store.start();
  try {
    const text = async (name, args = {}) => { const r = await store.callTool(name, args); return { isError: !!r.isError, text: r.content[0].text }; };
    const status = JSON.parse((await text('app_status')).text);
    assert.equal(status.installed, true);
    assert.equal(status.headless, false);
    assert.equal(status.live, true);
    assert.equal(status.store_install, true);
    const pid = JSON.parse((await text('create_project', { name: 'store' })).text).project_id;
    const headless = await text('run_script', { project_id: pid, script: 'print(1)' });
    assert.equal(headless.isError, true);
    assert.match(headless.text, /Microsoft Store/);
    assert.match(headless.text, /live_/);
  } finally {
    store.shutdown();
  }
});

test('looking at the work: views come back as MCP images, are saved in previews/, and bad input is rejected', { skip }, async () => {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      fakeLive.seen.push(req);
      let result = { pong: true, blender_version: '5.3.0', file: null };
      if (req.cmd === 'capture') {
        const shots = req.args.views.map((view) => {
          const file = path.join(req.args.dir, `${req.args.prefix}-${view}.png`);
          fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
          return { view, path: file };
        });
        result = { shots, shading: req.args.shading || 'MATERIAL' };
      }
      if (req.cmd === 'inspect') result = { part_count: 2, floating_parts: [{ name: 'Floater', gap_to_nearest_part: 1.4 }], asymmetric_pairs: [] };
      if (req.cmd === 'steps') result = { steps: [{ n: 1, title: 'Body', ok: true, created: ['Body'] }, { n: 2, title: 'Head', ok: false, error: 'boom', created: [] }], current: null };
      sock.write(JSON.stringify({ id: req.id, ok: req.token === 'tok', result }) + '\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'tok' }));
    const pid = (await call('create_project', { name: 'look test' })).body.project_id;

    const raw = await client.callTool('live_views', { project_id: pid, shading: 'MATERIAL' });
    assert.equal(raw.isError, undefined);
    const images = raw.content.filter((c) => c.type === 'image');
    assert.equal(images.length, 4, 'default front, right, top, iso');
    assert.equal(images[0].mimeType, 'image/png');
    assert.equal(Buffer.from(images[0].data, 'base64').subarray(1, 4).toString(), 'PNG');
    const body = JSON.parse(raw.content[0].text);
    assert.deepEqual(body.shots.map((x) => x.view), ['front', 'right', 'top', 'iso']);
    assert.equal(body._images, undefined, 'file paths are not echoed back as data');
    assert.ok(fs.existsSync(path.join(workspace, 'outputs', 'blender-projects', body.shots[0].preview)));
    assert.equal(fakeLive.seen.filter((r) => r.cmd === 'capture').at(-1).args.shading, 'MATERIAL');

    const one = await client.callTool('live_screenshot', { project_id: pid, view: 'front' });
    assert.equal(one.content.filter((c) => c.type === 'image').length, 1);

    for (const bad of [{ view: 'sideways' }, { shading: 'FANCY' }, { output_name: '../x.png' }, { max_width: 5 }]) {
      assert.equal((await call('live_screenshot', { project_id: pid, ...bad })).isError, true, JSON.stringify(bad));
    }
    assert.equal(JSON.parse((await client.callTool('live_views', { project_id: pid, views: [] })).content[0].text).shots.length, 4, 'an empty list means the default angles');
    assert.equal((await call('live_views', { project_id: pid, views: ['front', 'back', 'left', 'right', 'top', 'bottom', 'iso'] })).isError, true);

    const ins = (await call('live_inspect')).body;
    assert.equal(ins.inspect.floating_parts[0].name, 'Floater');

    // resume support: plan + finished steps
    assert.equal((await call('build_plan', { project_id: pid })).body.plan, null);
    const saved = await call('build_plan', { project_id: pid, plan: { goal: 'a human', steps: [{ title: 'Body', status: 'done' }, { title: 'Head', status: 'bogus' }, 'Hands'] } });
    assert.deepEqual(saved.body.plan.steps.map((x) => x.status), ['done', 'todo', 'todo']);
    assert.equal((await call('build_plan', { project_id: pid, plan: { steps: Array.from({ length: 81 }, () => 'x') } })).isError, true);
    const status = (await call('live_build_status', { project_id: pid })).body;
    assert.equal(status.plan.goal, 'a human');
    assert.deepEqual(status.live.steps_done.map((x) => [x.title, x.ok]), [['Body', true], ['Head', false]]);
    assert.equal(status.live.steps_done[1].error, 'boom');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(bridgeFile, { force: true });
  }
});

test('animation tools: rig, preset, scrub, filmstrip images and the preview video, with bad input rejected', { skip }, async () => {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      fakeLive.seen.push(req);
      let result = { pong: true };
      if (req.cmd === 'rig_human') result = { rig: 'rig', bones: 706, vertex_groups: 160, unweighted_vertices: 0, deform_test_vertices_moved: 454, warnings: [] };
      if (req.cmd === 'metarig_joints') result = { height: req.args.height, joints: { 'upper_arm.L': { head: [0.17, 0.02, 1.4], tail: [0.39, 0.08, 1.28] } } };
      if (req.cmd === 'animate') result = { preset: req.args.preset, rig: req.args.rig, frames: req.args.frames || 24, loop: true, keyframes: 25 };
      if (req.cmd === 'animation_info') result = { fps: 24, frame_start: 1, frame_end: 24, frame: 1, playing: false, animated: [{ name: 'rig', keys: 375, looping: true }] };
      if (req.cmd === 'set_frame') result = { frame: req.args.frame };
      if (req.cmd === 'play') result = { playing: req.args.action === 'start', frame: 1 };
      if (req.cmd === 'filmstrip') {
        result = { shots: req.args.frames.map((frame) => {
          const file = path.join(req.args.dir, `${req.args.prefix}-f${String(frame).padStart(4, '0')}-${req.args.view}.png`);
          fs.writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
          return { view: req.args.view, frame, path: file };
        }) };
      }
      if (req.cmd === 'playblast') { fs.writeFileSync(req.args.path, Buffer.from('000000186674797069736f6d', 'hex')); result = { path: req.args.path, frames: 24, fps: 24, size: [req.args.width, 360], bytes: 13 }; }
      sock.write(JSON.stringify({ id: req.id, ok: req.token === 'tok', result }) + '\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'tok' }));
    const pid = (await call('create_project', { name: 'anim test' })).body.project_id;
    const sentLast = (cmd) => fakeLive.seen.filter((r) => r.cmd === cmd).at(-1);

    assert.equal((await call('live_metarig_joints', { height: 1.8 })).body.joints['upper_arm.L'].head[0], 0.17);
    assert.equal(sentLast('metarig_joints').args.height, 1.8);
    for (const bad of [0, 99, 'tall', true]) assert.equal((await call('live_metarig_joints', { height: bad })).isError, true, String(bad));

    assert.equal((await call('live_rig_human', { body: 'Body' })).body.rig.deform_test_vertices_moved, 454);
    for (const bad of [undefined, '', 5]) assert.equal((await call('live_rig_human', { body: bad })).isError, true, String(bad));

    const walk = (await call('live_animate', { preset: 'walk', strength: 1.5 })).body.animation;
    assert.equal(walk.preset, 'walk');
    assert.equal(sentLast('animate').args.rig, 'rig');
    assert.equal(sentLast('animate').args.forward, '-Y');
    for (const bad of [{ preset: 'moonwalk' }, { preset: 'walk', frames: 3 }, { preset: 'walk', frames: 999 }, { preset: 'walk', strength: 9 },
      { preset: 'walk', forward: 'up' }, { preset: 'walk', rig: 7 }]) {
      assert.equal((await call('live_animate', bad)).isError, true, JSON.stringify(bad));
    }

    assert.equal((await call('live_animation_info')).body.animation.animated[0].looping, true);
    assert.equal((await call('live_set_frame', { frame: 12 })).body.frame, 12);
    for (const bad of [-1, 100001, 1.5, 'x']) assert.equal((await call('live_set_frame', { frame: bad })).isError, true, String(bad));
    assert.equal((await call('live_play', { action: 'start' })).body.playing, true);
    assert.equal((await call('live_play', { action: 'rewind' })).isError, true);

    const film = await client.callTool('live_filmstrip', { project_id: pid, frames: [1, 7, 13, 19], view: 'right' });
    assert.equal(film.content.filter((c) => c.type === 'image').length, 4);
    assert.deepEqual(JSON.parse(film.content[0].text).shots.map((x) => x.frame), [1, 7, 13, 19]);
    for (const bad of [{ frames: [] }, { frames: [1, 2, 3, 4, 5, 6, 7, 8, 9] }, { frames: [-3] }, { frames: ['a'] }, { frames: [1], view: 'sideways' }]) {
      assert.equal((await call('live_filmstrip', { project_id: pid, ...bad })).isError, true, JSON.stringify(bad));
    }

    const blast = (await call('live_playblast', { project_id: pid, output_name: 'walk.mp4', width: 640 })).body;
    assert.equal(blast.video.endsWith('previews/walk.mp4'), true);
    assert.ok(fs.existsSync(path.join(path.dirname(bridgeFile), 'blender-ui', 'playblast.mp4')), 'newest preview is copied where the RuXt panel plays it from');
    for (const bad of [{ output_name: '../x.mp4' }, { output_name: 'x.avi' }, { width: 5 }, { view: 'nope' }]) {
      assert.equal((await call('live_playblast', { project_id: pid, ...bad })).isError, true, JSON.stringify(bad));
    }
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(bridgeFile, { force: true });
  }
});

test('pipeline tools: richer plan, review gate, delivery with summary, export and import (fake live Blender)', { skip }, async () => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const mp4 = Buffer.from('000000186674797069736f6d', 'hex');
  const REVIEW = { type: 'object', passed: false, counts: { pass: 6, warn: 1, fail: 1, info: 0 }, stats: { objects: 5, triangles: 508, size: [1.2, 0.8, 0.775], lights: 1, camera: 'Cam' },
    checks: [{ id: 'connected', status: 'fail', message: 'The model is 2 separate pieces.', items: ['Leg_4'] }, { id: 'names', status: 'warn', message: '1 objects still have default names.' }, { id: 'scale', status: 'pass', message: 'ok' }] };
  let hasCamera = true;
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      fakeLive.seen.push(req);
      let result = { pong: true };
      const a = req.args || {};
      if (req.cmd === 'review') result = { ...REVIEW, type: a.type, stats: { ...REVIEW.stats, camera: hasCamera ? 'Cam' : null } };
      if (req.cmd === 'save') { fs.writeFileSync(a.path, 'BLENDER-v500'); result = { saved: a.path }; }
      if (req.cmd === 'render') { fs.writeFileSync(a.path, png); result = { path: a.path }; }
      if (req.cmd === 'capture') { const f = path.join(a.dir, `${a.prefix}-iso.png`); fs.writeFileSync(f, png); result = { shots: [{ view: 'iso', path: f }] }; }
      if (req.cmd === 'turntable') { fs.writeFileSync(a.path, mp4); result = { path: a.path, frames: a.frames }; }
      if (req.cmd === 'export') { if (a.path.endsWith('.obj')) { sock.write(JSON.stringify({ id: req.id, ok: false, error: 'exporter missing' }) + '\n'); return; } fs.writeFileSync(a.path, 'glTF'); result = { exported: a.path }; }
      if (req.cmd === 'steps') result = { steps: [{ n: 1, title: 'Top', ok: true }, { n: 2, title: 'Legs', ok: false }], current: null };
      if (req.cmd === 'scene_info') result = { objects: fakeLive.imported ? [{ name: 'Old' }, { name: 'Chair' }] : [{ name: 'Old' }] };
      if (req.cmd === 'import') { fakeLive.imported = true; result = { imported: a.path }; }
      sock.write(JSON.stringify({ id: req.id, ok: req.token === 'tok', result }) + '\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const projDir = (pid) => path.join(workspace, 'outputs', 'blender-projects', pid);
  try {
    fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'tok' }));
    const pid = (await call('create_project', { name: 'pipeline test' })).body.project_id;
    const sent = (cmd) => fakeLive.seen.filter((r) => r.cmd === cmd).at(-1);

    // richer plan: phases, bounded and validated
    const plan = await call('build_plan', { project_id: pid, plan: { goal: 'a table', type: 'object', style: 'stylized', scale: 'real', subjects: ['table'], assumptions: ['4 legs'],
      acceptance: ['review passes'], deliverables: ['blend'], phases: [{ name: 'Blockout', steps: [{ title: 'Top', status: 'done' }, 'Legs'] }, { name: 'Finish', steps: ['Material'] }] } });
    assert.deepEqual(plan.body.progress, { done: 1, total: 3 });
    assert.equal(plan.body.plan.phases[0].steps[1].status, 'todo');
    assert.equal((await call('build_plan', { project_id: pid })).body.plan.type, 'object');
    for (const bad of [{ type: 'spaceship' }, { phases: [{ name: 'x', steps: Array.from({ length: 31 }, () => 'a') }] }, { phases: Array.from({ length: 13 }, () => ({ name: 'p', steps: [] })) },
      { subjects: 'nope' }, { phases: ['x'] }]) {
      assert.equal((await call('build_plan', { project_id: pid, plan: { goal: 'g', ...bad } })).isError, true, JSON.stringify(bad));
    }

    // review
    const rev = (await call('live_review', { type: 'character', budget_tris: 5000, expected_size: [1, 2.5] })).body.review;
    assert.equal(rev.passed, false);
    assert.deepEqual(sent('review').args, { type: 'character', budget_tris: 5000, expected_size: [1, 2.5] });
    assert.equal((await call('live_review')).body.review.type, 'other');
    for (const bad of [{ type: 'spaceship' }, { budget_tris: 5 }, { expected_size: [5, 1] }, { expected_size: [1] }, { expected_size: ['a', 'b'] }]) {
      assert.equal((await call('live_review', bad)).isError, true, JSON.stringify(bad));
    }

    // deliver (camera present): final render, turntable, glb ok, obj fails -> warning, summary written
    const raw = await client.callTool('live_deliver', { project_id: pid, name: 'wooden table', type: 'object', turntable: true, turntable_frames: 48, engine: 'BLENDER_WORKBENCH', exports: ['glb', 'obj'] });
    const del = JSON.parse(raw.content[0].text);
    assert.equal(raw.isError, undefined);
    assert.equal(raw.content.filter((c) => c.type === 'image').length, 1, 'the final image is returned for the model to look at');
    assert.deepEqual(del.files.map((f) => f.kind), ['blend', 'final image', 'turntable video', 'glb export', 'summary']);
    assert.ok(del.warnings.some((w) => /obj export failed/.test(w)) && del.warnings.some((w) => /review still has failures/.test(w)));
    assert.equal(del.review.passed, false);
    assert.ok(del.review.issues.some((i) => i.id === 'connected' && i.status === 'fail'));
    assert.equal(sent('render').args.engine, 'BLENDER_WORKBENCH');
    assert.equal(sent('turntable').args.frames, 48);
    assert.ok(fs.existsSync(path.join(path.dirname(bridgeFile), 'blender-ui', 'playblast.mp4')));
    const summary = fs.readFileSync(path.join(workspace, 'outputs', 'blender-projects', del.summary), 'utf8');
    assert.match(summary, /# wooden table/);
    assert.match(summary, /Goal: a table/);
    assert.match(summary, /Plan \(1\/3 steps done\)/);
    assert.match(summary, /\[fail\] connected/);
    assert.match(summary, /2\. Legs \(failed\)/);
    assert.match(summary, /wooden table\.glb/);
    assert.ok(fs.existsSync(path.join(projDir(pid), 'exports', 'wooden table.glb')));

    // no camera: the final image falls back to a viewport shot and says so
    hasCamera = false;
    const noCam = (await call('live_deliver', { project_id: pid, name: 'nocam', exports: [] })).body;
    assert.ok(noCam.warnings.some((w) => /no camera/.test(w)));
    assert.ok(fs.existsSync(path.join(projDir(pid), 'previews', 'nocam-final.png')));
    assert.equal(noCam.files.some((f) => /export/.test(f.kind)), false);
    hasCamera = true;

    for (const bad of [{ name: '../x' }, { name: 'a/b' }, { type: 'spaceship' }, { exports: ['stl'] }, { exports: 'glb' }, { engine: 'RAY' }, { turntable_frames: 5 }, { timeout_s: 1 }]) {
      assert.equal((await call('live_deliver', { project_id: pid, ...bad })).isError, true, JSON.stringify(bad));
    }

    // export / import
    assert.equal((await call('live_export', { project_id: pid, format: 'glb', name: 'part', selected_only: true })).body.file.endsWith('exports/part.glb'), true);
    assert.equal(sent('export').args.selected_only, true);
    for (const bad of [{ format: 'stl' }, { format: 'glb', name: '../x' }, { format: 'glb', name: 'a.b/c' }]) assert.equal((await call('live_export', { project_id: pid, ...bad })).isError, true, JSON.stringify(bad));
    fs.writeFileSync(path.join(projDir(pid), 'chair.glb'), 'glTF');
    const imp = (await call('live_import', { project_id: pid, file: 'chair.glb' })).body;
    assert.deepEqual(imp.new_objects, ['Chair']);
    for (const bad of ['../chair.glb', 'chair.stl', 'missing.glb', 'dir/chair.glb', 7]) assert.equal((await call('live_import', { project_id: pid, file: bad })).isError, true, String(bad));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(bridgeFile, { force: true });
  }
});

test('environment tools: arguments are validated and forwarded; add-on results come back (fake live Blender)', { skip }, async () => {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      fakeLive.seen.push(req);
      let result = { pong: true };
      if (req.cmd === 'terrain') result = { terrain: 'Terrain', size: req.args.size || 100, vertices: 100, z_range: [-1, 5], palette: req.args.palette || 'grass' };
      if (req.cmd === 'scatter') result = { placed: req.args.count || 50, requested: req.args.count || 50, collection: req.args.collection || 'Scatter_X', rejected: { slope: 3 } };
      if (req.cmd === 'snap_to_ground') result = { snapped: req.args.objects.map((name) => ({ name, moved_z: 0.5 })), skipped: [] };
      if (req.cmd === 'lighting') result = { preset: req.args.preset, lights: ['RuXt_Light_Sun'], world: 'RuXt_World', strength: req.args.strength || 1 };
      if (req.cmd === 'camera_frame') result = { camera: 'Camera_Main', shot: req.args.shot, distance: 50 };
      sock.write(JSON.stringify({ id: req.id, ok: req.token === 'tok', result }) + '\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    fs.writeFileSync(bridgeFile, JSON.stringify({ host: '127.0.0.1', port: server.address().port, token: 'tok' }));
    const sent = (cmd) => fakeLive.seen.filter((r) => r.cmd === cmd).at(-1);

    const t = (await call('live_terrain', { size: 150, island: true, water_level: 0, palette: 'island', flat_radius: 14, flat_height: 2, seed: 4 })).body.terrain;
    assert.equal(t.size, 150);
    assert.equal(sent('terrain').args.island, true);
    assert.equal(sent('terrain').args.flat_height, 2);
    assert.equal(sent('terrain').args.palette, 'island');
    for (const bad of [{ size: 1 }, { size: 99999 }, { resolution: 4 }, { resolution: 9.5 }, { palette: 'lava' }, { name: '' }, { water_level: 'high' }, { size: true }]) {
      assert.equal((await call('live_terrain', bad)).isError, true, JSON.stringify(bad));
    }

    const sc = (await call('live_scatter', { sources: ['Tree_Trunk'], count: 70, seed: 7, max_slope_deg: 28, min_distance: 4.5, min_height: 0.8, avoid: ['House_Walls'], avoid_margin: 3,
      area: [0, 0, 40], collection: 'Trees', hide_source: true })).body.scatter;
    assert.equal(sc.placed, 70);
    const a = sent('scatter').args;
    assert.deepEqual([a.sources, a.avoid, a.area, a.collection, a.hide_source, a.random_rotation], [['Tree_Trunk'], ['House_Walls'], [0, 0, 40], 'Trees', true, true]);
    assert.equal('target' in a, false, 'the add-on defaults the target to Terrain');
    for (const bad of [{ sources: [] }, { sources: 'Tree' }, { sources: ['a'], count: 0 }, { sources: ['a'], count: 5000 }, { sources: ['a'], max_slope_deg: 120 }, { sources: ['a'], area: [0, 0] },
      { sources: ['a'], area: [0, 0, -3] }, { sources: ['a'], avoid: [1] }, { sources: ['a'], align_to_normal: 2 }, { sources: ['a'], target: 5 }, { sources: Array.from({ length: 51 }, (_, i) => `o${i}`) }]) {
      assert.equal((await call('live_scatter', bad)).isError, true, JSON.stringify(bad));
    }
    assert.equal((await call('live_scatter', {})).isError, true);

    assert.equal((await call('live_snap_to_ground', { objects: ['House_Walls'], target: 'Terrain', offset: -0.15 })).body.result.snapped[0].name, 'House_Walls');
    assert.equal(sent('snap_to_ground').args.offset, -0.15);
    for (const bad of [{ objects: [] }, { objects: ['a'], offset: 500 }, { objects: ['a'], target: 3 }]) assert.equal((await call('live_snap_to_ground', bad)).isError, true, JSON.stringify(bad));

    assert.equal((await call('live_lighting', { preset: 'golden_hour', strength: 1.5 })).body.lighting.preset, 'golden_hour');
    assert.equal(sent('lighting').args.strength, 1.5);
    for (const bad of [{ preset: 'disco' }, {}, { preset: 'night', strength: 50 }, { preset: 'night', strength: 0 }]) assert.equal((await call('live_lighting', bad)).isError, true, JSON.stringify(bad));

    const cam = (await call('live_camera_frame', { subjects: ['Trees', 'House_Walls'], shot: 'wide', focal_length: 35, thirds: true, depth_of_field: true })).body.camera;
    assert.equal(cam.shot, 'wide');
    assert.deepEqual([sent('camera_frame').args.subjects, sent('camera_frame').args.thirds, sent('camera_frame').args.reuse], [['Trees', 'House_Walls'], true, true]);
    assert.equal((await call('live_camera_frame', {})).body.camera.shot, 'hero', 'default shot');
    for (const bad of [{ shot: 'sideways' }, { focal_length: 1 }, { margin: 9 }, { subjects: 'all' }]) assert.equal((await call('live_camera_frame', bad)).isError, true, JSON.stringify(bad));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(bridgeFile, { force: true });
  }
});
