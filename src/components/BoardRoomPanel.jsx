import React, { useState, useEffect, useRef } from 'react';
import { 
  Users, 
  MessageSquare, 
  CheckCircle2, 
  Play, 
  FastForward, 
  ChevronRight, 
  Sparkles, 
  Shield, 
  Code2, 
  DollarSign, 
  Layers, 
  X,
  Maximize2,
  Minimize2,
  RefreshCw,
  ExternalLink,
  Volume2,
  Radio,
  Zap
} from 'lucide-react';

export default function BoardRoomPanel({
  isOpen,
  onClose,
  boardroomSession,
  boardroomMessages = [],
  boardroomTasks = [],
  onStartMeeting,
  onExecuteNext,
  onExecuteAll,
  onViewKanban,
  onTasksUpdated,
  isExecuting = false,
  getAgentAvatar,
  isLive = false
}) {
  const [newTopic, setNewTopic] = useState('');
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState('deliberation'); // 'deliberation' | 'tasks'

  // Live Deliberation Streaming States
  const [isLiveStreaming, setIsLiveStreaming] = useState(false);
  const [currentSpeaker, setCurrentSpeaker] = useState(null);
  const [playbackSpeed, setPlaybackSpeed] = useState('1x'); // '1x', '2x', 'instant'
  const [displayedMessages, setDisplayedMessages] = useState([]);
  const [hasStartedStream, setHasStartedStream] = useState(false);

  const transcriptEndRef = useRef(null);
  const eventSourceRef = useRef(null);

  // Sync displayed messages if not streaming
  useEffect(() => {
    if (!isLiveStreaming) {
      setDisplayedMessages(boardroomMessages);
    }
  }, [boardroomMessages, isLiveStreaming]);

  // Connect to SSE stream when live session begins or on user replay
  const startLiveStream = (sessionId, speed = playbackSpeed) => {
    if (!sessionId) return;

    // Clean up existing stream
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }

    setIsLiveStreaming(true);
    setCurrentSpeaker(null);
    setDisplayedMessages([]);
    setHasStartedStream(true);

    const sseUrl = `/api/boardroom/stream/${sessionId}?speed=${speed}`;
    const es = new EventSource(sseUrl);
    eventSourceRef.current = es;

    es.addEventListener('speaker_turn', (e) => {
      try {
        const data = JSON.parse(e.data);
        setCurrentSpeaker(data);
      } catch (_) {}
    });

    es.addEventListener('message', (e) => {
      try {
        const msg = JSON.parse(e.data);
        setDisplayedMessages(prev => {
          if (prev.some(m => m.id === msg.id)) return prev;
          return [...prev, msg];
        });
      } catch (_) {}
    });

    es.addEventListener('consensus', (e) => {
      setCurrentSpeaker(null);
    });

    es.addEventListener('tasks', (e) => {
      try {
        const tasks = JSON.parse(e.data);
        if (onTasksUpdated && Array.isArray(tasks)) {
          onTasksUpdated(tasks);
        }
      } catch (_) {}
    });

    es.addEventListener('done', () => {
      setIsLiveStreaming(false);
      setCurrentSpeaker(null);
      es.close();
      eventSourceRef.current = null;
    });

    es.onerror = () => {
      setIsLiveStreaming(false);
      setCurrentSpeaker(null);
      es.close();
      eventSourceRef.current = null;
      // Fallback to static messages
      setDisplayedMessages(boardroomMessages);
    };
  };

  // Trigger live stream when a new session is convened and flagged as live
  useEffect(() => {
    if (isOpen && boardroomSession?.id && (isLive || boardroomSession.status === 'deliberating') && !hasStartedStream) {
      startLiveStream(boardroomSession.id, playbackSpeed);
    }
  }, [isOpen, boardroomSession?.id, isLive]);

  // Clean up SSE stream on unmount or close
  useEffect(() => {
    return () => {
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
    };
  }, []);

  // Auto-scroll to bottom of transcript as messages arrive
  useEffect(() => {
    if (activeTab === 'deliberation' && transcriptEndRef.current) {
      transcriptEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [displayedMessages, currentSpeaker, activeTab]);

  if (!isOpen) return null;

  const completedCount = boardroomTasks.filter(t => t.status === 'done').length;
  const progressPercent = boardroomTasks.length > 0 
    ? Math.round((completedCount / boardroomTasks.length) * 100) 
    : 0;

  const handleStartSubmit = (e) => {
    e.preventDefault();
    if (!newTopic.trim()) return;
    onStartMeeting(newTopic.trim());
    setNewTopic('');
    setHasStartedStream(false);
  };

  const handleSpeedChange = (newSpeed) => {
    setPlaybackSpeed(newSpeed);
    if (boardroomSession?.id && isLiveStreaming) {
      startLiveStream(boardroomSession.id, newSpeed);
    }
  };

  const handleSkipToConsensus = () => {
    if (boardroomSession?.id) {
      startLiveStream(boardroomSession.id, 'instant');
    }
  };

  const chip = 'inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold whitespace-nowrap';
  const getPhaseBadge = (phase) => {
    switch (phase) {
      case 'opening':
        return <span className={`${chip} bg-[var(--rx-soft)] text-[var(--rx-ink)]`}>Kick-off</span>;
      case 'proposal':
        return <span className={`${chip} bg-[var(--rx-soft)] text-[var(--rx-ink)]`}>Idea</span>;
      case 'critique':
        return <span className={`${chip} bg-[var(--rx-soft)] text-[var(--rx-ink)]`}>Safety check</span>;
      case 'analysis':
      case 'domain_strategy':
      case 'seo_traffic':
      case 'compliance_audit':
      case 'strategic_analysis':
        return <span className={`${chip} bg-[var(--rx-soft)] text-[var(--rx-ink)]`}>Expert view</span>;
      case 'decision':
        return <span className={`${chip} bg-[var(--rx-green)] text-white`}>Decision</span>;
      default:
        return <span className={`${chip} bg-[var(--rx-soft)] text-[var(--rx-muted)]`}>Discussion</span>;
    }
  };

  const statusLabel = (s) => (s === 'done' ? 'Done' : s === 'in_progress' ? 'Working on it' : s === 'review' ? 'Check it over' : 'To do');
  const priorityLabel = (p) => {
    const v = String(p || '').toLowerCase();
    if (v === 'high' || v === 'critical') return 'Important';
    if (v === 'low') return 'Can wait';
    return 'Normal';
  };
  const avatarOf = (slug) => (getAgentAvatar ? getAgentAvatar(slug) : `/agent-avatars/${slug}.png`);

  return (
    <aside
      className={`rx-home fixed top-0 right-0 h-full z-40 bg-[var(--rx-bg)] text-[var(--rx-ink)] border-l border-[var(--rx-line)] shadow-2xl flex flex-col transition-all duration-300 ${
        isExpanded ? 'w-full md:w-[680px]' : 'w-full md:w-[440px]'
      }`}
    >
      {/* Header */}
      <div className="px-5 min-h-[72px] border-b border-[var(--rx-line)] bg-[var(--rx-card)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-full bg-[var(--rx-green)] text-white flex items-center justify-center shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="text-[17px] font-extrabold tracking-[-0.02em] leading-tight">Team meeting</h3>
              {isLiveStreaming ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-rose-500/15 text-rose-500 text-[11px] font-bold">
                  <span className="w-2 h-2 rounded-full bg-rose-500 rx-pulse" />
                  Happening now
                </span>
              ) : boardroomSession ? (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[var(--rx-soft)] text-[var(--rx-muted)] text-[11px] font-bold">
                  Finished
                </span>
              ) : null}
            </div>
            <p className="text-[13px] text-[var(--rx-muted)] leading-tight mt-0.5 truncate">Your specialists talk it through together</p>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            onClick={() => setIsExpanded(!isExpanded)}
            className="hidden md:flex w-10 h-10 rounded-full items-center justify-center text-[var(--rx-muted)] hover:text-[var(--rx-ink)] hover:bg-[var(--rx-soft)] transition cursor-pointer"
            title={isExpanded ? 'Make narrower' : 'Make wider'}
            aria-label={isExpanded ? 'Make narrower' : 'Make wider'}
          >
            {isExpanded ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
          <button
            onClick={onClose}
            className="w-10 h-10 rounded-full flex items-center justify-center text-[var(--rx-muted)] hover:text-[var(--rx-ink)] hover:bg-[var(--rx-soft)] transition cursor-pointer"
            title="Close team meeting"
            aria-label="Close team meeting"
          >
            <X className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Goal + progress + live controls */}
      {boardroomSession && (
        <div className="px-5 py-4 border-b border-[var(--rx-line)] bg-[var(--rx-card)]/60 shrink-0 space-y-3">
          <div>
            <div className="text-[12px] font-bold text-[var(--rx-muted)]">The goal</div>
            <div className="text-[15px] font-bold leading-snug mt-0.5 line-clamp-2" title={boardroomSession.topic}>
              {boardroomSession.topic}
            </div>
          </div>

          {boardroomTasks.length > 0 && (
            <div>
              <div className="flex items-center justify-between text-[13px] mb-1.5">
                <span className="text-[var(--rx-muted)] font-medium">Progress</span>
                <span className="font-bold">{completedCount} of {boardroomTasks.length} steps done</span>
              </div>
              <div className="w-full h-2.5 bg-[var(--rx-soft)] rounded-full overflow-hidden">
                <div
                  className="h-full bg-[var(--rx-green)] transition-all duration-500 rounded-full"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-[13px] text-[var(--rx-muted)] font-medium min-w-0">
              <Radio className={`w-4 h-4 shrink-0 ${isLiveStreaming ? 'text-rose-500 rx-pulse' : ''}`} />
              <span className="truncate">{isLiveStreaming ? 'The team is talking it through' : 'Meeting finished'}</span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {isLiveStreaming ? (
                <>
                  <button
                    type="button"
                    onClick={() => handleSpeedChange(playbackSpeed === '1x' ? '2x' : '1x')}
                    className={`min-h-[36px] px-3.5 rounded-full border text-[13px] font-bold transition cursor-pointer ${
                      playbackSpeed === '2x'
                        ? 'bg-[var(--rx-ink)] text-[var(--rx-bg)] border-[var(--rx-ink)]'
                        : 'bg-[var(--rx-card)] text-[var(--rx-ink)] border-[var(--rx-line)] hover:border-[var(--rx-green)]'
                    }`}
                    title="Change how fast the meeting plays"
                  >
                    {playbackSpeed === '2x' ? 'Faster' : 'Normal speed'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSkipToConsensus}
                    className="min-h-[36px] px-3.5 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] hover:border-[var(--rx-green)] text-[13px] font-bold transition flex items-center gap-1.5 cursor-pointer"
                    title="Jump to the final decision"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    Skip to decision
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => startLiveStream(boardroomSession.id, playbackSpeed)}
                  className="min-h-[36px] px-4 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] hover:border-[var(--rx-green)] text-[13px] font-bold transition flex items-center gap-1.5 cursor-pointer"
                  title="Watch the meeting again"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Watch again
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Tabs */}
      <div className="px-5 pt-4 shrink-0">
        <div className="flex p-1 rounded-full bg-[var(--rx-soft)] border border-[var(--rx-line)]">
          {[
            { id: 'deliberation', label: `Conversation (${displayedMessages.length})`, Icon: MessageSquare },
            { id: 'tasks', label: `Who does what (${boardroomTasks.length})`, Icon: Layers },
          ].map(({ id, label, Icon }) => (
            <button
              key={id}
              onClick={() => setActiveTab(id)}
              className={`flex-1 min-h-[40px] px-3 rounded-full flex items-center justify-center gap-2 text-[13px] font-bold transition cursor-pointer ${
                activeTab === id
                  ? 'bg-[var(--rx-card)] text-[var(--rx-ink)] shadow-sm'
                  : 'text-[var(--rx-muted)] hover:text-[var(--rx-ink)]'
              }`}
            >
              <Icon className="w-4 h-4 shrink-0" />
              <span className="truncate">{label}</span>
            </button>
          ))}
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
        {activeTab === 'deliberation' ? (
          <>
            {/* Start a new meeting */}
            <form onSubmit={handleStartSubmit} className="p-4 rounded-3xl bg-[var(--rx-card)] border border-[var(--rx-line)] space-y-3">
              <label htmlFor="rx-meeting-topic" className="text-[14px] font-bold flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-[var(--rx-green)]" />
                Start a new team meeting
              </label>
              <input
                id="rx-meeting-topic"
                type="text"
                value={newTopic}
                onChange={(e) => setNewTopic(e.target.value)}
                placeholder="What should the team talk about? e.g. plan my bakery launch"
                className="w-full min-h-[46px] rounded-full bg-[var(--rx-bg)] border border-[var(--rx-line)] px-5 text-[14px] text-[var(--rx-ink)] placeholder:text-[var(--rx-muted)]/70 focus:outline-none focus:border-[var(--rx-green)] transition"
              />
              <button
                type="submit"
                disabled={!newTopic.trim()}
                className="w-full min-h-[46px] rounded-full bg-[var(--rx-green)] hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold text-[14px] transition cursor-pointer"
              >
                Start the meeting
              </button>
            </form>

            {/* Who is speaking right now */}
            {currentSpeaker && (
              <div className="p-4 rounded-3xl bg-[var(--rx-card)] border-2 border-[var(--rx-green)] flex items-center gap-3">
                <div className="relative shrink-0">
                  <img
                    src={avatarOf(currentSpeaker.agent_slug)}
                    alt={currentSpeaker.agent_name}
                    className="w-12 h-12 rounded-full object-cover bg-[var(--rx-soft)]"
                    onError={(e) => { e.target.src = '/agent-avatars/ruxt.png'; }}
                  />
                  <span className="absolute right-0 bottom-0 w-3.5 h-3.5 rounded-full bg-emerald-500 rx-pulse border-2 border-[var(--rx-card)]" />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[15px] font-bold truncate">{currentSpeaker.agent_name} is speaking</div>
                  <div className="text-[13px] text-[var(--rx-muted)] truncate">
                    {currentSpeaker.agent_role} · {currentSpeaker.index} of {currentSpeaker.total}
                  </div>
                </div>
                <div className="flex items-end gap-1 h-6 shrink-0" aria-hidden="true">
                  <span className="w-1 h-3 bg-[var(--rx-green)] rounded-full animate-bounce [animation-delay:0ms]" />
                  <span className="w-1 h-5 bg-[var(--rx-green)] rounded-full animate-bounce [animation-delay:150ms]" />
                  <span className="w-1 h-4 bg-[var(--rx-green)] rounded-full animate-bounce [animation-delay:300ms]" />
                </div>
              </div>
            )}

            {/* Conversation */}
            {displayedMessages.length === 0 && !currentSpeaker ? (
              <div className="text-center py-10 px-4 space-y-3">
                <div className="w-14 h-14 rounded-full bg-[var(--rx-soft)] flex items-center justify-center text-[var(--rx-muted)] mx-auto">
                  <Users className="w-6 h-6" />
                </div>
                <h4 className="text-[17px] font-extrabold tracking-[-0.02em]">No meeting right now</h4>
                <p className="text-[14px] text-[var(--rx-muted)] max-w-xs mx-auto leading-relaxed">
                  Type a goal above and your specialists will talk it through together, then split up the work.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {displayedMessages.map((msg, idx) => {
                  const isDecision = msg.phase === 'decision';
                  return (
                    <div
                      key={msg.id || idx}
                      className={`p-4 rounded-3xl border ${
                        isDecision
                          ? 'bg-[var(--rx-card)] border-[var(--rx-green)] border-2'
                          : 'bg-[var(--rx-card)] border-[var(--rx-line)]'
                      }`}
                    >
                      <div className="flex items-center gap-3 mb-2.5">
                        <img
                          src={avatarOf(msg.agent_slug)}
                          alt={msg.agent_name}
                          className="w-10 h-10 rounded-full object-cover bg-[var(--rx-soft)] shrink-0"
                          onError={(e) => { e.target.src = '/agent-avatars/ruxt.png'; }}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="text-[15px] font-bold leading-tight truncate">{msg.agent_name}</div>
                          <div className="text-[12px] text-[var(--rx-muted)] leading-tight mt-0.5 truncate">{msg.agent_role}</div>
                        </div>
                        <div className="shrink-0">{getPhaseBadge(msg.phase)}</div>
                      </div>

                      <div className="text-[14px] text-[var(--rx-ink)] leading-relaxed whitespace-pre-wrap select-text">
                        {msg.message}
                      </div>

                      {isDecision && (
                        <div className="mt-3.5 pt-3 border-t border-[var(--rx-line)] flex items-center justify-between gap-2 flex-wrap">
                          <span className="text-[13px] font-bold flex items-center gap-1.5">
                            <CheckCircle2 className="w-4 h-4 text-[var(--rx-green)]" />
                            The team agreed on a plan
                          </span>
                          <button
                            type="button"
                            onClick={() => setActiveTab('tasks')}
                            className="text-[13px] font-bold text-[var(--rx-green)] hover:underline flex items-center gap-0.5 cursor-pointer"
                          >
                            See who does what ({boardroomTasks.length})
                            <ChevronRight className="w-4 h-4" />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
                <div ref={transcriptEndRef} />
              </div>
            )}
          </>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[14px] font-bold">The plan, step by step</span>
              <button
                onClick={onViewKanban}
                className="text-[13px] text-[var(--rx-green)] hover:underline font-bold flex items-center gap-1 cursor-pointer"
              >
                Open My projects <ExternalLink className="w-3.5 h-3.5" />
              </button>
            </div>

            {boardroomTasks.length === 0 ? (
              <p className="text-[14px] text-[var(--rx-muted)] py-8 text-center">Nothing planned yet. Start a team meeting first.</p>
            ) : (
              boardroomTasks.map((t, idx) => {
                const done = t.status === 'done';
                const working = t.status === 'in_progress';
                return (
                  <div
                    key={t.id || idx}
                    className={`p-4 rounded-3xl border bg-[var(--rx-card)] ${
                      working ? 'border-[var(--rx-green)] border-2' : 'border-[var(--rx-line)]'
                    }`}
                  >
                    <div className="flex items-start gap-3">
                      <span
                        className={`w-7 h-7 rounded-full flex items-center justify-center text-[13px] font-bold shrink-0 ${
                          done ? 'bg-[var(--rx-green)] text-white' : 'bg-[var(--rx-soft)] text-[var(--rx-ink)]'
                        }`}
                      >
                        {done ? <CheckCircle2 className="w-4 h-4" /> : idx + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className={`text-[15px] font-bold leading-snug ${done ? 'line-through text-[var(--rx-muted)]' : ''}`}>
                          {t.title}
                        </div>
                        {t.description && (
                          <p className="text-[13px] text-[var(--rx-muted)] mt-1 line-clamp-2 leading-relaxed">{t.description}</p>
                        )}
                      </div>
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-[13px] text-[var(--rx-muted)]">
                        Who: <strong className="text-[var(--rx-ink)] font-bold">{t.agent_id}</strong>
                        {t.priority ? <span> · {priorityLabel(t.priority)}</span> : null}
                      </span>
                      <span
                        className={`${chip} ${
                          done
                            ? 'bg-[var(--rx-green)] text-white'
                            : working
                              ? 'bg-[var(--rx-soft)] text-[var(--rx-green)]'
                              : 'bg-[var(--rx-soft)] text-[var(--rx-muted)]'
                        }`}
                      >
                        {statusLabel(t.status)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>

      {/* Action bar */}
      {boardroomTasks.length > 0 && (
        <div className="px-5 py-4 bg-[var(--rx-card)] border-t border-[var(--rx-line)] flex items-center gap-2.5 shrink-0">
          <button
            onClick={onExecuteNext}
            disabled={isExecuting || completedCount === boardroomTasks.length}
            className="flex-1 min-h-[48px] px-4 rounded-full bg-[var(--rx-green)] hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed text-white font-bold text-[14px] flex items-center justify-center gap-2 transition cursor-pointer"
          >
            {isExecuting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4 fill-current" />}
            <span>Do the next step</span>
          </button>

          <button
            onClick={onExecuteAll}
            disabled={isExecuting || completedCount === boardroomTasks.length}
            className="min-h-[48px] px-4 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] hover:border-[var(--rx-green)] disabled:opacity-40 disabled:cursor-not-allowed font-bold text-[14px] flex items-center gap-2 transition shrink-0 cursor-pointer"
            title="Let the team finish every step"
          >
            <FastForward className="w-4 h-4 fill-current" />
            <span>Do everything</span>
          </button>

          <button
            onClick={onViewKanban}
            className="w-12 h-12 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-muted)] hover:text-[var(--rx-ink)] hover:border-[var(--rx-green)] flex items-center justify-center transition shrink-0 cursor-pointer"
            title="See it in My projects"
            aria-label="See it in My projects"
          >
            <Layers className="w-5 h-5" />
          </button>
        </div>
      )}
    </aside>
  );
}
