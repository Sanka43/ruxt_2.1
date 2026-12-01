import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractArchiveSafely, createArchive } from '../services/safeArchive.js';
import { CATALOG } from '../data/marketplaceCatalog.js';
import { sha256, describePermissions } from '../services/packageMeta.js';
import { validateAgentManifest } from '../services/manifestValidator.js';
import db from '../db.js';
import { invalidateAgentsCache } from './agents.js';
import { loadRemoteCatalog, downloadRemotePackage, assertRemotePackageSafe, MAX_BUNDLE_BYTES } from '../services/remoteCatalog.js';
import { readBundle, stageMembers, commitStaged, createStagingStore, makeWorkDir } from '../services/teamInstall.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appRootDir = path.resolve(__dirname, '../..');
const isPackaged = __dirname.includes('app.asar');
const writableDataDir = process.env.RUXT_DATA_DIR || (process.env.APPDATA ? path.join(process.env.APPDATA, 'RuXt', 'data') : path.resolve(appRootDir, 'data'));

const router = Router();
const userAgentsDir = path.join(writableDataDir, 'agents');

function resolveBundledAgentsDir() {
  if (process.env.RUXT_AGENTS_DIR && fs.existsSync(process.env.RUXT_AGENTS_DIR)) {
    return process.env.RUXT_AGENTS_DIR;
  }
  const candidates = [
    path.resolve(appRootDir, 'agents'),
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'agents') : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'agents') : null,
    path.join(process.cwd(), 'agents')
  ].filter(Boolean);

  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return path.resolve(appRootDir, 'agents');
}

const bundledAgentsDir = resolveBundledAgentsDir();

function resolvePackagesDir() {
  if (process.env.RUXT_PACKAGES_DIR && fs.existsSync(process.env.RUXT_PACKAGES_DIR)) {
    return process.env.RUXT_PACKAGES_DIR;
  }
  const candidates = [
    path.join(bundledAgentsDir, 'packages'),
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'agents', 'packages') : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'agents', 'packages') : null,
    path.resolve(appRootDir, 'agents', 'packages'),
    path.join(userAgentsDir, 'packages')
  ].filter(Boolean);

  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  // The bundle no longer ships agents/packages; fall back to a writable per-user dir.
  return path.join(userAgentsDir, 'packages');
}

const packagesDir = resolvePackagesDir();
const agentsDir = userAgentsDir; // newly installed agents should always be saved to userAgentsDir
const avatarsDir = isPackaged ? path.join(writableDataDir, 'agent-avatars') : path.resolve(appRootDir, 'public', 'agent-avatars');

function isValidSlug(slug) {
  return typeof slug === 'string' && /^[a-z0-9_-]+$/i.test(slug) && slug !== 'packages' && !slug.includes('..');
}

// Helper to check if agent is installed locally
function isAgentInstalled(slug) {
  if (slug === 'ruxt') return true;
  const inUser = path.join(userAgentsDir, slug);
  if (fs.existsSync(inUser) && (fs.existsSync(path.join(inUser, 'manifest.json')) || fs.existsSync(path.join(inUser, 'agent.md')))) {
    return true;
  }
  return false;
}

const AVATAR_EXTS = ['.png', '.jpg', '.jpeg', '.svg', '.webp'];

function resolveAgentAvatar(slug, targetDir = null) {
  for (const ext of AVATAR_EXTS) {
    if (fs.existsSync(path.join(avatarsDir, `${slug}${ext}`))) {
      return `/agent-avatars/${slug}${ext}`;
    }
  }
  if (targetDir) {
    for (const ext of AVATAR_EXTS) {
      const local = path.join(targetDir, `avatar${ext}`);
      if (fs.existsSync(local)) {
        try {
          if (!fs.existsSync(avatarsDir)) fs.mkdirSync(avatarsDir, { recursive: true });
          fs.copyFileSync(local, path.join(avatarsDir, `${slug}${ext}`));
          return `/agent-avatars/${slug}${ext}`;
        } catch (_) {}
      }
    }
  }
  return '/ruxt-logo.png';
}

function copyLocalAvatarIfPresent(targetDir, slug) {
  if (!fs.existsSync(targetDir)) return null;
  for (const ext of AVATAR_EXTS) {
    const local = path.join(targetDir, `avatar${ext}`);
    if (fs.existsSync(local)) {
      try {
        if (!fs.existsSync(avatarsDir)) fs.mkdirSync(avatarsDir, { recursive: true });
        fs.copyFileSync(local, path.join(avatarsDir, `${slug}${ext}`));
        return `/agent-avatars/${slug}${ext}`;
      } catch (_) {}
    }
  }
  return null;
}

// Helper to archive/pack an agent folder into a standard .ruxt package
function packAgent(slug) {
  const targetDir = path.join(agentsDir, slug);
  if (!fs.existsSync(targetDir)) {
    throw new Error(`Agent directory for ${slug} does not exist`);
  }
  if (!fs.existsSync(packagesDir)) {
    fs.mkdirSync(packagesDir, { recursive: true });
  }
  const outPackage = path.join(packagesDir, `${slug}.ruxt`);
  createArchive(targetDir, outPackage);
  return outPackage;
}

const remoteCacheFile = path.join(writableDataDir, 'remote-catalog.json');
const remotePackagesDir = path.join(writableDataDir, 'remote-packages');

// 1. List all catalog agents + remote catalog agents + custom installed agents with installation status
router.get('/agents', async (req, res) => {
  try {
    // The marketplace lists only what the remote catalog (GitHub Pages) publishes, plus agents the
    // user built locally. The old built-in CATALOG is no longer shown. Offline means no remote agents.
    const list = [];
    const remote = await loadRemoteCatalog({ cacheFile: remoteCacheFile, force: req.query.refresh === '1' });
    for (const r of remote.agents) {
      if (list.some(a => a.slug === r.slug)) continue;
      if (r.runsCode) continue; // code-running agents are imported from the website, not hired remotely
      list.push({
        slug: r.slug,
        name: r.name,
        role: r.role,
        headline: r.headline,
        category: r.category,
        experience: 'Catalog',
        isLeader: false,
        isRemote: true,
        rating: null,
        reviews: 0,
        avatar: r.avatar || '/ruxt-logo.png',
        bio: r.bio,
        skills: r.tags.length ? r.tags : ['Task Execution'],
        packageFile: `${r.slug}.ruxt`,
        version: r.version,
        featured: false,
        isInstalled: isAgentInstalled(r.slug)
      });
    }

    // Discover any custom or dynamically built agents in agentsDir
    if (fs.existsSync(agentsDir)) {
      const entries = fs.readdirSync(agentsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const slug = entry.name;
        if (slug.startsWith('.') || slug === 'packages' || slug === 'ruxt') continue;

        // If already listed from the remote catalog, skip
        if (list.some(a => a.slug === slug)) continue;

        const targetDir = path.join(agentsDir, slug);
        let manifest = {};
        const manifestPath = path.join(targetDir, 'manifest.json');
        if (fs.existsSync(manifestPath)) {
          try {
            manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          } catch (_) {}
        }

        const agentName = manifest.name || slug;
        const agentRole = manifest.role || 'Specialist Agent';
        const headline = manifest.headline || manifest.description || `${agentName} - Custom AI Specialist`;
        const category = manifest.category || 'Custom & Community';

        list.push({
          slug,
          name: agentName,
          role: agentRole,
          headline,
          category,
          experience: manifest.experience || 'Custom',
          isLeader: false,
          isCustom: true,
          rating: manifest.rating || 5.0,
          reviews: manifest.reviews || 1,
          avatar: resolveAgentAvatar(slug, targetDir),
          bio: manifest.description || `Custom agent ${agentName} built in RuXt Studio.`,
          skills: manifest.skills || (manifest.capabilities || ['Task Execution']),
          packageFile: `${slug}.ruxt`,
          version: manifest.version || '1.0.0',
          featured: false,
          isInstalled: true
        });
      }
    }

    res.json({
      success: true,
      count: list.length,
      agents: list,
      remoteCatalog: { source: remote.source, count: remote.agents.length, error: remote.error || null }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Download or export .ruxt package file
router.get('/download/:slug', (req, res) => {
  const { slug } = req.params;
  if (!isValidSlug(slug)) {
    return res.status(400).json({ error: 'Invalid agent slug identifier' });
  }
  const candidateNames = [`${slug}.ruxt`, `${slug}.🔰`, `${slug}.zip`];
  let packagePath = null;
  const searchDirs = [
    packagesDir,
    path.join(bundledAgentsDir, 'packages'),
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'agents', 'packages') : null,
    process.resourcesPath ? path.join(process.resourcesPath, 'agents', 'packages') : null,
    path.resolve(appRootDir, 'agents', 'packages'),
    path.join(userAgentsDir, 'packages')
  ].filter(Boolean);

  for (const sDir of searchDirs) {
    if (!fs.existsSync(sDir)) continue;
    for (const name of candidateNames) {
      const p = path.join(sDir, name);
      if (fs.existsSync(p)) {
        packagePath = p;
        break;
      }
    }
    if (packagePath) break;
  }

  // If not found in packagesDir, auto-pack from agentsDir on the fly!
  if (!packagePath && fs.existsSync(path.join(agentsDir, slug))) {
    try {
      packagePath = packAgent(slug);
    } catch (e) {
      console.warn(`Could not auto-pack ${slug}:`, e.message);
    }
  }

  if (!packagePath || !fs.existsSync(packagePath)) {
    return res.status(404).json({ error: `Package for ${slug} not found.` });
  }

  try { res.setHeader('X-Content-SHA256', sha256(packagePath)); } catch (_) {}
  res.download(packagePath, `${slug}.ruxt`);
});

// 2b. What an installed agent is allowed to do (read from its manifest)
router.get('/permissions/:slug', (req, res) => {
  const { slug } = req.params;
  if (!isValidSlug(slug)) return res.status(400).json({ error: 'Invalid agent slug identifier' });
  const dirs = [path.join(agentsDir, slug), path.join(bundledAgentsDir, slug)];
  for (const dir of dirs) {
    const manifestPath = path.join(dir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      return res.json({ success: true, slug, access: describePermissions(manifest) });
    } catch (err) {
      return res.status(422).json({ success: false, error: 'manifest.json is not valid JSON' });
    }
  }
  res.status(404).json({ success: false, error: 'Agent not found' });
});

// 3. Install agent from local package archive
router.post('/install', async (req, res) => {
  let fromRemote = false;
  try {
    const { slug } = req.body;
    if (!isValidSlug(slug)) {
      return res.status(400).json({ error: 'Invalid agent slug identifier' });
    }

    const candidateNames = [`${slug}.ruxt`, `${slug}.🔰`, `${slug}.zip`];
    let packagePath = null;
    const searchDirs = [
      packagesDir,
      path.join(bundledAgentsDir, 'packages'),
      process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'agents', 'packages') : null,
      process.resourcesPath ? path.join(process.resourcesPath, 'agents', 'packages') : null,
      path.resolve(appRootDir, 'agents', 'packages'),
      path.join(userAgentsDir, 'packages')
    ].filter(Boolean);

    for (const sDir of searchDirs) {
      if (!fs.existsSync(sDir)) continue;
      for (const name of candidateNames) {
        const p = path.join(sDir, name);
        if (fs.existsSync(p)) {
          packagePath = p;
          break;
        }
      }
      if (packagePath) break;
    }

    // Not bundled: look in the remote catalog and download it (size-capped, SHA-256 verified).
    if (!packagePath) {
      const remote = await loadRemoteCatalog({ cacheFile: remoteCacheFile });
      const entry = remote.agents.find(a => a.slug === slug);
      if (entry) {
        try {
          packagePath = await downloadRemotePackage(entry, path.join(remotePackagesDir, `${slug}-${entry.sha256.slice(0, 12)}.ruxt`));
          fromRemote = true;
        } catch (dlErr) {
          return res.status(502).json({ success: false, error: `Download failed: ${dlErr.message}` });
        }
      }
    }

    if (!packagePath) {
      return res.status(404).json({ error: `Package ${slug}.ruxt not found in repository.` });
    }

    const targetDir = path.join(agentsDir, slug);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // Extract package (validated, no shell)
    try {
      extractArchiveSafely(packagePath, targetDir);

      const nestedDir = path.join(targetDir, slug);
      if (fs.existsSync(nestedDir) && fs.statSync(nestedDir).isDirectory()) {
        const nestedItems = fs.readdirSync(nestedDir);
        for (const item of nestedItems) {
          const srcItem = path.join(nestedDir, item);
          const dstItem = path.join(targetDir, item);
          if (fs.existsSync(dstItem)) fs.rmSync(dstItem, { recursive: true, force: true });
          fs.renameSync(srcItem, dstItem);
        }
        try { fs.rmdirSync(nestedDir); } catch (_) {}
      }
    } catch (extractErr) {
      throw new Error(`Failed to extract package: ${extractErr.message}`);
    }

    // Ensure public avatar exists if agent has avatar (.png, .jpg, .svg)
    const installedAvatar = copyLocalAvatarIfPresent(targetDir, slug) || resolveAgentAvatar(slug);

    // Read manifest or create default
    let manifest = {};
    const manifestPath = path.join(targetDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (_) {}
    }

    if (fromRemote) {
      const verdict = validateAgentManifest(manifest, targetDir);
      const problems = [...verdict.errors, ...assertRemotePackageSafe(targetDir, manifest, slug)];
      if (problems.length) {
        fs.rmSync(targetDir, { recursive: true, force: true });
        return res.status(422).json({ success: false, error: `Package rejected: ${problems.join('; ')}` });
      }
    }

    const catalogEntry = CATALOG.find(c => c.slug === slug) || {};
    const agentName = manifest.name || catalogEntry.name || slug;
    const agentRole = manifest.role || catalogEntry.role || 'AI Specialist';
    const description = manifest.description || catalogEntry.headline || `Installed persona ${slug}`;

    // Upsert into database
    db.prepare(`
      INSERT INTO agents (id, name, slug, role, description, version, avatar, ui_entry, manifest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        description = excluded.description,
        avatar = excluded.avatar,
        manifest = excluded.manifest
    `).run(
      manifest.id || slug,
      agentName,
      slug,
      agentRole,
      description,
      manifest.version || '1.0.0',
      installedAvatar || resolveAgentAvatar(slug),
      '',
      JSON.stringify(manifest)
    );

    // Log activity
    db.prepare(`
      INSERT INTO activity_logs (type, message, details)
      VALUES ('install', ?, ?)
    `).run(`Hired and installed agent: ${agentName}`, JSON.stringify({ slug, role: agentRole }));

    // Invalidate agents cache so fresh scan occurs
    invalidateAgentsCache();

    res.json({
      success: true,
      message: `Successfully installed ${agentName}!`,
      access: describePermissions(manifest),
      agent: {
        id: manifest.id || slug,
        slug,
        name: agentName,
        role: agentRole,
        avatar: `/agent-avatars/${slug}.png`
      }
    });
  } catch (err) {
    console.error('Install error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3b. Teams: install a whole team (.ruxtteam bundle) at once. Preview first, then confirm; all members or none.
const teamStaging = createStagingStore();

function describeTeamMembers(team, staged, skipped) {
  const access = Object.fromEntries(staged.map((r) => [r.slug, r.access.summary]));
  return team.members.map((m) => ({
    slug: m.slug, name: m.name, role: m.role, version: m.version, isLead: m.slug === team.lead,
    status: skipped.includes(m.slug) ? 'installed' : 'install',
    access: access[m.slug] || []
  }));
}

// Teams in the remote catalog, with how many of their agents are already installed
router.get('/teams', async (req, res) => {
  try {
    const remote = await loadRemoteCatalog({ cacheFile: remoteCacheFile, force: req.query.refresh === '1' });
    const bySlug = Object.fromEntries(remote.agents.map((a) => [a.slug, a]));
    const teams = remote.teams.map((t) => {
      const members = t.members.map((slug) => ({
        slug, name: bySlug[slug]?.name || slug, role: bySlug[slug]?.role || '', version: bySlug[slug]?.version || '',
        installed: isAgentInstalled(slug)
      }));
      return {
        id: t.id, name: t.name, description: t.description, lead: t.lead, count: t.count, permissions: t.permissions, members,
        installedCount: members.filter((m) => m.installed).length
      };
    });
    res.json({ success: true, teams, remoteCatalog: { source: remote.source, error: remote.error || null } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/team-preview', async (req, res) => {
  const workDir = makeWorkDir();
  let keep = false;
  try {
    const { teamId, fileBase64 } = req.body || {};
    let bundleFile = path.join(workDir, 'bundle.ruxtteam');
    let expectedSha = {};
    let source = 'file';

    if (teamId) {
      if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(String(teamId))) return res.status(400).json({ success: false, error: 'Invalid team id' });
      const remote = await loadRemoteCatalog({ cacheFile: remoteCacheFile });
      const entry = remote.teams.find((t) => t.id === teamId);
      if (!entry) return res.status(404).json({ success: false, error: 'Team not found in the catalog' });
      try {
        await downloadRemotePackage(entry, bundleFile, { maxBytes: MAX_BUNDLE_BYTES });
      } catch (dlErr) {
        return res.status(502).json({ success: false, error: `Download failed: ${dlErr.message}` });
      }
      expectedSha = Object.fromEntries(remote.agents.map((a) => [a.slug, a.sha256]));
      source = 'catalog';
    } else if (typeof fileBase64 === 'string' && fileBase64) {
      const clean = fileBase64.includes(';base64,') ? fileBase64.split(';base64,').pop() : fileBase64;
      const buffer = Buffer.from(clean, 'base64');
      if (!buffer.length || buffer.length > MAX_BUNDLE_BYTES) return res.status(400).json({ success: false, error: 'Team file is empty or too large' });
      fs.writeFileSync(bundleFile, buffer);
    } else {
      return res.status(400).json({ success: false, error: 'Provide a teamId or a team file' });
    }

    const unpacked = path.join(workDir, 'bundle');
    const stagedRoot = path.join(workDir, 'staged');
    let team, ready, skipped, problems;
    try {
      const bundle = readBundle(bundleFile, unpacked);
      team = bundle.team;
      const installed = new Set(team.members.map((m) => m.slug).filter(isAgentInstalled));
      ({ ready, skipped, problems } = stageMembers(team, bundle.packageFile, stagedRoot, installed, expectedSha));
    } catch (bundleErr) {
      return res.status(400).json({ success: false, error: `Invalid team file: ${bundleErr.message}` });
    }
    if (problems.length) return res.status(422).json({ success: false, error: `Team rejected: ${problems.join('; ')}`, problems });
    if (!ready.length) return res.json({ success: true, token: null, team: { id: team.id, name: team.name, description: team.description, lead: team.lead }, members: describeTeamMembers(team, [], skipped), alreadyInstalled: true, source });

    const token = teamStaging.put({ workDir, team, ready, skipped });
    keep = true;
    res.json({
      success: true, token, source,
      team: { id: team.id, name: team.name, description: team.description, lead: team.lead },
      members: describeTeamMembers(team, ready, skipped)
    });
  } catch (err) {
    console.error('Team preview error:', err);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    if (!keep) { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {} }
  }
});

router.post('/team-install', (req, res) => {
  const item = teamStaging.take(req.body?.token);
  if (!item) return res.status(410).json({ success: false, error: 'This team install expired. Start it again.' });
  let dests = [];
  const installedSlugs = [];
  try {
    dests = commitStaged(item.ready, agentsDir);
    for (let i = 0; i < item.ready.length; i += 1) {
      const { slug, manifest } = item.ready[i];
      const avatar = copyLocalAvatarIfPresent(dests[i], slug) || resolveAgentAvatar(slug);
      db.prepare(`
        INSERT INTO agents (id, name, slug, role, description, version, avatar, ui_entry, manifest)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slug) DO UPDATE SET
          name = excluded.name, role = excluded.role, description = excluded.description,
          avatar = excluded.avatar, manifest = excluded.manifest
      `).run(manifest.id || slug, manifest.name || slug, slug, manifest.role || 'AI Specialist',
        manifest.description || `Installed persona ${slug}`, manifest.version || '1.0.0', avatar, '', JSON.stringify(manifest));
      installedSlugs.push(slug);
    }
    db.prepare("INSERT INTO activity_logs (type, message, details) VALUES ('install', ?, ?)")
      .run(`Hired team: ${item.team.name} (${installedSlugs.length} agents)`, JSON.stringify({ team: item.team.id, installed: installedSlugs, skipped: item.skipped }));
    invalidateAgentsCache();
    res.json({
      success: true,
      message: `Installed ${item.team.name}: ${installedSlugs.length} new agent${installedSlugs.length === 1 ? '' : 's'}${item.skipped.length ? `, ${item.skipped.length} already installed` : ''}.`,
      team: { id: item.team.id, name: item.team.name, lead: item.team.lead, members: item.team.members.map((m) => m.slug) },
      installed: installedSlugs,
      skipped: item.skipped
    });
  } catch (err) {
    console.error('Team install error:', err);
    // Undo everything this call added so a team is never left half-installed
    for (const d of dests) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} }
    for (const slug of installedSlugs) { try { db.prepare('DELETE FROM agents WHERE slug = ?').run(slug); } catch (_) {} }
    invalidateAgentsCache();
    res.status(500).json({ success: false, error: `Team install failed and was rolled back: ${err.message}` });
  } finally {
    teamStaging.discard(item);
  }
});

router.delete('/team-preview/:token', (req, res) => {
  const item = teamStaging.take(req.params.token);
  if (item) teamStaging.discard(item);
  res.json({ success: true });
});

// 4. Uninstall agent (Protected: cannot uninstall ruxt or packages)
router.delete('/uninstall/:slug', (req, res) => {
  try {
    const { slug } = req.params;
    if (!isValidSlug(slug)) {
      return res.status(400).json({ error: 'Invalid agent slug identifier' });
    }

    if (slug === 'ruxt') {
      return res.status(400).json({ error: 'Cannot uninstall RuXt: It is the Core Team Leader & Engine Orchestrator.' });
    }

    const targetDir = path.join(agentsDir, slug);
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }

    db.prepare('DELETE FROM agents WHERE slug = ?').run(slug);

    // Invalidate agents cache so fresh scan occurs
    invalidateAgentsCache();

    res.json({ success: true, message: `Agent ${slug} uninstalled.` });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Build, install and package a new custom agent
router.post('/build-agent', (req, res) => {
  try {
    const {
      name,
      slug: rawSlug,
      role,
      headline,
      category,
      bio,
      persona,
      skills = [],
      permissions = [],
      avatarPreset,
      avatarBase64,
      hasCustomUi,
      uiTitle,
      customUiHtml
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ error: 'Agent name is required' });
    }

    let slug = rawSlug ? rawSlug.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-') : name.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
    slug = slug.replace(/^-+|-+$/g, '');
    if (!slug) slug = `agent-${Date.now()}`;

    if (!isValidSlug(slug)) {
      return res.status(400).json({ error: 'Invalid agent slug identifier' });
    }

    const targetDir = path.join(agentsDir, slug);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // 1. Write persona agent.md
    const personaContent = persona && persona.trim() 
      ? persona.trim() 
      : `# ${name} - ${role || 'Specialist'}\n\nYou are ${name}, a highly skilled ${role || 'AI specialist'}.\n\n## Core Objectives\n- ${headline || 'Execute specialized tasks efficiently and accurately.'}\n- Deliver high quality results with detailed explanations.`;
    fs.writeFileSync(path.join(targetDir, 'agent.md'), personaContent, 'utf8');

    // 2. Write README.md
    const skillList = Array.isArray(skills) ? skills : [];
    const readmeContent = `# ${name}\n\n**Role:** ${role || 'AI Specialist'}\n**Category:** ${category || 'Custom'}\n\n${bio || headline || ''}\n\n### Skills\n${skillList.map(s => `- ${s}`).join('\n')}`;
    fs.writeFileSync(path.join(targetDir, 'README.md'), readmeContent, 'utf8');

    // 3. Handle avatar
    if (!fs.existsSync(avatarsDir)) fs.mkdirSync(avatarsDir, { recursive: true });
    const targetAvatar = path.join(targetDir, 'avatar.png');
    const publicAvatar = path.join(avatarsDir, `${slug}.png`);

    if (avatarBase64 && typeof avatarBase64 === 'string' && avatarBase64.length > 20) {
      try {
        const base64Data = avatarBase64.includes(';base64,')
          ? avatarBase64.split(';base64,').pop()
          : avatarBase64.replace(/^data:image\/\w+;base64,/, '');
        const imageBuffer = Buffer.from(base64Data, 'base64');
        fs.writeFileSync(targetAvatar, imageBuffer);
        fs.writeFileSync(publicAvatar, imageBuffer);
      } catch (imgErr) {
        console.error('Failed to save avatarBase64 on build:', imgErr);
      }
    } else if (avatarPreset) {
      const presetFile = path.basename(avatarPreset);
      const presetPath = path.join(avatarsDir, presetFile);
      if (fs.existsSync(presetPath)) {
        if (presetPath !== targetAvatar) fs.copyFileSync(presetPath, targetAvatar);
        if (presetPath !== publicAvatar) fs.copyFileSync(presetPath, publicAvatar);
      } else {
        const fallback = path.join(appRootDir, 'public', 'ruxt-logo.png');
        if (fs.existsSync(fallback)) {
          if (fallback !== targetAvatar) fs.copyFileSync(fallback, targetAvatar);
          if (fallback !== publicAvatar) fs.copyFileSync(fallback, publicAvatar);
        }
      }
    } else {
      const fallback = path.join(appRootDir, 'public', 'ruxt-logo.png');
      if (fs.existsSync(fallback)) {
        if (fallback !== targetAvatar) fs.copyFileSync(fallback, targetAvatar);
        if (fallback !== publicAvatar) fs.copyFileSync(fallback, publicAvatar);
      }
    }

    // 4. Skills directory
    if (skillList.length > 0) {
      const skillsDir = path.join(targetDir, 'skills');
      if (!fs.existsSync(skillsDir)) fs.mkdirSync(skillsDir, { recursive: true });
      skillList.forEach((skillName, idx) => {
        const skillSlug = String(skillName).toLowerCase().replace(/[^a-z0-9_-]/g, '-') || `skill-${idx + 1}`;
        const skillFolder = path.join(skillsDir, skillSlug);
        if (!fs.existsSync(skillFolder)) fs.mkdirSync(skillFolder, { recursive: true });
        fs.writeFileSync(path.join(skillFolder, 'SKILL.md'), `# Skill: ${skillName}\n\nSpecialized instructions and execution rules for ${skillName}.`, 'utf8');
      });
    }

    // 5. Custom UI Setup
    let uiEntry = '';
    const cleanUiTitle = (uiTitle || '').trim() || `${name} Interface`;
    if (hasCustomUi && customUiHtml && customUiHtml.trim()) {
      const uiDir = path.join(targetDir, 'ui');
      if (!fs.existsSync(uiDir)) fs.mkdirSync(uiDir, { recursive: true });
      fs.writeFileSync(path.join(uiDir, 'index.html'), customUiHtml.trim(), 'utf8');
      uiEntry = `/agents/${slug}/ui/index.html`;
    }

    // 6. Write manifest.json
    const manifest = {
      format: 'ruxt-agent-package/v2',
      slug,
      name,
      role: role || 'AI Specialist',
      headline: headline || role || 'Custom Specialist',
      description: bio || headline || `Custom persona for ${name}`,
      category: category || 'Custom & Community',
      experience: 'Specialist',
      isCustom: true,
      rating: 5.0,
      reviews: 1,
      version: '1.0.0',
      permissions: Array.isArray(permissions) ? permissions : [],
      skills: skillList,
      agent: {
        name,
        role: role || 'AI Specialist',
        persona: 'agent.md',
        avatar: 'avatar.png'
      }
    };

    if (hasCustomUi && uiEntry) {
      manifest.ui = {
        type: 'custom',
        entry: 'ui/index.html',
        title: cleanUiTitle
      };
      manifest.uiEntry = 'ui/index.html';
    }

    fs.writeFileSync(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    // 7. Generate .ruxt package file (includes ui/ directory)
    let packageCreated = false;
    try {
      packAgent(slug);
      packageCreated = true;
    } catch (packErr) {
      console.warn('Could not immediately pack agent:', packErr.message);
    }

    // 8. Upsert into database
    db.prepare(`
      INSERT INTO agents (id, name, slug, role, description, version, avatar, ui_entry, manifest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        description = excluded.description,
        avatar = excluded.avatar,
        ui_entry = excluded.ui_entry,
        manifest = excluded.manifest
    `).run(
      slug,
      name,
      slug,
      role || 'AI Specialist',
      manifest.description,
      '1.0.0',
      `/agent-avatars/${slug}.png`,
      uiEntry,
      JSON.stringify(manifest)
    );

    // 8. Log activity
    db.prepare(`
      INSERT INTO activity_logs (type, message, details)
      VALUES ('create', ?, ?)
    `).run(`Built and published custom agent: ${name}`, JSON.stringify({ slug, role, category }));

    // Invalidate agents cache
    invalidateAgentsCache();

    res.json({
      success: true,
      message: `Agent ${name} created and packaged successfully!`,
      agent: {
        slug,
        name,
        role: role || 'AI Specialist',
        category: category || 'Custom & Community',
        avatar: `/agent-avatars/${slug}.png`,
        packageCreated,
        downloadUrl: `/api/marketplace/download/${slug}`
      }
    });
  } catch (err) {
    console.error('Build agent error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Import .ruxt package from Base64 or uploaded file
router.post('/import-package', (req, res) => {
  try {
    const { fileBase64, fileName } = req.body;
    if (!fileBase64) {
      return res.status(400).json({ error: 'No package file provided' });
    }

    const cleanBase64 = fileBase64.includes(';base64,') ? fileBase64.split(';base64,').pop() : fileBase64;
    const buffer = Buffer.from(cleanBase64, 'base64');
    const packageSha256 = sha256(buffer);
    
    let baseName = (fileName || 'imported-agent.ruxt').replace(/\.(ruxt|🔰|zip)$/i, '');
    let slug = baseName.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '') || `agent-${Date.now()}`;

    if (!fs.existsSync(packagesDir)) fs.mkdirSync(packagesDir, { recursive: true });
    const savedPackagePath = path.join(packagesDir, `${slug}.ruxt`);
    fs.writeFileSync(savedPackagePath, buffer);

    let targetDir = path.join(agentsDir, slug);
    const createdDir = !fs.existsSync(targetDir);
    if (createdDir) fs.mkdirSync(targetDir, { recursive: true });

    // Extract package
    try {
      extractArchiveSafely(savedPackagePath, targetDir);
    } catch (extractErr) {
      // Don't keep an untrusted/invalid package or a half-created agent folder around
      try { fs.rmSync(savedPackagePath, { force: true }); } catch (_) {}
      if (createdDir) { try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch (_) {} }
      return res.status(400).json({ success: false, error: `Failed to extract package: ${extractErr.message}` });
    }

    // Check nested directory (handles cases where archive has top-level folder or filename has " (1)")
    let nestedDir = path.join(targetDir, slug);
    if (!fs.existsSync(nestedDir)) {
      try {
        const subdirs = fs.readdirSync(targetDir).filter(f => {
          try { return fs.statSync(path.join(targetDir, f)).isDirectory(); } catch (_) { return false; }
        });
        for (const sub of subdirs) {
          const cand = path.join(targetDir, sub);
          if (fs.existsSync(path.join(cand, 'manifest.json')) || fs.existsSync(path.join(cand, 'agent.md'))) {
            nestedDir = cand;
            break;
          }
        }
      } catch (_) {}
    }

    if (fs.existsSync(nestedDir) && fs.statSync(nestedDir).isDirectory()) {
      const nestedItems = fs.readdirSync(nestedDir);
      for (const item of nestedItems) {
        const srcItem = path.join(nestedDir, item);
        const dstItem = path.join(targetDir, item);
        if (fs.existsSync(dstItem)) fs.rmSync(dstItem, { recursive: true, force: true });
        fs.renameSync(srcItem, dstItem);
      }
      try { fs.rmdirSync(nestedDir); } catch (_) {}
    }

    // Read manifest
    let manifest = {};
    const manifestPath = path.join(targetDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (_) {}
    }

    // Canonical slug resolution (manifest.slug takes priority over raw filename)
    if (manifest.slug && typeof manifest.slug === 'string') {
      const canonicalSlug = manifest.slug.toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
      if (canonicalSlug && canonicalSlug !== slug) {
        const canonicalTarget = path.join(agentsDir, canonicalSlug);
        if (fs.existsSync(canonicalTarget)) {
          try { fs.rmSync(canonicalTarget, { recursive: true, force: true }); } catch (_) {}
        }
        try {
          fs.renameSync(targetDir, canonicalTarget);
          slug = canonicalSlug;
          targetDir = canonicalTarget;
        } catch (_) {}
      }
    }

    // Reject packages whose manifest is unsafe or malformed before anything is registered
    const verdict = validateAgentManifest(manifest, targetDir);
    if (!verdict.ok) {
      try { fs.rmSync(savedPackagePath, { force: true }); } catch (_) {}
      if (createdDir) { try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch (_) {} }
      return res.status(422).json({ success: false, error: `Invalid agent package: ${verdict.errors.join('; ')}`, errors: verdict.errors });
    }

    const agentName = manifest.name || slug;
    const agentRole = manifest.role || 'Specialist Agent';
    const description = manifest.description || manifest.headline || `Imported agent ${agentName}`;

    // Handle avatar
    const localAvatar = path.join(targetDir, 'avatar.png');
    if (fs.existsSync(localAvatar)) {
      if (!fs.existsSync(avatarsDir)) fs.mkdirSync(avatarsDir, { recursive: true });
      fs.copyFileSync(localAvatar, path.join(avatarsDir, `${slug}.png`));
    }

    // Discover Custom UI if packaged
    let uiEntry = '';
    const uiCandidates = [
      manifest.ui?.entry,
      manifest.uiEntry,
      'ui/index.html',
      'ui/board.html',
      'index.html'
    ].filter(Boolean);
    for (const uRel of uiCandidates) {
      if (fs.existsSync(path.join(targetDir, uRel))) {
        uiEntry = `/agents/${slug}/${uRel}`;
        break;
      }
    }

    // Upsert into DB
    db.prepare(`
      INSERT INTO agents (id, name, slug, role, description, version, avatar, ui_entry, manifest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        description = excluded.description,
        avatar = excluded.avatar,
        ui_entry = excluded.ui_entry,
        manifest = excluded.manifest
    `).run(
      manifest.id || slug,
      agentName,
      slug,
      agentRole,
      description,
      manifest.version || '1.0.0',
      resolveAgentAvatar(slug),
      uiEntry,
      JSON.stringify(manifest)
    );

    db.prepare(`
      INSERT INTO activity_logs (type, message, details)
      VALUES ('import', ?, ?)
    `).run(`Imported custom agent package: ${agentName}`, JSON.stringify({ slug, fileName }));

    invalidateAgentsCache();

    res.json({
      success: true,
      message: `Successfully imported ${agentName}!`,
      sha256: packageSha256,
      access: describePermissions(manifest),
      agent: {
        slug,
        name: agentName,
        role: agentRole,
        avatar: `/agent-avatars/${slug}.png`
      }
    });
  } catch (err) {
    console.error('Import package error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 7. Get full editable details of an agent (for Skill Up & Edit)
router.get('/agent-details/:slug', (req, res) => {
  try {
    const { slug } = req.params;
    if (!isValidSlug(slug)) {
      return res.status(400).json({ error: 'Invalid agent slug identifier' });
    }

    let targetDir = path.join(agentsDir, slug);
    if (!fs.existsSync(targetDir) && fs.existsSync(path.join(bundledAgentsDir, slug))) {
      targetDir = path.join(bundledAgentsDir, slug);
    }
    if (!fs.existsSync(targetDir)) {
      return res.status(404).json({ error: `Agent ${slug} not found` });
    }

    // Read manifest
    let manifest = {};
    const manifestPath = path.join(targetDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (_) {}
    }

    // Read agent.md (system prompt/persona)
    let persona = '';
    const agentMdPath = path.join(targetDir, 'agent.md');
    if (fs.existsSync(agentMdPath)) {
      persona = fs.readFileSync(agentMdPath, 'utf8');
    }

    // Discover skills
    let skills = Array.isArray(manifest.skills) ? [...manifest.skills] : [];
    const skillsDir = path.join(targetDir, 'skills');
    if (fs.existsSync(skillsDir)) {
      const skillEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
      for (const se of skillEntries) {
        if (se.isDirectory()) {
          const formattedName = se.name.replace(/-/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
          if (!skills.includes(formattedName) && !skills.includes(se.name)) {
            skills.push(formattedName);
          }
        }
      }
    }

    // Custom UI
    let hasCustomUi = false;
    let uiTitle = manifest.ui?.title || '';
    let customUiHtml = '';
    const uiCandidates = ['ui/index.html', 'ui/board.html', 'index.html'];
    for (const uRel of uiCandidates) {
      const uPath = path.join(targetDir, uRel);
      if (fs.existsSync(uPath)) {
        hasCustomUi = true;
        try {
          customUiHtml = fs.readFileSync(uPath, 'utf8');
        } catch (_) {}
        break;
      }
    }

    const agentName = manifest.name || slug;
    const agentRole = manifest.role || 'Specialist Agent';
    const headline = manifest.headline || manifest.description || '';
    const bio = manifest.description || '';
    const category = manifest.category || 'Engineering';
    const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : ['filesystem:read'];
    const version = manifest.version || '1.0.0';
    const avatar = fs.existsSync(path.join(avatarsDir, `${slug}.png`)) 
      ? `/agent-avatars/${slug}.png` 
      : `/agents/${slug}/avatar.png`;

    res.json({
      success: true,
      agent: {
        slug,
        name: agentName,
        role: agentRole,
        headline,
        category,
        bio,
        persona,
        skills,
        permissions,
        hasCustomUi,
        uiTitle,
        customUiHtml,
        avatar,
        version
      }
    });
  } catch (err) {
    console.error('Agent details error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 8. Update and Skill Up an existing agent
router.post('/update-agent', (req, res) => {
  try {
    const {
      slug,
      name,
      role,
      headline,
      category,
      bio,
      persona,
      skills = [],
      permissions = [],
      avatarPreset,
      avatarBase64,
      hasCustomUi,
      uiTitle,
      customUiHtml
    } = req.body;

    if (!slug || !isValidSlug(slug)) {
      return res.status(400).json({ error: 'Valid agent slug identifier is required' });
    }

    let targetDir = path.join(agentsDir, slug);
    if (!fs.existsSync(targetDir) && fs.existsSync(path.join(bundledAgentsDir, slug))) {
      try {
        fs.cpSync(path.join(bundledAgentsDir, slug), targetDir, { recursive: true });
      } catch (cpErr) {
        console.warn(`Could not seed ${slug} from bundled agents:`, cpErr.message);
      }
    }
    if (!fs.existsSync(targetDir)) {
      return res.status(404).json({ error: `Agent ${slug} not found for updating` });
    }

    // 1. Update persona agent.md
    if (persona && persona.trim()) {
      fs.writeFileSync(path.join(targetDir, 'agent.md'), persona.trim(), 'utf8');
    }

    // 2. Update README.md
    const skillList = Array.isArray(skills) ? skills : [];
    const readmeContent = `# ${name || slug}\n\n**Role:** ${role || 'AI Specialist'}\n**Category:** ${category || 'Custom'}\n\n${bio || headline || ''}\n\n### Skills\n${skillList.map(s => `- ${s}`).join('\n')}`;
    fs.writeFileSync(path.join(targetDir, 'README.md'), readmeContent, 'utf8');

    // 3. Update avatar if provided
    if (avatarBase64 && typeof avatarBase64 === 'string' && avatarBase64.length > 20) {
      if (!fs.existsSync(avatarsDir)) fs.mkdirSync(avatarsDir, { recursive: true });
      const targetAvatar = path.join(targetDir, 'avatar.png');
      const publicAvatar = path.join(avatarsDir, `${slug}.png`);
      try {
        const base64Data = avatarBase64.includes(';base64,')
          ? avatarBase64.split(';base64,').pop()
          : avatarBase64.replace(/^data:image\/\w+;base64,/, '');
        const imageBuffer = Buffer.from(base64Data, 'base64');
        fs.writeFileSync(targetAvatar, imageBuffer);
        fs.writeFileSync(publicAvatar, imageBuffer);
      } catch (imgErr) {
        console.error('Failed to update avatarBase64 on update:', imgErr);
      }
    } else if (avatarPreset) {
      const presetFile = path.basename(avatarPreset);
      const presetPath = path.join(avatarsDir, presetFile);
      const targetAvatar = path.join(targetDir, 'avatar.png');
      const publicAvatar = path.join(avatarsDir, `${slug}.png`);
      if (fs.existsSync(presetPath)) {
        if (presetPath !== targetAvatar) fs.copyFileSync(presetPath, targetAvatar);
        if (presetPath !== publicAvatar) fs.copyFileSync(presetPath, publicAvatar);
      }
    }

    // 4. Synchronize Skills directory (create folders/SKILL.md for newly acquired skills)
    if (skillList.length > 0) {
      const skillsDir = path.join(targetDir, 'skills');
      if (!fs.existsSync(skillsDir)) fs.mkdirSync(skillsDir, { recursive: true });
      skillList.forEach((skillName, idx) => {
        const skillSlug = String(skillName).toLowerCase().replace(/[^a-z0-9_-]/g, '-') || `skill-${idx + 1}`;
        const skillFolder = path.join(skillsDir, skillSlug);
        if (!fs.existsSync(skillFolder)) {
          fs.mkdirSync(skillFolder, { recursive: true });
          fs.writeFileSync(path.join(skillFolder, 'SKILL.md'), `# Skill: ${skillName}\n\nSpecialized instructions and execution rules for ${skillName}.`, 'utf8');
        }
      });
    }

    // 5. Custom UI Setup
    let uiEntry = '';
    const cleanUiTitle = (uiTitle || '').trim() || `${name || slug} Interface`;
    if (hasCustomUi && customUiHtml && customUiHtml.trim()) {
      const uiDir = path.join(targetDir, 'ui');
      if (!fs.existsSync(uiDir)) fs.mkdirSync(uiDir, { recursive: true });
      fs.writeFileSync(path.join(uiDir, 'index.html'), customUiHtml.trim(), 'utf8');
      uiEntry = `/agents/${slug}/ui/index.html`;
    }

    // 6. Read existing manifest to preserve fields and bump version
    let manifest = {};
    const manifestPath = path.join(targetDir, 'manifest.json');
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (_) {}
    }

    // Bump version (e.g., 1.0.0 -> 1.1.0 or 1.1 -> 1.2)
    const oldVersion = manifest.version || '1.0.0';
    const vParts = oldVersion.split('.').map(n => parseInt(n, 10) || 0);
    if (vParts.length >= 2) {
      vParts[1] = (vParts[1] || 0) + 1;
    } else {
      vParts.push(1);
    }
    const newVersion = vParts.join('.');

    manifest = {
      ...manifest,
      format: manifest.format || 'ruxt-agent-package/v2',
      slug,
      name: name || manifest.name || slug,
      role: role || manifest.role || 'AI Specialist',
      headline: headline || role || manifest.headline,
      description: bio || headline || manifest.description,
      category: category || manifest.category || 'Engineering',
      version: newVersion,
      permissions: Array.isArray(permissions) ? permissions : (manifest.permissions || []),
      skills: skillList,
      agent: {
        ...(manifest.agent || {}),
        name: name || manifest.name || slug,
        role: role || manifest.role || 'AI Specialist',
        persona: 'agent.md',
        avatar: 'avatar.png'
      }
    };

    if (hasCustomUi && uiEntry) {
      manifest.ui = {
        type: 'custom',
        entry: 'ui/index.html',
        title: cleanUiTitle
      };
      manifest.uiEntry = 'ui/index.html';
    } else if (hasCustomUi === false) {
      delete manifest.ui;
      delete manifest.uiEntry;
    }

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    // 7. Re-generate .ruxt package archive
    let packageCreated = false;
    try {
      packAgent(slug);
      packageCreated = true;
    } catch (packErr) {
      console.warn('Could not re-pack agent:', packErr.message);
    }

    // 8. Upsert into database
    db.prepare(`
      INSERT INTO agents (id, name, slug, role, description, version, avatar, ui_entry, manifest)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        description = excluded.description,
        avatar = excluded.avatar,
        version = excluded.version,
        ui_entry = excluded.ui_entry,
        manifest = excluded.manifest
    `).run(
      manifest.id || slug,
      manifest.name,
      slug,
      manifest.role,
      manifest.description,
      newVersion,
      `/agent-avatars/${slug}.png`,
      uiEntry,
      JSON.stringify(manifest)
    );

    // 9. Log activity
    db.prepare(`
      INSERT INTO activity_logs (type, message, details)
      VALUES ('skillup', ?, ?)
    `).run(`Skilled up specialist: ${manifest.name} (v${newVersion})`, JSON.stringify({ slug, version: newVersion, skillsCount: skillList.length }));

    invalidateAgentsCache();

    res.json({
      success: true,
      message: `Successfully updated and skilled up ${manifest.name} to v${newVersion}!`,
      agent: {
        slug,
        name: manifest.name,
        role: manifest.role,
        category: manifest.category,
        version: newVersion,
        avatar: `/agent-avatars/${slug}.png`,
        uiEntry,
        packageCreated,
        downloadUrl: `/api/marketplace/download/${slug}`
      }
    });
  } catch (err) {
    console.error('Update agent error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
