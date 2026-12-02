import fs from 'fs';
import path from 'path';
import { missionDir } from './stepRunner.js';

/**
 * The team's shared workspace for one mission.
 * Agents that can only answer in text (no tools) still deliver real files: they write
 *     <<<FILE site/index.html>>>
 *     ...content...
 *     <<<END FILE>>>
 * and the system saves them here. Everything is checked: paths stay inside the workspace, only
 * plain text/web file types are accepted, and sizes are bounded.
 */

export const MAX_FILES_PER_STEP = 40;
export const MAX_FILE_BYTES = 400_000;
const MAX_LIST = 500;

const TEXT_EXT = new Set(['html', 'htm', 'css', 'js', 'mjs', 'cjs', 'json', 'svg', 'txt', 'md', 'csv', 'xml', 'yml', 'yaml', 'sql', 'ts', 'tsx', 'jsx', 'py', 'toml', 'ini', 'conf', 'sh', 'ejs', 'vue', 'map', 'webmanifest']);
const SPECIAL_NAMES = new Set(['dockerfile', 'makefile', 'license', '.gitignore', '.dockerignore', '.env.example', '.editorconfig']);
// stored as plain text but never something a double-click would run
const FORBIDDEN_EXT = new Set(['exe', 'bat', 'cmd', 'ps1', 'dll', 'msi', 'com', 'scr', 'jar', 'vbs', 'lnk']);

// An update to a finished mission works on the SAME files, so a mission id may map to another id's workspace.
let workspaceOwner = (id) => id;
export function setWorkspaceOwnerResolver(fn) { workspaceOwner = typeof fn === 'function' ? fn : (id) => id; }
export const workspaceDir = (missionId) => path.join(missionDir(workspaceOwner(missionId) || missionId), 'workspace');

/** A safe relative path inside the workspace, or an Error saying why not. */
export function cleanRelPath(raw) {
  let p = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) throw new Error('empty path');
  if (p.length > 200) throw new Error('path is too long');
  if (/^([a-zA-Z]:|\/)/.test(p)) throw new Error('absolute paths are not allowed');
  if (/[\0<>:"|?*]/.test(p)) throw new Error('path has characters that are not allowed');
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) throw new Error('path must stay inside the workspace');
  const name = parts[parts.length - 1].toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (FORBIDDEN_EXT.has(ext)) throw new Error(`.${ext} files are not allowed`);
  if (!TEXT_EXT.has(ext) && !SPECIAL_NAMES.has(name)) throw new Error(`file type "${ext || name}" is not allowed (text and web files only)`);
  return parts.join('/');
}

const BLOCK = /<<<FILE[ \t]+([^\r\n>]+?)[ \t]*>>>[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*<<<END FILE>>>/g;

/** Models often wrap file content in a Markdown fence; the fence is not part of the file. */
function unfence(content) {
  const m = /^\s*```[\w+-]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(content);
  return m ? m[1] : content;
}

export function extractFiles(text) {
  const out = [];
  const s = String(text ?? '');
  BLOCK.lastIndex = 0;
  let m;
  while ((m = BLOCK.exec(s))) out.push({ path: m[1].trim(), content: unfence(m[2]) });
  return out;
}

/** Saves the files; later files with the same path replace earlier ones. Never throws for one bad file. */
export function writeFiles(missionId, files) {
  const root = workspaceDir(missionId);
  const written = [], rejected = [];
  for (const f of (files || []).slice(0, MAX_FILES_PER_STEP)) {
    try {
      const rel = cleanRelPath(f.path);
      const bytes = Buffer.byteLength(f.content, 'utf8');
      if (bytes > MAX_FILE_BYTES) throw new Error(`file is larger than ${Math.round(MAX_FILE_BYTES / 1000)} KB`);
      const abs = path.resolve(root, rel);
      if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('path must stay inside the workspace');
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.content, 'utf8');
      written.push({ path: rel, bytes });
    } catch (err) {
      rejected.push({ path: String(f.path).slice(0, 120), reason: err.message });
    }
  }
  for (const f of (files || []).slice(MAX_FILES_PER_STEP)) rejected.push({ path: String(f.path).slice(0, 120), reason: `more than ${MAX_FILES_PER_STEP} files in one step` });
  return { written, rejected };
}

/** The answer without the file bodies (they are in the workspace), so hand-offs stay readable. */
export function stripFileBlocks(text, result = { written: [], rejected: [] }) {
  const note = new Map(result.written.map((w) => [w.path, `[file saved: ${w.path} (${w.bytes} bytes)]`]));
  let i = 0;
  return String(text ?? '').replace(BLOCK, (_all, p) => {
    i += 1;
    const rel = (() => { try { return cleanRelPath(p); } catch (_) { return null; } })();
    if (rel && note.has(rel)) return note.get(rel);
    const bad = result.rejected.find((r) => r.path === String(p).trim().slice(0, 120));
    return `[file NOT saved: ${String(p).trim().slice(0, 120)}${bad ? ` (${bad.reason})` : ''}]`;
  });
}

/** `STATUS: DONE` or `STATUS: BLOCKED - reason`, the last one wins. null when the agent did not say. */
export function parseStatus(text) {
  const all = [...String(text ?? '').matchAll(/^[ \t>*_`#-]*STATUS[ \t]*:[ \t]*\**[ \t]*(DONE|BLOCKED)\b[ \t:*_`-]*(.*)$/gim)];
  if (!all.length) return null;
  const last = all[all.length - 1];
  return { state: last[1].toUpperCase(), reason: String(last[2] || '').replace(/[*_`]+/g, '').trim().slice(0, 500) };
}

/** Everything in the workspace, relative paths, newest layout first. */
export function listWorkspace(missionId) {
  const root = workspaceDir(missionId);
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (out.length >= MAX_LIST) return;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) { try { out.push({ path: path.relative(root, abs).split(path.sep).join('/'), bytes: fs.statSync(abs).size }); } catch (_) { /* vanished */ } }
    }
  };
  walk(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** The page a person should open first: site/index.html, index.html, or any .html. */
export function siteEntry(files) {
  const paths = (files || []).map((f) => f.path);
  return ['site/index.html', 'index.html', 'public/index.html', 'dist/index.html'].find((p) => paths.includes(p))
    || paths.find((p) => /(^|\/)index\.html?$/i.test(p))
    || paths.find((p) => /\.html?$/i.test(p)) || null;
}

/** Files already in the workspace, with the content of the small ones, for the next teammate's brief. */
export function workspaceSnapshot(missionId, { fileLimit = 40000, totalLimit = 120000 } = {}) {
  const root = workspaceDir(missionId);
  let budget = totalLimit;
  return listWorkspace(missionId).map((f) => {
    let content = null;
    if (f.bytes <= fileLimit && budget >= f.bytes && !/\.(map|svg)$/i.test(f.path)) {
      try { content = fs.readFileSync(path.join(root, f.path), 'utf8'); budget -= f.bytes; } catch (_) { content = null; }
    }
    return { ...f, content };
  });
}

/** Resolves a URL path to a real file inside the workspace, or null. */
export function resolveWorkspaceFile(missionId, rel) {
  try {
    const clean = cleanRelPath(String(rel || '').replace(/^\/+/, ''));
    const root = workspaceDir(missionId);
    const abs = path.resolve(root, clean);
    if (!abs.startsWith(root + path.sep)) return null;
    return fs.existsSync(abs) && fs.statSync(abs).isFile() ? abs : null;
  } catch (_) { return null; }
}
