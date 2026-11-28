import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Search,
  Sparkles,
  Clapperboard,
  Globe,
  BarChart3,
  GraduationCap,
  Plus,
  X,
} from 'lucide-react';

// Friendly, jargon-free home screen. Everything it shows comes from props,
// so it stays in sync with the rest of the app (agents, tasks, sessions).

const QUICK_STARTS = [
  {
    id: 'logo',
    title: 'Make a logo',
    hint: 'A look for your shop or page.',
    prompt: 'I need a logo for my business. ',
    Icon: Sparkles,
    tint: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300',
  },
  {
    id: 'video',
    title: 'Edit a video',
    hint: 'Turn raw clips into a finished video.',
    prompt: 'I need help editing a video. ',
    Icon: Clapperboard,
    tint: 'bg-violet-500/15 text-violet-600 dark:text-violet-300',
  },
  {
    id: 'website',
    title: 'Fix or build a website',
    hint: 'Get it working and looking right.',
    prompt: 'I need a website built or fixed. ',
    Icon: Globe,
    tint: 'bg-sky-500/15 text-sky-600 dark:text-sky-300',
  },
  {
    id: 'accounts',
    title: 'Sort my accounts',
    hint: 'Receipts, sales and simple reports.',
    prompt: 'Please help me organise my accounts and receipts. ',
    Icon: BarChart3,
    tint: 'bg-orange-500/15 text-orange-600 dark:text-orange-300',
  },
  {
    id: 'learn',
    title: 'Learn something',
    hint: 'A patient teacher, at your pace.',
    prompt: 'I would like to learn ',
    Icon: GraduationCap,
    tint: 'bg-amber-500/20 text-amber-700 dark:text-amber-300',
  },
];

const AVATAR_TINTS = ['#0F6E5A', '#6A4FB3', '#B5532F', '#2F5FA8', '#8A6A12', '#A43F6B'];

const initialsOf = (name = '') =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('') || 'R';

function Avatar({ agent, size = 52, online = false }) {
  const [failed, setFailed] = useState(false);
  const tint = AVATAR_TINTS[(agent?.slug || '').length % AVATAR_TINTS.length];
  const showImg = agent?.avatar && !failed;
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {showImg ? (
        <img
          src={agent.avatar}
          alt=""
          onError={() => setFailed(true)}
          className="w-full h-full rounded-full object-cover bg-[var(--rx-soft)]"
        />
      ) : (
        <span
          aria-hidden="true"
          className="w-full h-full rounded-full flex items-center justify-center text-white font-extrabold"
          style={{ background: tint, fontSize: size * 0.34 }}
        >
          {initialsOf(agent?.name)}
        </span>
      )}
      {online && (
        <span className="absolute right-0 bottom-0 w-3 h-3 rounded-full bg-emerald-500 border-2 border-[var(--rx-card)] rx-pulse" />
      )}
    </span>
  );
}

const statusLabel = (status) => {
  if (status === 'in_progress' || status === 'running') return 'Working on it';
  if (status === 'review') return 'Ready for your review';
  if (status === 'blocked') return 'Waiting for you';
  return 'Not started yet';
};

export default function HomeView({
  agents = [],
  tasks = [],
  sessions = [],
  search,
  onSearchChange,
  categoryFilter,
  onCategoryChange,
  categories = [],
  onStartRequest,
  onOpenChat,
  onOpenProfile,
  onCreateAgent,
  onOpenMarketplace,
  onOpenTasks,
  engineOnline = true,
}) {
  const [draft, setDraft] = useState('');

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  const agentBySlug = useMemo(() => {
    const m = new Map();
    agents.forEach((a) => m.set(a.slug, a));
    return m;
  }, [agents]);

  const openTasks = useMemo(
    () => (tasks || []).filter((t) => t.status !== 'done').slice(0, 4),
    [tasks]
  );

  const recentTeam = useMemo(() => {
    const seen = new Set();
    const out = [];
    (sessions || []).forEach((s) => {
      const a = agentBySlug.get(s.agent_id);
      if (a && !seen.has(a.slug) && a.slug !== 'ruxt') {
        seen.add(a.slug);
        out.push(a);
      }
    });
    return out.slice(0, 4);
  }, [sessions, agentBySlug]);

  const submit = (e) => {
    e?.preventDefault();
    const text = draft.trim();
    if (!text) return;
    onStartRequest(text);
    setDraft('');
  };

  const specialists = agents.filter((a) => a.slug !== 'ruxt');

  return (
    <div className="rx-home w-full max-w-[1180px] mx-auto flex flex-col gap-12 pb-12 select-text">
      {/* Greeting + composer */}
      <section className="flex flex-col gap-5 pt-2">
        <div className="flex items-center gap-3 flex-wrap">
          <p className="text-base font-semibold text-[var(--rx-green)]">{greeting}</p>
          <span className="inline-flex items-center gap-2 text-xs font-medium text-[var(--rx-muted)]">
            <span className={`w-2.5 h-2.5 rounded-full ${engineOnline ? 'bg-emerald-500 rx-pulse' : 'bg-slate-400'}`} />
            {engineOnline ? 'All connected' : 'Reconnecting…'}
          </span>
        </div>
        <h1 className="text-4xl sm:text-5xl font-extrabold leading-[1.05] tracking-[-0.035em] text-[var(--rx-ink)] max-w-3xl">
          What would you like to get done today?
        </h1>

        <form
          onSubmit={submit}
          className="max-w-3xl rounded-[32px] border border-[var(--rx-line)] bg-[var(--rx-card)] p-5 pl-7 shadow-[0_24px_56px_rgba(15,110,90,0.12)] flex flex-col gap-3"
        >
          <label htmlFor="rx-ask" className="sr-only">Tell us what you need</label>
          <textarea
            id="rx-ask"
            rows={3}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) submit(e);
            }}
            placeholder="Describe it in your own words. For example: I need a logo and a poster for my bakery opening."
            className="w-full resize-none bg-transparent outline-none text-lg font-medium leading-relaxed text-[var(--rx-ink)] placeholder:text-[var(--rx-muted)]/70"
          />
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <span className="text-sm text-[var(--rx-muted)]">A short sentence is enough.</span>
            <button
              type="submit"
              disabled={!draft.trim()}
              className="inline-flex items-center gap-2 min-h-[44px] px-6 rounded-full bg-[var(--rx-green)] hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold text-sm transition cursor-pointer"
            >
              Find me the right person
              <ArrowRight className="w-4 h-4" />
            </button>
          </div>
        </form>
      </section>

      {/* Quick starts */}
      <section className="flex flex-col gap-4">
        <h2 className="text-2xl font-extrabold tracking-[-0.03em] text-[var(--rx-ink)]">Start with something popular</h2>
        <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(210px,1fr))]">
          {QUICK_STARTS.map(({ id, title, hint, prompt, Icon, tint }) => (
            <button
              key={id}
              type="button"
              onClick={() => onStartRequest(prompt, { draftOnly: true })}
              className="text-left flex flex-col gap-3 rounded-3xl border border-[var(--rx-line)] bg-[var(--rx-card)] p-5 transition hover:-translate-y-0.5 hover:shadow-xl cursor-pointer"
            >
              <span className={`w-12 h-12 rounded-2xl flex items-center justify-center ${tint}`}>
                <Icon className="w-6 h-6" />
              </span>
              <span className="font-bold text-[17px] text-[var(--rx-ink)]">{title}</span>
              <span className="text-sm leading-snug text-[var(--rx-muted)]">{hint}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={onOpenMarketplace}
            className="text-left flex flex-col gap-3 rounded-3xl border-2 border-dashed border-[var(--rx-line)] p-5 transition hover:border-[var(--rx-green)] cursor-pointer"
          >
            <span className="w-12 h-12 rounded-2xl border-2 border-dashed border-[var(--rx-muted)] flex items-center justify-center text-[var(--rx-muted)]">
              <Plus className="w-6 h-6" />
            </span>
            <span className="font-bold text-[17px] text-[var(--rx-ink)]">Something else</span>
            <span className="text-sm leading-snug text-[var(--rx-muted)]">Not listed? Browse everyone.</span>
          </button>
        </div>
      </section>

      {/* In progress */}
      {(openTasks.length > 0 || recentTeam.length > 0) && (
        <section className="flex flex-col gap-4">
          <div className="flex items-baseline justify-between gap-3 flex-wrap">
            <h2 className="text-2xl font-extrabold tracking-[-0.03em] text-[var(--rx-ink)]">In progress</h2>
            <button type="button" onClick={onOpenTasks} className="text-sm font-bold text-[var(--rx-green)] hover:underline cursor-pointer">
              See all projects
            </button>
          </div>
          <div className="grid gap-4 grid-cols-[repeat(auto-fit,minmax(280px,1fr))]">
            {openTasks.map((t) => {
              const a = agentBySlug.get(t.agent_id);
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => (a ? onOpenChat(a) : onOpenTasks())}
                  className="text-left flex flex-col gap-3 rounded-3xl border border-[var(--rx-line)] bg-[var(--rx-card)] p-5 transition hover:-translate-y-0.5 hover:shadow-xl cursor-pointer"
                >
                  <span className="flex items-center gap-3">
                    <Avatar agent={a || { name: 'RuXt', slug: 'ruxt' }} size={44} online={t.status === 'in_progress'} />
                    <span className="min-w-0">
                      <span className="block font-bold text-[var(--rx-ink)] truncate">{t.title}</span>
                      <span className="block text-sm text-[var(--rx-muted)]">with {a?.name || 'your team'}</span>
                    </span>
                  </span>
                  <span className="text-sm font-bold text-[var(--rx-green)]">{statusLabel(t.status)}</span>
                </button>
              );
            })}
            {openTasks.length === 0 &&
              recentTeam.map((a) => (
                <button
                  key={a.slug}
                  type="button"
                  onClick={() => onOpenChat(a)}
                  className="text-left flex items-center gap-3 rounded-3xl border border-[var(--rx-line)] bg-[var(--rx-card)] p-5 transition hover:-translate-y-0.5 hover:shadow-xl cursor-pointer"
                >
                  <Avatar agent={a} size={44} online />
                  <span className="min-w-0">
                    <span className="block font-bold text-[var(--rx-ink)] truncate">Continue with {a.name}</span>
                    <span className="block text-sm text-[var(--rx-muted)] truncate">{a.role}</span>
                  </span>
                </button>
              ))}
          </div>
        </section>
      )}

      {/* Specialists */}
      <section className="flex flex-col gap-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h2 className="text-2xl font-extrabold tracking-[-0.03em] text-[var(--rx-ink)]">Meet the specialists</h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onCreateAgent}
              className="inline-flex items-center gap-1.5 min-h-[40px] px-4 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-sm font-bold text-[var(--rx-ink)] hover:border-[var(--rx-green)] transition cursor-pointer"
            >
              <Plus className="w-4 h-4" /> Create a specialist
            </button>
            <button
              type="button"
              onClick={onOpenMarketplace}
              className="inline-flex items-center min-h-[40px] px-4 rounded-full bg-[var(--rx-ink)] text-[var(--rx-bg)] text-sm font-bold hover:opacity-90 transition cursor-pointer"
            >
              Browse more
            </button>
          </div>
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 absolute left-4 top-1/2 -translate-y-1/2 text-[var(--rx-muted)] pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Search by name or skill"
              aria-label="Search specialists"
              className="w-full min-h-[44px] pl-10 pr-10 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-sm text-[var(--rx-ink)] placeholder:text-[var(--rx-muted)]/70 outline-none focus:border-[var(--rx-green)]"
            />
            {search && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => onSearchChange('')}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--rx-muted)] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
          <div className="flex gap-2 flex-wrap">
            {categories.map((c) => {
              const on = categoryFilter === c;
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => onCategoryChange(c)}
                  className={`min-h-[40px] px-4 rounded-full text-sm font-semibold border transition cursor-pointer ${
                    on
                      ? 'bg-[var(--rx-ink)] text-[var(--rx-bg)] border-[var(--rx-ink)]'
                      : 'bg-[var(--rx-card)] text-[var(--rx-ink)] border-[var(--rx-line)] hover:border-[var(--rx-green)]'
                  }`}
                >
                  {c === 'all' ? 'Everyone' : c}
                </button>
              );
            })}
          </div>
        </div>

        {specialists.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-[var(--rx-line)] p-10 text-center text-[var(--rx-muted)]">
            <p className="font-bold text-[var(--rx-ink)]">No one matches that yet</p>
            <p className="text-sm mt-1">Try a different word, or browse everyone.</p>
            <button
              type="button"
              onClick={() => { onSearchChange(''); onCategoryChange('all'); }}
              className="mt-4 min-h-[44px] px-5 rounded-full bg-[var(--rx-green)] text-white text-sm font-bold cursor-pointer"
            >
              Clear filters
            </button>
          </div>
        ) : (
          <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(250px,1fr))]">
            {specialists.map((a) => (
              <article
                key={a.slug}
                className="flex flex-col gap-3 rounded-3xl border border-[var(--rx-line)] bg-[var(--rx-card)] p-5 transition hover:-translate-y-0.5 hover:shadow-xl"
              >
                <div className="flex items-center gap-3">
                  <Avatar agent={a} size={52} online />
                  <div className="min-w-0">
                    <div className="font-extrabold text-[17px] text-[var(--rx-ink)] truncate">{a.name}</div>
                    <div className="text-sm text-[var(--rx-muted)] truncate">{a.role}</div>
                  </div>
                </div>
                <p className="text-sm leading-relaxed text-[var(--rx-muted)] line-clamp-3 min-h-[3.9em]">
                  {a.description || 'Ready to help you get this done.'}
                </p>
                <div className="flex gap-2 mt-auto">
                  <button
                    type="button"
                    onClick={() => onOpenChat(a)}
                    className="min-h-[44px] px-5 rounded-full bg-[var(--rx-green)] hover:brightness-110 text-white text-sm font-bold transition cursor-pointer"
                  >
                    Work with {(a.name || '').split(' ')[0]}
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenProfile(a)}
                    className="min-h-[44px] px-4 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] text-sm font-bold hover:border-[var(--rx-green)] transition cursor-pointer"
                  >
                    Meet
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
