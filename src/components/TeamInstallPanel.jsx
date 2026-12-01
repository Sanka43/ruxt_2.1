import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Users, Upload, Check, X, Loader2, ShieldCheck } from 'lucide-react';

// Whole-team install: team cards from the catalog, a "team file" import, and a confirmation dialog that shows
// what every agent is allowed to do. The server stages and verifies the team first, then installs all or none.
// Two entry points share one hook and one dialog:
//   TeamInstallPanel  - the "Hire a whole team" section of the marketplace
//   TeamImportPicker  - a compact "start from a ready-made team" row for the Create-team dialog
// Both can hand the installed team back (onTeamReady) so the app can add it to the user's teams.

const readAsDataUrl = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(new Error('Could not read the file'));
  reader.readAsDataURL(file);
});

async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  // A 404 with no JSON body means the running server predates team install (it was started before an update)
  if (res.status === 404 && !data.error) throw new Error('This RuXt server does not support team install yet. Restart RuXt and try again.');
  if (!res.ok || !data.success) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function useTeamInstaller({ refreshKey, onInstalled, onTeamReady, showNotification, defaultCreateTeam }) {
  const [teams, setTeams] = useState([]);
  const [busyId, setBusyId] = useState(null);
  const [preview, setPreview] = useState(null); // { token, team, members, alreadyInstalled }
  const [installing, setInstalling] = useState(false);
  const [alsoCreate, setAlsoCreate] = useState(defaultCreateTeam);

  const loadTeams = useCallback(async () => {
    try {
      const res = await fetch('/api/marketplace/teams');
      const data = await res.json();
      if (data?.teams) setTeams(data.teams);
    } catch (_) { /* offline: the bundled marketplace keeps working without teams */ }
  }, []);

  useEffect(() => { loadTeams(); }, [loadTeams, refreshKey]);

  const closePreview = useCallback((discard = true) => {
    setPreview((p) => {
      if (discard && p?.token) fetch(`/api/marketplace/team-preview/${p.token}`, { method: 'DELETE' }).catch(() => {});
      return null;
    });
  }, []);

  const startPreview = async (body, busyKey) => {
    setBusyId(busyKey);
    try {
      setAlsoCreate(defaultCreateTeam);
      setPreview(await postJson('/api/marketplace/team-preview', body));
    } catch (err) {
      showNotification(`✕ ${err.message}`, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const importTeamFile = async (e) => {
    const file = e.target.files?.[0];
    if (e.target) e.target.value = '';
    if (!file) return;
    try {
      const fileBase64 = await readAsDataUrl(file);
      await startPreview({ fileBase64 }, 'file');
    } catch (err) {
      showNotification(`✕ ${err.message}`, 'error');
    }
  };

  const teamInfo = (p) => ({
    id: p.team.id,
    name: p.team.name,
    description: p.team.description,
    lead: p.team.lead,
    members: p.members.map((m) => m.slug)
  });

  const confirmInstall = async () => {
    if (!preview?.token) return;
    setInstalling(true);
    try {
      const data = await postJson('/api/marketplace/team-install', { token: preview.token });
      showNotification(`✓ ${data.message}`);
      const info = teamInfo(preview);
      setPreview(null);
      await onInstalled?.();
      await loadTeams();
      if (alsoCreate && onTeamReady) onTeamReady(info);
    } catch (err) {
      showNotification(`✕ ${err.message}`, 'error');
    } finally {
      setInstalling(false);
    }
  };

  // Everyone is already hired: nothing to install, but the user may still want the team in their teams
  const useExisting = () => {
    const info = teamInfo(preview);
    setPreview(null);
    onTeamReady?.(info);
  };

  return { teams, busyId, preview, installing, alsoCreate, setAlsoCreate, startPreview, importTeamFile, closePreview, confirmInstall, useExisting };
}

function TeamPreviewDialog({ t, canCreateTeam }) {
  const { preview, installing, closePreview, confirmInstall, useExisting, alsoCreate, setAlsoCreate } = t;

  useEffect(() => {
    if (!preview) return undefined;
    const onKey = (e) => { if (e.key === 'Escape' && !installing) closePreview(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [preview, installing, closePreview]);

  if (!preview) return null;
  const newCount = preview.members.filter((m) => m.status === 'install').length;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/60" onMouseDown={(e) => { if (e.target === e.currentTarget && !installing) closePreview(); }}>
      <div role="dialog" aria-modal="true" aria-labelledby="team-preview-title" className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl">
        <div className="p-6 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-4">
          <div>
            <h3 id="team-preview-title" className="text-xl font-extrabold text-slate-900 dark:text-white">{preview.team.name}</h3>
            {preview.team.description && <p className="text-sm text-slate-600 dark:text-slate-300 mt-1">{preview.team.description}</p>}
          </div>
          <button type="button" onClick={() => closePreview()} disabled={installing} aria-label="Close" className="p-2 rounded-full hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 disabled:opacity-40">
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-3">
          {preview.alreadyInstalled ? (
            <p className="text-sm text-slate-700 dark:text-slate-300">Everyone in this team is already hired.</p>
          ) : (
            <p className="text-sm text-slate-700 dark:text-slate-300 flex items-start gap-2">
              <ShieldCheck className="w-4 h-4 mt-0.5 text-emerald-600 shrink-0" aria-hidden="true" />
              <span>Checked and ready. These {newCount} new {newCount === 1 ? 'agent' : 'agents'} will be added. Here is what each one is allowed to do:</span>
            </p>
          )}
          <ul className="space-y-2">
            {preview.members.map((m) => (
              <li key={m.slug} className="p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-semibold text-slate-900 dark:text-white">{m.name}</span>
                    {m.isLead && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold border border-amber-500/30">LEAD</span>}
                    <div className="text-xs text-slate-500 dark:text-slate-400 truncate">{m.role}</div>
                  </div>
                  {m.status === 'installed' ? (
                    <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 flex items-center gap-1 whitespace-nowrap"><Check className="w-3.5 h-3.5" aria-hidden="true" />Already hired</span>
                  ) : (
                    <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap">New</span>
                  )}
                </div>
                {m.status === 'install' && m.access.length > 0 && (
                  <ul className="mt-2 text-xs text-slate-600 dark:text-slate-300 list-disc pl-5 space-y-0.5">
                    {m.access.map((line) => <li key={line}>{line}</li>)}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className="p-6 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          {canCreateTeam && !preview.alreadyInstalled ? (
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300 cursor-pointer">
              <input type="checkbox" checked={alsoCreate} onChange={(e) => setAlsoCreate(e.target.checked)} disabled={installing} className="w-4 h-4 accent-indigo-600" />
              Also add it to My Teams
            </label>
          ) : <span />}
          <div className="flex gap-3">
            <button type="button" onClick={() => closePreview()} disabled={installing} className="min-h-[44px] px-5 rounded-full bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-white text-sm font-bold transition disabled:opacity-50">
              {preview.alreadyInstalled ? 'Close' : 'Cancel'}
            </button>
            {preview.alreadyInstalled && canCreateTeam && (
              <button type="button" onClick={useExisting} className="min-h-[44px] px-5 rounded-full bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold transition">
                Create this team
              </button>
            )}
            {!preview.alreadyInstalled && (
              <button type="button" onClick={confirmInstall} disabled={installing} className="min-h-[44px] px-5 rounded-full bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-bold transition flex items-center gap-2 disabled:opacity-60">
                {installing && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                {installing ? 'Installing…' : `Hire ${newCount} ${newCount === 1 ? 'agent' : 'agents'}`}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

export default function TeamInstallPanel({ refreshKey, onInstalled, onTeamReady, showNotification }) {
  const t = useTeamInstaller({ refreshKey, onInstalled, onTeamReady, showNotification, defaultCreateTeam: false });
  const fileRef = useRef(null);

  return (
    <section aria-labelledby="team-install-heading" className="rounded-3xl bg-white dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h4 id="team-install-heading" className="text-lg font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            <Users className="w-5 h-5 text-indigo-500" aria-hidden="true" />
            Hire a whole team
          </h4>
          <p className="text-sm text-slate-600 dark:text-slate-300">Install every member in one step. You review what each one can do first, and it is all or nothing.</p>
        </div>
        <button
          type="button"
          disabled={t.busyId === 'file'}
          onClick={() => fileRef.current?.click()}
          className="min-h-[40px] px-4 rounded-full bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-white text-sm font-bold transition flex items-center gap-2 border border-slate-200 dark:border-slate-700 disabled:opacity-50"
          title="Add a team from a .ruxtteam file"
        >
          {t.busyId === 'file' ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Upload className="w-4 h-4" aria-hidden="true" />}
          Add a team file
        </button>
        <input type="file" ref={fileRef} accept=".ruxtteam" onChange={t.importTeamFile} className="hidden" />
      </div>

      {t.teams.length === 0 ? (
        <p className="text-sm text-slate-500 dark:text-slate-400">No teams are available right now. You can still add a team from a <code>.ruxtteam</code> file.</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {t.teams.map((team) => {
            const remaining = team.count - team.installedCount;
            const lead = team.members.find((m) => m.slug === team.lead);
            return (
              <div key={team.id} className="p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 flex flex-col gap-3">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h5 className="font-bold text-slate-900 dark:text-white">{team.name}</h5>
                    <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                      {team.installedCount}/{team.count} hired
                    </span>
                  </div>
                  <p className="text-sm text-slate-600 dark:text-slate-300 mt-1 line-clamp-3">{team.description}</p>
                  {lead && <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">Led by {lead.name}</p>}
                </div>
                <button
                  type="button"
                  disabled={remaining === 0 || t.busyId === team.id}
                  onClick={() => t.startPreview({ teamId: team.id }, team.id)}
                  className="mt-auto min-h-[40px] px-4 rounded-full bg-indigo-600 hover:bg-indigo-500 disabled:bg-slate-300 dark:disabled:bg-slate-800 disabled:text-slate-500 text-white text-sm font-bold transition flex items-center justify-center gap-2"
                >
                  {t.busyId === team.id && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
                  {remaining === 0 ? 'All hired' : team.installedCount ? `Hire the other ${remaining}` : `Hire the team (${team.count})`}
                </button>
              </div>
            );
          })}
        </div>
      )}

      <TeamPreviewDialog t={t} canCreateTeam={Boolean(onTeamReady)} />
    </section>
  );
}

/** Compact row for the Create-team dialog: pick a ready-made team (or a team file) and create it in one go. */
export function TeamImportPicker({ refreshKey, onInstalled, onTeamReady, showNotification }) {
  const t = useTeamInstaller({ refreshKey, onInstalled, onTeamReady, showNotification, defaultCreateTeam: true });
  const fileRef = useRef(null);

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/50 p-3">
      <div className="text-xs font-bold text-slate-200 mb-0.5">Start from a ready-made team</div>
      <p className="text-[11px] text-slate-400 mb-2">Import a whole team: its agents are checked and hired together, and the team is created for you.</p>
      <div className="flex flex-wrap gap-2">
        {t.teams.map((team) => (
          <button
            key={team.id}
            type="button"
            disabled={t.busyId === team.id}
            onClick={() => t.startPreview({ teamId: team.id }, team.id)}
            className="px-3 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/35 border border-indigo-500/40 text-indigo-200 text-xs font-semibold transition flex items-center gap-1.5 disabled:opacity-60"
          >
            {t.busyId === team.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Users className="w-3.5 h-3.5" aria-hidden="true" />}
            {team.name} <span className="opacity-70 font-medium">({team.count})</span>
          </button>
        ))}
        <button
          type="button"
          disabled={t.busyId === 'file'}
          onClick={() => fileRef.current?.click()}
          className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 text-xs font-semibold transition flex items-center gap-1.5 disabled:opacity-60"
          title="Import a team from a .ruxtteam file"
        >
          {t.busyId === 'file' ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Upload className="w-3.5 h-3.5" aria-hidden="true" />}
          From a team file
        </button>
        <input type="file" ref={fileRef} accept=".ruxtteam" onChange={t.importTeamFile} className="hidden" />
      </div>
      <TeamPreviewDialog t={t} canCreateTeam />
    </div>
  );
}
