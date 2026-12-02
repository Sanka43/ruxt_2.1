import React, { useState } from 'react';
import { Search, MessageSquare, Plus, Upload } from 'lucide-react';

// Specialists that are not part of any team yet.
export default function FreeAgentsView({ agents = [], totalCount = 0, onOpenChat, onOpenProfile, onCreateAgent, onImport, importing }) {
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  const list = agents.filter(
    (a) => !needle || `${a.name} ${a.role || ''} ${a.category || ''}`.toLowerCase().includes(needle)
  );

  return (
    <div className="rx-home max-w-6xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h2 className="text-3xl font-extrabold tracking-[-0.03em] text-[var(--rx-ink)]">Agents</h2>
          <p className="text-[15px] text-[var(--rx-muted)] mt-1">
            Specialists who are not in any team yet ({agents.length} of {totalCount}).
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--rx-muted)]" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search agents"
              className="h-11 pl-9 pr-3 rounded-2xl border border-[var(--rx-line)] bg-[var(--rx-card)] text-[14px] text-[var(--rx-ink)] outline-none focus:border-[var(--rx-green)]"
            />
          </div>
          <button
            type="button"
            onClick={onImport}
            disabled={importing}
            title="Add an agent from a .ruxt package file"
            className="h-11 px-4 rounded-2xl border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] font-bold text-[14px] flex items-center gap-1.5 cursor-pointer hover:border-[var(--rx-green)] disabled:opacity-50"
          >
            <Upload className="w-4 h-4" /> {importing ? 'Importing…' : 'Import'}
          </button>
          <button
            type="button"
            onClick={onCreateAgent}
            className="h-11 px-4 rounded-2xl bg-[var(--rx-green)] text-white font-bold text-[14px] flex items-center gap-1.5 cursor-pointer hover:brightness-110"
          >
            <Plus className="w-4 h-4" /> Create
          </button>
        </div>
      </div>

      {list.length === 0 ? (
        <div className="rounded-2xl border-2 border-dashed border-[var(--rx-line)] p-10 text-center text-[var(--rx-muted)]">
          {agents.length === 0 ? 'Every specialist is already in a team.' : 'No agent matches your search.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {list.map((a) => (
            <div key={a.slug} className="rounded-2xl border border-[var(--rx-line)] bg-[var(--rx-card)] p-4 flex flex-col gap-3">
              <button type="button" onClick={() => onOpenProfile?.(a)} className="flex items-center gap-3 text-left cursor-pointer">
                <img
                  src={a.avatar || `/agent-avatars/${a.slug}.png`}
                  alt=""
                  className="w-12 h-12 rounded-full object-cover bg-[var(--rx-soft)] shrink-0"
                  onError={(e) => {
                    if (!e.currentTarget.src.includes('ruxt-logo.png')) e.currentTarget.src = '/ruxt-logo.png';
                  }}
                />
                <span className="min-w-0">
                  <span className="block font-bold text-[15px] text-[var(--rx-ink)] truncate">{a.name}</span>
                  <span className="block text-[13px] text-[var(--rx-muted)] truncate">{a.role || 'Specialist'}</span>
                </span>
              </button>
              {a.description ? (
                <p className="text-[13px] text-[var(--rx-muted)] line-clamp-2">{a.description}</p>
              ) : null}
              <button
                type="button"
                onClick={() => onOpenChat?.(a)}
                className="mt-auto min-h-[40px] rounded-full bg-[var(--rx-soft)] hover:bg-[var(--rx-green)] hover:text-white text-[var(--rx-ink)] text-[13px] font-bold flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <MessageSquare className="w-4 h-4" /> Chat
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
