import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.RUXT_MISSIONS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-files-'));
const f = await import('../../services/missionFiles.js');

test('paths: normal ones pass, escapes and odd types do not', () => {
  assert.equal(f.cleanRelPath('site/index.html'), 'site/index.html');
  assert.equal(f.cleanRelPath('.\\docs\\API.md'), 'docs/API.md');
  assert.equal(f.cleanRelPath('Dockerfile'), 'Dockerfile');
  for (const bad of ['', '../x.html', 'a/../../x.html', '/etc/passwd.txt', 'C:/x.html', 'a//b.html', 'site/run.exe', 'site/start.ps1', 'site/photo.png', 'a/b:c.txt', 'x'.repeat(201) + '.html']) {
    assert.throws(() => f.cleanRelPath(bad), undefined, bad);
  }
});

test('file blocks are extracted, with fences and Windows line endings tolerated', () => {
  const text = [
    'Here you go.',
    '<<<FILE site/index.html>>>', '<h1>Hi</h1>', '<<<END FILE>>>',
    'and styles',
    '<<<FILE site/style.css>>>\r', '```css', 'body{margin:0}', '```', '<<<END FILE>>>'
  ].join('\n');
  const files = f.extractFiles(text);
  assert.deepEqual(files.map((x) => x.path), ['site/index.html', 'site/style.css']);
  assert.equal(files[0].content, '<h1>Hi</h1>');
  assert.equal(files[1].content, 'body{margin:0}');
  assert.deepEqual(f.extractFiles('no files here'), []);
  assert.deepEqual(f.extractFiles('<<<FILE a.html>>>\nnever closed'), []);
});

test('files are written inside the workspace only; bad ones are reported, good ones still saved', () => {
  const id = 'm-write';
  const res = f.writeFiles(id, [
    { path: 'site/index.html', content: '<p>ok</p>' },
    { path: '../escape.html', content: 'x' },
    { path: 'site/tool.exe', content: 'x' },
    { path: 'site/big.js', content: 'a'.repeat(f.MAX_FILE_BYTES + 1) },
    { path: 'site/index.html', content: '<p>newer</p>' }
  ]);
  assert.deepEqual(res.written.map((w) => w.path), ['site/index.html', 'site/index.html']);
  assert.deepEqual(res.rejected.map((r) => r.path), ['../escape.html', 'site/tool.exe', 'site/big.js']);
  assert.equal(fs.readFileSync(path.join(f.workspaceDir(id), 'site/index.html'), 'utf8'), '<p>newer</p>');
  assert.ok(!fs.existsSync(path.join(f.workspaceDir(id), '..', 'escape.html')));
  const many = f.writeFiles('m-many', Array.from({ length: f.MAX_FILES_PER_STEP + 3 }, (_, i) => ({ path: `d/f${i}.txt`, content: 'x' })));
  assert.equal(many.written.length, f.MAX_FILES_PER_STEP);
  assert.equal(many.rejected.length, 3);
});

test('the answer keeps a short note instead of the file bodies', () => {
  const text = 'Done.\n<<<FILE site/a.html>>>\n<b>1</b>\n<<<END FILE>>>\n<<<FILE ../b.html>>>\nx\n<<<END FILE>>>\nSTATUS: DONE';
  const res = f.writeFiles('m-strip', f.extractFiles(text));
  const out = f.stripFileBlocks(text, res);
  assert.match(out, /\[file saved: site\/a\.html \(\d+ bytes\)\]/);
  assert.match(out, /\[file NOT saved: \.\.\/b\.html/);
  assert.ok(!out.includes('<b>1</b>'));
});

test('STATUS line: the last one wins, formatting is forgiven, silence is null', () => {
  assert.deepEqual(f.parseStatus('work\nSTATUS: DONE'), { state: 'DONE', reason: '' });
  assert.deepEqual(f.parseStatus('x\n**STATUS: BLOCKED** - docs/API.md is missing'), { state: 'BLOCKED', reason: 'docs/API.md is missing' });
  assert.deepEqual(f.parseStatus('STATUS: BLOCKED - first\n...\nStatus: done'), { state: 'DONE', reason: '' });
  assert.deepEqual(f.parseStatus('> `STATUS: BLOCKED - no access`'), { state: 'BLOCKED', reason: 'no access' });
  assert.equal(f.parseStatus('I am done with everything'), null);
  assert.equal(f.parseStatus(''), null);
});

test('listing, entry page and snapshot', () => {
  const id = 'm-list';
  f.writeFiles(id, [
    { path: 'docs/PRD.md', content: '# PRD' },
    { path: 'site/index.html', content: '<h1>Home</h1>' },
    { path: 'site/big.js', content: 'a'.repeat(45000) }
  ]);
  const files = f.listWorkspace(id);
  assert.deepEqual(files.map((x) => x.path), ['docs/PRD.md', 'site/big.js', 'site/index.html']);
  assert.equal(f.siteEntry(files), 'site/index.html');
  assert.equal(f.siteEntry([{ path: 'docs/a.md' }]), null);
  assert.equal(f.siteEntry([{ path: 'pages/about.html' }, { path: 'x/index.html' }]), 'x/index.html');
  const snap = f.workspaceSnapshot(id);
  assert.equal(snap.find((x) => x.path === 'docs/PRD.md').content, '# PRD');
  assert.equal(snap.find((x) => x.path === 'site/big.js').content, null); // too large to inline
  // a normal page-sized script (about 9 KB) must be shown in full, or reviewers and testers cannot read it
  f.writeFiles(id, [{ path: 'site/app.js', content: 'b'.repeat(9000) }]);
  assert.equal(f.workspaceSnapshot(id).find((x) => x.path === 'site/app.js').content.length, 9000);
  assert.deepEqual(f.listWorkspace('nothing-here'), []);
});

test('only real files inside the workspace can be served', () => {
  const id = 'm-serve';
  f.writeFiles(id, [{ path: 'site/index.html', content: 'hi' }]);
  assert.ok(f.resolveWorkspaceFile(id, 'site/index.html'));
  assert.ok(f.resolveWorkspaceFile(id, '/site/index.html'));
  for (const bad of ['../m-write/site/index.html', 'site', 'site/missing.html', 'site/../../x.txt', '']) assert.equal(f.resolveWorkspaceFile(id, bad), null, bad);
});
