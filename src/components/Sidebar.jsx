import React from 'react';
import {
  Home,
  Users,
  FolderOpen,
  Search,
  Plus,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  MessageSquare,
  Trash2,
  Settings,
  Video,
  Rocket,
} from 'lucide-react';

// Friendly left navigation. Same destinations as before, plain-language labels.

function Badge({ children, active }) {
  return (
    <span
      className={`ml-auto text-[11px] min-w-[22px] h-[22px] px-1.5 rounded-full inline-flex items-center justify-center font-bold ${
        active ? 'bg-white/20 text-inherit' : 'bg-[var(--rx-soft)] text-[var(--rx-muted)]'
      }`}
    >
      {children}
    </span>
  );
}

function NavItem({ icon: Icon, label, active, onClick, badge, collapsed, trailing, title }) {
  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={title || label}
        aria-label={label}
        className={`relative w-11 h-11 rounded-2xl flex items-center justify-center transition cursor-pointer ${
          active
            ? 'bg-[var(--rx-ink)] text-[var(--rx-bg)]'
            : 'text-[var(--rx-muted)] hover:bg-[var(--rx-soft)] hover:text-[var(--rx-ink)]'
        }`}
      >
        <Icon className="w-5 h-5" />
        {badge ? (
          <span className="absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full bg-[var(--rx-green)] text-white text-[9px] font-bold flex items-center justify-center">
            {badge}
          </span>
        ) : null}
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`w-full min-h-[44px] flex items-center gap-3 px-3.5 rounded-2xl text-[15px] font-semibold transition cursor-pointer text-left ${
        active
          ? 'bg-[var(--rx-ink)] text-[var(--rx-bg)]'
          : 'text-[var(--rx-muted)] hover:bg-[var(--rx-soft)] hover:text-[var(--rx-ink)]'
      }`}
    >
      <Icon className="w-5 h-5 shrink-0" />
      <span className="truncate">{label}</span>
      {trailing}
      {badge || badge === 0 ? <Badge active={active}>{badge}</Badge> : null}
    </button>
  );
}

function MiniAvatar({ agent, size = 32 }) {
  return (
    <img
      src={agent.avatar || `/agent-avatars/${agent.slug}.png`}
      alt=""
      className="rounded-full object-cover bg-[var(--rx-soft)] shrink-0"
      style={{ width: size, height: size }}
      onError={(e) => {
        if (!e.currentTarget.src.includes('ruxt-logo.png')) e.currentTarget.src = '/ruxt-logo.png';
      }}
    />
  );
}

export default function Sidebar({
  collapsed,
  onToggleCollapse,
  activeTab,
  selectedAgentUi,
  onGoto,
  pendingTasks = 0,
  specialistCount = 0,
  marketplaceCount = 0,
  customTeams = [],
  expandedTeams = {},
  onToggleTeam,
  onDeleteTeam,
  onStartTeamChat,
  onCreateTeam,
  specialistAgents = [],
  activeSession,
  onOpenAgentChat,
  isBoardRoomOpen,
  onToggleBoardRoom,
  onOpenSettings,
  onCreateAgent,
  engineOnline = true,
}) {
  const is = (tab) => activeTab === tab && !selectedAgentUi;

  return (
    <aside
      className={`rx-home ${collapsed ? 'w-[72px]' : 'w-72'} shrink-0 flex flex-col justify-between border-r border-[var(--rx-line)] bg-[var(--rx-side)] transition-all duration-300 select-none`}
    >
      {collapsed ? (
        <div className="flex-1 overflow-y-auto py-4 flex flex-col items-center gap-2">
          <button
            type="button"
            onClick={onToggleCollapse}
            title="Expand menu"
            aria-label="Expand menu"
            className="w-11 h-11 rounded-2xl bg-[var(--rx-green)] text-white font-extrabold text-lg flex items-center justify-center cursor-pointer mb-2"
          >
            R
          </button>
          <NavItem collapsed icon={Home} label="Home" active={is('agents')} onClick={() => onGoto('agents')} />
          <NavItem collapsed icon={Users} label="My teams" active={is('teams')} onClick={() => onGoto('teams')} badge={customTeams.length || null} />
          <NavItem collapsed icon={Rocket} label="Missions" active={is('missions')} onClick={() => onGoto('missions')} />
          <NavItem collapsed icon={FolderOpen} label="Projects" active={is('tasks')} onClick={() => onGoto('tasks')} badge={pendingTasks || null} />
          <NavItem collapsed icon={Search} label="Find a specialist" active={is('marketplace')} onClick={() => onGoto('marketplace')} />
          <NavItem collapsed icon={Video} label="Team meeting" active={isBoardRoomOpen} onClick={onToggleBoardRoom} />
          <button
            type="button"
            onClick={onCreateAgent}
            title="Create a specialist"
            aria-label="Create a specialist"
            className="w-11 h-11 rounded-2xl border-2 border-dashed border-[var(--rx-line)] text-[var(--rx-muted)] hover:border-[var(--rx-green)] hover:text-[var(--rx-green)] flex items-center justify-center cursor-pointer mt-2"
          >
            <Plus className="w-5 h-5" />
          </button>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-6">
          {/* Brand */}
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2.5">
              <div className="w-10 h-10 rounded-[14px] bg-[var(--rx-green)] text-white font-extrabold text-xl flex items-center justify-center">R</div>
              <span className="font-extrabold text-[22px] tracking-[-0.03em] text-[var(--rx-ink)]">RuXt</span>
            </div>
            <button
              type="button"
              onClick={onToggleCollapse}
              title="Make the menu smaller"
              aria-label="Make the menu smaller"
              className="w-9 h-9 rounded-xl text-[var(--rx-muted)] hover:bg-[var(--rx-soft)] hover:text-[var(--rx-ink)] flex items-center justify-center cursor-pointer"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
          </div>

          {/* Main navigation */}
          <nav className="flex flex-col gap-1" aria-label="Main">
            <NavItem icon={Home} label="Home" active={is('agents')} onClick={() => onGoto('agents')} badge={specialistCount} />
            <NavItem icon={Users} label="My teams" active={is('teams')} onClick={() => onGoto('teams')} badge={customTeams.length} />
            <NavItem icon={Rocket} label="Missions" active={is('missions')} onClick={() => onGoto('missions')} title="Give a task to a team leader and approve the work" />
            <NavItem icon={FolderOpen} label="My projects" active={is('tasks')} onClick={() => onGoto('tasks')} badge={pendingTasks} title="Everything your team is working on" />
            <NavItem icon={Search} label="Find a specialist" active={is('marketplace')} onClick={() => onGoto('marketplace')} badge={marketplaceCount} />
            <NavItem
              icon={Video}
              label="Team meeting"
              active={isBoardRoomOpen}
              onClick={onToggleBoardRoom}
              title="Get several specialists talking together"
              trailing={
                <span className="ml-auto inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-600 dark:text-emerald-300">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 rx-pulse" />
                  Live
                </span>
              }
            />
          </nav>

          {/* Teams */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between px-2">
              <h2 className="text-[12px] font-bold uppercase tracking-[0.08em] text-[var(--rx-muted)]">Your teams</h2>
              <button
                type="button"
                onClick={onCreateTeam}
                title="Start a new team"
                aria-label="Start a new team"
                className="w-8 h-8 rounded-xl text-[var(--rx-muted)] hover:bg-[var(--rx-soft)] hover:text-[var(--rx-green)] flex items-center justify-center cursor-pointer"
              >
                <Plus className="w-4 h-4" />
              </button>
            </div>

            {customTeams.length === 0 && (
              <button
                type="button"
                onClick={onCreateTeam}
                className="text-left rounded-2xl border-2 border-dashed border-[var(--rx-line)] hover:border-[var(--rx-green)] p-4 transition cursor-pointer"
              >
                <span className="block font-bold text-[14px] text-[var(--rx-ink)]">Put a team together</span>
                <span className="block text-[13px] text-[var(--rx-muted)] mt-0.5">Pick a few specialists to work as one.</span>
              </button>
            )}

            {customTeams.map((team) => {
              const open = !!expandedTeams[team.id];
              const members = (team.agentSlugs || []).filter((s) => s !== 'ruxt');
              return (
                <div key={team.id} className="rounded-2xl">
                  <div
                    onClick={() => onToggleTeam(team.id)}
                    className={`group min-h-[44px] flex items-center gap-2 px-3 rounded-2xl cursor-pointer transition ${
                      open ? 'bg-[var(--rx-soft)]' : 'hover:bg-[var(--rx-soft)]'
                    }`}
                    title={`Show who is in ${team.title}`}
                  >
                    {open ? (
                      <ChevronDown className="w-4 h-4 text-[var(--rx-muted)] shrink-0" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-[var(--rx-muted)] shrink-0" />
                    )}
                    <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 shrink-0" />
                    <span className="font-semibold text-[14px] text-[var(--rx-ink)] truncate">{team.title}</span>
                    <span className="ml-auto text-[11px] font-bold text-[var(--rx-muted)]">{members.length}</span>
                    <button
                      type="button"
                      onClick={(e) => onDeleteTeam(team, e)}
                      title="Remove this team"
                      aria-label={`Remove team ${team.title}`}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 w-7 h-7 rounded-lg text-[var(--rx-muted)] hover:text-rose-500 hover:bg-rose-500/10 flex items-center justify-center cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {open && (
                    <div className="ml-5 pl-3 border-l-2 border-[var(--rx-line)] mt-1 mb-2 flex flex-col gap-1">
                      <button
                        type="button"
                        onClick={() => onStartTeamChat(team)}
                        className="min-h-[40px] flex items-center justify-center gap-2 px-3 rounded-full bg-[var(--rx-green)] hover:brightness-110 text-white text-[13px] font-bold transition cursor-pointer"
                        title="Talk to the whole team at once"
                      >
                        <MessageSquare className="w-4 h-4" />
                        Talk to the team
                      </button>
                      {members.map((slug) => {
                        const agent =
                          specialistAgents.find((a) => a.slug === slug) || {
                            slug,
                            name: slug.replace(/-/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase()),
                            role: 'Specialist',
                          };
                        const current = activeSession?.agent_id === agent.slug && activeTab === 'chat';
                        return (
                          <button
                            key={slug}
                            type="button"
                            onClick={() => onOpenAgentChat(agent.slug, `Chat with ${agent.name} (${team.title})`)}
                            title={`${agent.name} • ${agent.role}`}
                            className={`min-h-[44px] flex items-center gap-2.5 px-2 rounded-xl text-left transition cursor-pointer ${
                              current ? 'bg-[var(--rx-soft)]' : 'hover:bg-[var(--rx-soft)]'
                            }`}
                          >
                            <MiniAvatar agent={agent} size={30} />
                            <span className="min-w-0">
                              <span className="block text-[14px] font-semibold text-[var(--rx-ink)] truncate leading-tight">{agent.name}</span>
                              <span className="block text-[12px] text-[var(--rx-muted)] truncate leading-tight">{agent.role}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </section>

          <button
            type="button"
            onClick={onCreateAgent}
            className="min-h-[44px] flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--rx-line)] hover:border-[var(--rx-green)] text-[14px] font-bold text-[var(--rx-muted)] hover:text-[var(--rx-green)] transition cursor-pointer"
          >
            <Plus className="w-4 h-4" /> Create a specialist
          </button>
        </div>
      )}

      {/* Footer */}
      <div className={`border-t border-[var(--rx-line)] ${collapsed ? 'p-3 flex justify-center' : 'p-4'}`}>
        {collapsed ? (
          <button
            type="button"
            onClick={() => onOpenSettings('overview')}
            title="Settings"
            aria-label="Settings"
            className="w-11 h-11 rounded-2xl text-[var(--rx-muted)] hover:bg-[var(--rx-soft)] hover:text-[var(--rx-ink)] flex items-center justify-center cursor-pointer"
          >
            <Settings className="w-5 h-5" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onOpenSettings('overview')}
            className="w-full flex items-center gap-3 rounded-2xl bg-[var(--rx-card)] border border-[var(--rx-line)] p-3 hover:border-[var(--rx-green)] transition cursor-pointer text-left"
          >
            <span className="w-10 h-10 rounded-full bg-amber-400 text-[#1f1b16] font-extrabold flex items-center justify-center">Me</span>
            <span className="min-w-0 flex-1">
              <span className="block text-[14px] font-bold text-[var(--rx-ink)]">Settings</span>
              <span className="flex items-center gap-1.5 text-[12px] text-[var(--rx-muted)]">
                <span className={`w-2 h-2 rounded-full ${engineOnline ? 'bg-emerald-500 rx-pulse' : 'bg-slate-400'}`} />
                {engineOnline ? 'All connected' : 'Reconnecting…'}
              </span>
            </span>
            <Settings className="w-4 h-4 text-[var(--rx-muted)]" />
          </button>
        )}
      </div>
    </aside>
  );
}
