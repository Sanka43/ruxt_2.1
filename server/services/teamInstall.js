import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { extractArchiveSafely } from './safeArchive.js';
import { validateAgentManifest } from './manifestValidator.js';
import { assertRemotePackageSafe, MAX_BUNDLE_BYTES, MAX_PACKAGE_BYTES } from './remoteCatalog.js';
import { describePermissions } from './packageMeta.js';

// Installing a whole team from a .ruxtteam bundle (a tar with team.json and packages/<slug>.ruxt).
// The flow is preview first, then commit, and it is all-or-nothing:
//   1. readBundle    - extract the bundle (entry names validated) and check every member file against team.json
//   2. stageMembers  - extract each member into a staging folder and run the same manifest and safety checks as a
//                      remote single-agent install (no MCP servers, no desktop control, no scripts)
//   3. the user sees what each agent may do, then commitStaged copies them all into the agents folder, or none.
// The bundle is untrusted input whether it came from the catalog or from a file the user picked.

export const MAX_TEAM_MEMBERS = 25;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const TEAM_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const RESERVED = new Set(['ruxt', 'packages']);
const MAX_TEAM_JSON_BYTES = 1024 * 1024;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Validates team.json. Throws an Error with a readable message. */
export function parseTeamJson(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('team.json must be an object');
  const id = str(json.id, 41);
  if (!TEAM_ID_RE.test(id)) throw new Error('team.json: invalid team id');
  const list = Array.isArray(json.members) ? json.members : [];
  if (!list.length) throw new Error('team.json: the team has no members');
  if (list.length > MAX_TEAM_MEMBERS) throw new Error(`team.json: more than ${MAX_TEAM_MEMBERS} members`);
  const seen = new Set();
  const members = list.map((m) => {
    const slug = str(m?.slug, 64);
    if (!SLUG_RE.test(slug) || RESERVED.has(slug)) throw new Error(`team.json: invalid member slug "${slug}"`);
    if (seen.has(slug)) throw new Error(`team.json: duplicate member "${slug}"`);
    seen.add(slug);
    if (m.file !== `packages/${slug}.ruxt`) throw new Error(`team.json: ${slug} must use file packages/${slug}.ruxt`);
    const sha = str(m.sha256, 64).toLowerCase();
    const size = Number(m.size);
    if (!SHA_RE.test(sha)) throw new Error(`team.json: ${slug} has no valid sha256`);
    if (!Number.isInteger(size) || size <= 0 || size > MAX_PACKAGE_BYTES) throw new Error(`team.json: ${slug} has an invalid size`);
    return { slug, name: str(m.name, 80) || slug, role: str(m.role, 120), version: str(m.version, 20), file: m.file, sha256: sha, size };
  });
  const lead = str(json.lead, 64);
  return { id, name: str(json.name, 80) || id, description: str(json.description, 600), lead: seen.has(lead) ? lead : members[0].slug, members };
}

/**
 * Extracts the bundle into workDir and verifies every member file against team.json.
 * @returns {{team: object, packageFile: (slug: string) => string}}
 */
export function readBundle(bundleFile, workDir) {
  const size = fs.statSync(bundleFile).size;
  if (size > MAX_BUNDLE_BYTES) throw new Error('team file is too large');
  extractArchiveSafely(bundleFile, workDir);
  const teamFile = path.join(workDir, 'team.json');
  if (!fs.existsSync(teamFile) || fs.statSync(teamFile).size > MAX_TEAM_JSON_BYTES) throw new Error('team file has no valid team.json');
  let json;
  try { json = JSON.parse(fs.readFileSync(teamFile, 'utf8')); } catch (_) { throw new Error('team.json is not valid JSON'); }
  const team = parseTeamJson(json);
  for (const m of team.members) {
    const file = path.join(workDir, m.file);
    let st;
    try { st = fs.lstatSync(file); } catch (_) { throw new Error(`${m.slug}: package is missing from the team file`); }
    if (!st.isFile()) throw new Error(`${m.slug}: package is not a regular file`);
    if (st.size !== m.size) throw new Error(`${m.slug}: package size does not match team.json`);
    if (sha256(fs.readFileSync(file)) !== m.sha256) throw new Error(`${m.slug}: package checksum does not match team.json`);
  }
  return { team, packageFile: (slug) => path.join(workDir, 'packages', `${slug}.ruxt`) };
}

// An archive made with a top-level folder extracts to <dir>/<name>/manifest.json; move it up one level.
function flatten(dir) {
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return;
  const subs = fs.readdirSync(dir).filter((n) => fs.statSync(path.join(dir, n)).isDirectory());
  for (const sub of subs) {
    const cand = path.join(dir, sub);
    if (!fs.existsSync(path.join(cand, 'manifest.json'))) continue;
    for (const item of fs.readdirSync(cand)) fs.renameSync(path.join(cand, item), path.join(dir, item));
    fs.rmdirSync(cand);
    return;
  }
}

/**
 * Extracts every member that is not installed yet into stageRoot/<slug> and checks it.
 * @param {Set<string>} installed slugs that already exist and are skipped
 * @param {Record<string,string>} [expectedSha] optional catalog hashes; a mismatch is a problem
 * @returns {{ready: object[], skipped: string[], problems: string[]}}
 */
export function stageMembers(team, packageFile, stageRoot, installed = new Set(), expectedSha = {}) {
  const ready = [];
  const skipped = [];
  const problems = [];
  for (const m of team.members) {
    if (installed.has(m.slug)) { skipped.push(m.slug); continue; }
    if (expectedSha[m.slug] && expectedSha[m.slug] !== m.sha256) { problems.push(`${m.slug}: does not match the catalog; refusing to install`); continue; }
    const dir = path.join(stageRoot, m.slug);
    try {
      extractArchiveSafely(packageFile(m.slug), dir);
      flatten(dir);
    } catch (err) {
      problems.push(`${m.slug}: ${err.message}`);
      continue;
    }
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')); } catch (_) {}
    if (!manifest) { problems.push(`${m.slug}: manifest.json is missing or invalid`); continue; }
    const verdict = validateAgentManifest(manifest, dir);
    const found = [...verdict.errors, ...assertRemotePackageSafe(dir, manifest, m.slug)];
    if (found.length) { problems.push(...found.map((p) => `${m.slug}: ${p}`)); continue; }
    ready.push({ slug: m.slug, dir, manifest, version: m.version, access: describePermissions(manifest) });
  }
  return { ready, skipped, problems };
}

/** Copies all staged agents into agentsDir, or none: if anything fails the ones already copied are removed. */
export function commitStaged(ready, agentsDir) {
  const created = [];
  try {
    fs.mkdirSync(agentsDir, { recursive: true });
    for (const r of ready) {
      const dest = path.join(agentsDir, r.slug);
      if (fs.existsSync(dest)) throw new Error(`${r.slug} was installed in the meantime`);
      fs.cpSync(r.dir, dest, { recursive: true });
      created.push(dest);
    }
  } catch (err) {
    for (const d of created) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
    throw err;
  }
  return created;
}

/** Holds staged teams between the preview and the user's confirmation. Single use, expires on its own. */
export function createStagingStore({ ttlMs = 10 * 60 * 1000, now = () => Date.now() } = {}) {
  const items = new Map();
  const cleanup = (item) => { try { fs.rmSync(item.workDir, { recursive: true, force: true }); } catch (_) {} };
  const sweep = () => {
    for (const [token, item] of items) {
      if (item.expires <= now()) { items.delete(token); cleanup(item); }
    }
  };
  return {
    put(item) {
      sweep();
      const token = crypto.randomBytes(16).toString('hex');
      items.set(token, { ...item, expires: now() + ttlMs });
      return token;
    },
    take(token) {
      sweep();
      const item = items.get(String(token));
      if (!item) return null;
      items.delete(String(token));
      return item;
    },
    discard(item) { cleanup(item); },
    size() { sweep(); return items.size; }
  };
}

export const makeWorkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ruxt-team-'));
