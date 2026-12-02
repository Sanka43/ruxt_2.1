// "My teams" now lives on the server so the team leader can run missions with it.
// This file is the only place that knows how the old browser-only teams map to server teams.

const BASE = '/api/teams-flow';
export const LEGACY_KEY = 'ruxt_custom_teams';
export const MIGRATED_KEY = 'ruxt_teams_migrated_v1';

async function call(method, url, body) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* not json */ }
  if (!res.ok || json?.success === false) throw new Error(json?.error || `Request failed (${res.status})`);
  return json;
}

/** Server team -> the shape the rest of the app (sidebar, cards) already uses. */
export function teamFromServer(t) {
  return {
    id: t.id,
    title: t.name,
    description: t.description || '',
    agentSlugs: (t.members || []).map((m) => m.slug).filter((s) => s && s !== 'ruxt'),
    leader: t.leader_slug || 'ruxt',
    supervisor: t.supervisor_slug || null,
    sourceTeamId: t.source_team_id || null
  };
}

/** Teams the old version kept in localStorage; anything that is not a usable team is dropped. */
export function readLegacyTeams(raw) {
  try {
    const parsed = JSON.parse(raw || 'null');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((t) => t && typeof t.id === 'string' && typeof t.title === 'string' && t.title.trim())
      .map((t) => ({
        id: t.id, title: t.title, description: t.description || '', sourceTeamId: t.sourceTeamId || null,
        agentSlugs: (Array.isArray(t.agentSlugs) ? t.agentSlugs : []).filter((s) => typeof s === 'string' && s !== 'ruxt')
      }))
      .filter((t) => t.agentSlugs.length > 0);
  } catch (_) { return []; }
}

/** Moves old browser teams to the server once, then returns the server's teams. Throws when the server is unreachable. */
export async function syncTeams(storage = globalThis.localStorage) {
  let done = false;
  try { done = !!storage?.getItem(MIGRATED_KEY); } catch (_) { done = true; }
  if (!done) {
    const legacy = readLegacyTeams(storage?.getItem(LEGACY_KEY));
    if (legacy.length) await call('POST', '/teams/import-legacy', { teams: legacy });
    try { storage?.setItem(MIGRATED_KEY, '1'); } catch (_) { /* private mode: it will simply be skipped as "already imported" next time */ }
  }
  return (await call('GET', '/teams')).teams.map(teamFromServer);
}

export const teamsApi = {
  create: ({ title, description, agentSlugs, supervisor = null, sourceTeamId = null, leader = 'ruxt' }) =>
    call('POST', '/teams', { name: title, description, leader, supervisor, members: agentSlugs, sourceTeamId }).then((r) => teamFromServer(r.team)),
  remove: (id) => call('DELETE', `/teams/${encodeURIComponent(id)}`),
  setSupervisor: (id, supervisor) => call('PUT', `/teams/${encodeURIComponent(id)}`, { supervisor: supervisor || null }).then((r) => teamFromServer(r.team))
};
