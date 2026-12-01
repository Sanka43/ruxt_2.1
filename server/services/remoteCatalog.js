import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// Remote agent catalog (the public SYNTARA-agents repo on GitHub Pages).
//
// The catalog is a list of agents plus a SHA-256 for each .ruxt package. Trust rules:
//  - the catalog and every package must come from the same HTTPS origin (localhost http is allowed for tests);
//  - a package is only used if its bytes hash to the catalog's sha256 and stay under the size cap;
//  - the app still validates the manifest and rejects code-running packages (see assertRemotePackageSafe),
//    so a bad catalog entry cannot install an agent that runs scripts or drives the desktop.
// Every failure degrades to "no remote agents"; the bundled catalog keeps working offline.

export const DEFAULT_CATALOG_URL = 'https://sanka43.github.io/SYNTARA-agents/catalog.json';
export const MAX_CATALOG_BYTES = 1024 * 1024;
export const MAX_PACKAGE_BYTES = 5 * 1024 * 1024;
export const MAX_BUNDLE_BYTES = 25 * 1024 * 1024;
const TEAM_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const FETCH_TIMEOUT_MS = 8000;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const RESERVED = new Set(['ruxt', 'packages']);
const BLOCKED_EXT = new Set(['.exe', '.dll', '.bat', '.cmd', '.ps1', '.sh', '.py', '.js', '.mjs', '.cjs', '.vbs', '.msi', '.jar', '.com', '.scr', '.lnk', '.so', '.dylib']);

/** URL of the remote catalog, or null when disabled (RUXT_CATALOG_URL=off). */
export function getCatalogUrl(env = process.env) {
  const v = env.RUXT_CATALOG_URL;
  if (v === undefined || v === '') return DEFAULT_CATALOG_URL;
  if (/^(off|none|false|0)$/i.test(v)) return null;
  return v;
}

function isAllowedUrl(u) {
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
}

function sameOriginUrl(rel, base) {
  try {
    const u = new URL(rel, base);
    if (!isAllowedUrl(u) || u.origin !== new URL(base).origin) return null;
    return u.toString();
  } catch (_) {
    return null;
  }
}

const str = (v, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Turns the raw catalog JSON into safe entries. Invalid entries are dropped, never repaired. */
export function parseCatalog(json, baseUrl) {
  const list = Array.isArray(json?.agents) ? json.agents : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const slug = str(raw.slug, 64);
    if (!SLUG_RE.test(slug) || RESERVED.has(slug) || seen.has(slug)) continue;
    const name = str(raw.name, 80);
    const role = str(raw.role, 120);
    const version = str(raw.version, 20);
    const sha = str(raw.sha256, 64).toLowerCase();
    const url = sameOriginUrl(str(raw.url, 300), baseUrl);
    const size = Number(raw.size);
    if (!name || !role || !VERSION_RE.test(version) || !SHA_RE.test(sha) || !url) continue;
    if (!Number.isFinite(size) || size <= 0 || size > MAX_PACKAGE_BYTES) continue;
    seen.add(slug);
    out.push({
      slug, name, role, version, sha256: sha, url, size,
      headline: str(raw.headline, 200) || role,
      bio: str(raw.bio, 600) || str(raw.headline, 200) || role,
      category: str(raw.category, 60) || 'Community',
      // Agents that run code are website-download only: the app's remote install never accepts them.
      runsCode: raw.runsCode === true,
      team: str(raw.team, 60) || null,
      tags: Array.isArray(raw.tags) ? raw.tags.map((t) => str(t, 40)).filter(Boolean).slice(0, 12) : [],
      avatar: raw.avatar ? sameOriginUrl(str(raw.avatar, 300), baseUrl) : null
    });
  }
  return out;
}

/** Teams listed in the catalog (each is one .ruxtteam bundle). Invalid entries are dropped. */
export function parseTeams(json, baseUrl) {
  const list = Array.isArray(json?.teams) ? json.teams : [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const id = str(raw.id, 41);
    const url = sameOriginUrl(str(raw.bundle, 300), baseUrl);
    const sha = str(raw.sha256, 64).toLowerCase();
    const size = Number(raw.size);
    const members = Array.isArray(raw.members) ? raw.members.map((m) => str(m, 64)).filter((m) => SLUG_RE.test(m) && !RESERVED.has(m)) : [];
    if (!TEAM_ID_RE.test(id) || seen.has(id) || !url || !SHA_RE.test(sha)) continue;
    if (!Number.isFinite(size) || size <= 0 || size > MAX_BUNDLE_BYTES) continue;
    if (!members.length || members.length > 25 || new Set(members).size !== members.length) continue;
    const lead = str(raw.lead, 64);
    seen.add(id);
    out.push({
      id, name: str(raw.name, 80) || id, description: str(raw.description, 600),
      lead: members.includes(lead) ? lead : members[0], members, count: members.length,
      url, sha256: sha, size,
      permissions: { network: raw.permissions?.network === true, shell: raw.permissions?.shell === true }
    });
  }
  return out;
}

async function fetchLimited(fetchImpl, url, maxBytes, timeoutMs = FETCH_TIMEOUT_MS) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctl.signal, redirect: 'follow', headers: { Accept: '*/*' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // A redirect must not leave the origin we trusted.
    if (res.url && new URL(res.url).origin !== new URL(url).origin) throw new Error('redirected to another origin');
    const declared = Number(res.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('response too large');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('response too large');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

function readCache(cacheFile) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (c && typeof c.fetchedAt === 'number' && c.json) return c;
  } catch (_) {}
  return null;
}

/**
 * @returns {Promise<{agents: object[], source: 'network'|'cache'|'stale-cache'|'disabled'|'none', error?: string}>}
 * Never throws.
 */
export async function loadRemoteCatalog({
  url = getCatalogUrl(), cacheFile = null, ttlMs = DEFAULT_TTL_MS, fetchImpl = globalThis.fetch, now = Date.now(), force = false
} = {}) {
  if (!url) return { agents: [], teams: [], source: 'disabled' };
  if (typeof fetchImpl !== 'function') return { agents: [], teams: [], source: 'none', error: 'fetch is not available' };

  const cached = cacheFile ? readCache(cacheFile) : null;
  if (!force && cached && cached.url === url && now - cached.fetchedAt < ttlMs) {
    return { agents: parseCatalog(cached.json, url), teams: parseTeams(cached.json, url), source: 'cache' };
  }
  try {
    const buf = await fetchLimited(fetchImpl, url, MAX_CATALOG_BYTES);
    const json = JSON.parse(buf.toString('utf8'));
    const agents = parseCatalog(json, url);
    const teams = parseTeams(json, url);
    if (cacheFile) {
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
        fs.writeFileSync(cacheFile, JSON.stringify({ url, fetchedAt: now, json }));
      } catch (_) {}
    }
    return { agents, teams, source: 'network' };
  } catch (err) {
    if (cached && cached.url === url) return { agents: parseCatalog(cached.json, url), teams: parseTeams(cached.json, url), source: 'stale-cache', error: err.message };
    return { agents: [], teams: [], source: 'none', error: err.message };
  }
}

/** Downloads one package, checks its SHA-256, and writes it to destFile. Throws on any mismatch. */
export async function downloadRemotePackage(entry, destFile, { fetchImpl = globalThis.fetch, maxBytes = MAX_PACKAGE_BYTES } = {}) {
  const buf = await fetchLimited(fetchImpl, entry.url, Math.min(entry.size, maxBytes), 30000);
  if (buf.length !== entry.size) throw new Error(`downloaded size ${buf.length} does not match catalog size ${entry.size}`);
  const actual = crypto.createHash('sha256').update(buf).digest('hex');
  if (actual !== entry.sha256) throw new Error('package checksum does not match the catalog; refusing to install');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(destFile, buf);
  return destFile;
}

/**
 * Extra checks for packages that came from the remote catalog, run on the extracted folder.
 * Returns a list of problems (empty = safe to keep).
 */
export function assertRemotePackageSafe(dir, manifest, slug) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object') return ['manifest.json is missing or invalid'];
  if (manifest.slug !== undefined && manifest.slug !== slug) problems.push(`manifest slug "${manifest.slug}" does not match "${slug}"`);
  if (manifest.mcpServers && Object.keys(manifest.mcpServers).length) problems.push('remote agents may not declare MCP servers');
  if (manifest.app) problems.push('remote agents may not drive desktop apps');
  if (manifest.permissions && !Array.isArray(manifest.permissions) && manifest.permissions.desktopControl === true) problems.push('remote agents may not use desktop control');

  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) { problems.push(`${path.relative(dir, full)}: symlink`); continue; }
      if (st.isDirectory()) { walk(full); continue; }
      if (BLOCKED_EXT.has(path.extname(name).toLowerCase())) problems.push(`${path.relative(dir, full)}: executable/script file`);
    }
  };
  walk(dir);
  return problems;
}
