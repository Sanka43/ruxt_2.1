import React, { useState, useEffect, useRef } from 'react';
import { 
  Terminal, 
  CheckCircle2, 
  Loader2, 
  FolderOpen, 
  ExternalLink, 
  Code, 
  Square, 
  Layers, 
  Activity, 
  MousePointer, 
  ChevronRight,
  Eye,
  Copy,
  Check
} from 'lucide-react';

export default function DesktopLiveOperatorCard({ desktopAction, headless = false }) {
  const [jobState, setJobState] = useState(desktopAction || {});
  const [logs, setLogs] = useState([]);
  const [currentStepIndex, setCurrentStepIndex] = useState(0);
  const [progress, setProgress] = useState(10);
  const [status, setStatus] = useState('running');
  const [copied, setCopied] = useState(false);
  const [showScriptModal, setShowScriptModal] = useState(false);
  const [visionSnapshot, setVisionSnapshot] = useState(null);
  const [targetCoord, setTargetCoord] = useState(null);
  const [aiThought, setAiThought] = useState('');
  const [approval, setApproval] = useState(null); // pending safety-gate request, if any
  const logEndRef = useRef(null);
  const canvasRef = useRef(null);

  const jobId = jobState?.jobId;
  const steps = jobState?.steps || [
    { id: 1, description: 'Discovering host application and runtime...' },
    { id: 2, description: 'Simulating visible mouse navigation to workspace...' },
    { id: 3, description: 'Synthesizing dynamic automation code...' },
    { id: 4, description: 'Executing task and compiling 3D scene...' },
    { id: 5, description: 'Finalizing deliverables...' }
  ];

  // 1. Subscribe to Live SSE events from backend & sync with Electron Floating HUD Banner
  useEffect(() => {
    if (!jobId) return;

    // Show on-screen floating HUD banner via Electron IPC
    if (window.ruxtDesktop?.showOverlay) {
      window.ruxtDesktop.showOverlay({
        taskName: jobState.taskTitle || 'Desktop Task',
        stepText: steps[0]?.description || 'Initializing...',
        actionIcon: '⚡',
        progress: 10
      });
    }

    const eventSource = new EventSource(`/api/desktop/stream/${jobId}`);

    eventSource.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);

        if (data.type === 'log') {
          setLogs(prev => [...prev.slice(-80), data.text]);
          if (data.text?.includes('[Vision Observation]')) {
            setAiThought(data.text.replace('[Vision Observation]', '').trim());
          }
        } else if (data.type === 'vision_snapshot') {
          if (data.image) setVisionSnapshot(data.image);
        } else if (data.type === 'target_coordinate') {
          setTargetCoord({ x: data.x, y: data.y });
        } else if (data.type === 'step_start') {
          setCurrentStepIndex(data.stepIndex);
          setProgress(data.progress || Math.round(((data.stepIndex + 1) / steps.length) * 100));

          // Sync with Electron Overlay HUD
          if (window.ruxtDesktop?.updateOverlay) {
            window.ruxtDesktop.updateOverlay({
              taskName: jobState.taskTitle,
              stepText: data.description,
              actionIcon: data.actionIcon || '⚙️',
              progress: data.progress
            });
          }
        } else if (data.type === 'approval_required') {
          setApproval({ message: data.message, reason: data.reason, action: data.action });
          window.ruxtDesktop?.updateOverlay?.({
            type: 'approval_required',
            taskName: jobState.taskTitle,
            message: data.message,
            reason: data.reason
          });
        } else if (data.type === 'approval_resolved') {
          setApproval(null);
          window.ruxtDesktop?.updateOverlay?.({ type: 'approval_resolved' });
        } else if (data.type === 'waiting_for_user') {
          window.ruxtDesktop?.updateOverlay?.({
            type: 'waiting_for_user',
            taskName: jobState.taskTitle,
            message: data.message
          });
        } else if (data.type === 'resumed') {
          window.ruxtDesktop?.updateOverlay?.({ type: 'resumed' });
        } else if (data.type === 'step_done') {
          setProgress(data.progress || 100);
        } else if (data.type === 'complete') {
          setStatus('completed');
          setProgress(100);
          eventSource.close();

          // Auto-hide HUD overlay after 3 seconds on success
          if (window.ruxtDesktop?.updateOverlay) {
            window.ruxtDesktop.updateOverlay({
              taskName: jobState.taskTitle,
              stepText: 'Task successfully completed!',
              actionIcon: '✅',
              progress: 100
            });
            setTimeout(() => {
              window.ruxtDesktop?.hideOverlay?.();
            }, 3000);
          }
        } else if (data.type === 'aborted' || data.type === 'error') {
          setStatus('aborted');
          eventSource.close();
          if (window.ruxtDesktop?.hideOverlay) {
            setTimeout(() => window.ruxtDesktop.hideOverlay(), 1500);
          }
        }
      } catch (_) {}
    };

    eventSource.onerror = () => {
      eventSource.close();
    };

    // Listen for abort from floating HUD
    const handleAbortFromHUD = () => {
      handleAbort();
    };
    if (window.ruxtDesktop?.onAbort) {
      window.ruxtDesktop.onAbort(handleAbortFromHUD);
    }

    return () => {
      eventSource.close();
    };
  }, [jobId]);

  // Auto scroll logs
  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  // 2. Interactive 3D Canvas Visualizer (Procedural 3D Car Wireframe)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let animationFrameId;
    let angle = 0;

    const render3DCar = () => {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const cx = canvas.width / 2;
      const cy = canvas.height / 2 + 10;
      const rad = angle * (Math.PI / 180);

      // Rotate coordinates
      const project = (x, y, z) => {
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const rx = x * cos - z * sin;
        const rz = x * sin + z * cos + 240;
        const scale = 220 / Math.max(rz, 20);
        return {
          px: cx + rx * scale,
          py: cy - y * scale
        };
      };

      // Car 3D Box vertices
      const chassis = [
        [-60, -15, -30], [60, -15, -30], [60, 5, -30], [-60, 5, -30],
        [-60, -15, 30], [60, -15, 30], [60, 5, 30], [-60, 5, 30]
      ];
      const cabin = [
        [-25, 5, -22], [25, 5, -22], [15, 25, -18], [-20, 25, -18],
        [-25, 5, 22], [25, 5, 22], [15, 25, 18], [-20, 25, 18]
      ];

      // Draw shadow
      ctx.beginPath();
      ctx.ellipse(cx, cy + 28, 75, 24, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.fill();

      // Draw wireframe lines
      const drawBox = (pts, color) => {
        const p = pts.map(pt => project(pt[0], pt[1], pt[2]));
        const edges = [
          [0,1],[1,2],[2,3],[3,0],
          [4,5],[5,6],[6,7],[7,4],
          [0,4],[1,5],[2,6],[3,7]
        ];
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        edges.forEach(([i, j]) => {
          ctx.beginPath();
          ctx.moveTo(p[i].px, p[i].py);
          ctx.lineTo(p[j].px, p[j].py);
          ctx.stroke();
        });
      };

      // Draw chassis and cabin
      drawBox(chassis, '#38bdf8');
      drawBox(cabin, '#06b6d4');

      // Draw Wheels
      const wheels = [
        [-40, -18, -32], [40, -18, -32],
        [-40, -18, 32], [40, -18, 32]
      ];
      wheels.forEach(w => {
        const wp = project(w[0], w[1], w[2]);
        ctx.beginPath();
        ctx.arc(wp.px, wp.py, 7, 0, Math.PI * 2);
        ctx.fillStyle = '#10b981';
        ctx.fill();
        ctx.strokeStyle = '#f8fafc';
        ctx.stroke();
      });

      angle = (angle + 1.2) % 360;
      animationFrameId = requestAnimationFrame(render3DCar);
    };

    render3DCar();

    return () => {
      cancelAnimationFrame(animationFrameId);
    };
  }, []);

  // 3. Action Handlers
  const answerApproval = async (decision) => {
    setApproval(null);
    try {
      await fetch('/api/desktop/approval', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision })
      });
    } catch (_) {}
  };

  const handleAbort = async () => {
    if (!jobId) return;
    setStatus('aborted');
    try {
      await fetch(`/api/desktop/abort/${jobId}`, { method: 'POST' });
    } catch (_) {}
    if (window.ruxtDesktop?.hideOverlay) {
      window.ruxtDesktop.hideOverlay();
    }
  };

  const handleOpenExplorer = async () => {
    if (!jobState?.jobDir) return;
    try {
      await fetch('/api/desktop/open-explorer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetPath: jobState.jobDir })
      });
    } catch (_) {}
  };

  const handleLaunchApp = async () => {
    try {
      await fetch('/api/desktop/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appName: jobState?.appSlug || 'blender' })
      });
    } catch (_) {}
  };

  const copyScript = () => {
    if (jobState?.scriptCode) {
      navigator.clipboard.writeText(jobState.scriptCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  if (headless) {
    // Dynamic island card is rendered on the desktop screen via Electron overlay
    return null;
  }

  const appLabel = jobState?.appName || 'your computer';
  const stateWord = status === 'completed' ? 'Done' : status === 'aborted' ? 'Stopped' : 'Working on it';
  const pill = 'inline-flex items-center px-2.5 py-0.5 rounded-full text-[12px] font-bold whitespace-nowrap';
  const outlineBtn = 'min-h-[40px] px-4 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] hover:border-[var(--rx-green)] text-[13px] font-bold flex items-center gap-2 transition cursor-pointer';

  return (
    <div className="rx-home mt-4 rounded-3xl bg-[var(--rx-card)] text-[var(--rx-ink)] border border-[var(--rx-line)] overflow-hidden">
      {/* Header */}
      <div className="p-4 sm:p-5 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-11 h-11 rounded-full bg-[var(--rx-green)] text-white flex items-center justify-center shrink-0">
            {status === 'completed' ? <CheckCircle2 className="w-5 h-5" /> : <Activity className="w-5 h-5 rx-pulse" />}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[16px] font-extrabold tracking-[-0.02em] leading-tight">
                {jobState?.taskTitle || 'Working on your request'}
              </span>
              <span
                className={`${pill} ${
                  status === 'completed'
                    ? 'bg-[var(--rx-green)] text-white'
                    : status === 'aborted'
                      ? 'bg-rose-500/15 text-rose-500'
                      : 'bg-[var(--rx-soft)] text-[var(--rx-green)]'
                }`}
              >
                {stateWord}
              </span>
            </div>
            <p className="text-[13px] text-[var(--rx-muted)] mt-0.5">
              Using <strong className="text-[var(--rx-ink)] font-bold">{appLabel}</strong> for you
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {status === 'running' && (
            <button onClick={handleAbort} className={outlineBtn} title="Stop this task">
              <Square className="w-3.5 h-3.5 fill-current text-rose-500" />
              Stop
            </button>
          )}
          {jobState?.jobDir && (
            <button onClick={handleOpenExplorer} className={outlineBtn} title="Open the folder with the files">
              <FolderOpen className="w-4 h-4" />
              Open files
            </button>
          )}
        </div>
      </div>

      {/* Needs the user's OK */}
      {status === 'running' && approval && (
        <div className="mx-4 sm:mx-5 mb-4 p-4 rounded-2xl bg-[var(--rx-soft)] border border-[var(--rx-green)] flex items-center justify-between gap-3 flex-wrap" role="alert">
          <div className="text-[14px] font-bold min-w-0">
            I need your OK first
            <div className="text-[13px] font-medium text-[var(--rx-muted)] mt-0.5 break-words">{approval.message || 'Is it fine to go ahead with this step?'}</div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={() => answerApproval('approve')}
              className="min-h-[40px] px-5 rounded-full bg-[var(--rx-green)] hover:brightness-110 text-white text-[13px] font-bold transition cursor-pointer"
            >
              Yes, go ahead
            </button>
            <button onClick={() => answerApproval('deny')} className={outlineBtn}>
              No
            </button>
          </div>
        </div>
      )}

      {/* Progress */}
      <div className="w-full bg-[var(--rx-soft)] h-2 overflow-hidden">
        <div className="h-full bg-[var(--rx-green)] transition-all duration-300" style={{ width: `${progress}%` }} />
      </div>

      <div className={`p-4 sm:p-5 grid grid-cols-1 gap-5 ${visionSnapshot || jobState?.previewType === 'vision_stream' || jobState?.appSlug === 'notepad' || jobState?.previewType === 'text' ? 'md:grid-cols-12' : ''}`}>
        {/* Steps */}
        <div className="md:col-span-5 space-y-2.5">
          <h4 className="text-[14px] font-bold flex items-center gap-2 mb-1">
            <Layers className="w-4 h-4 text-[var(--rx-green)]" />
            What I am doing
          </h4>

          {steps.map((st, idx) => {
            const isPast = idx < currentStepIndex || status === 'completed';
            const isCurrent = idx === currentStepIndex && status === 'running';
            return (
              <div
                key={st.id || idx}
                className={`p-3 rounded-2xl border flex items-start gap-3 ${
                  isCurrent ? 'bg-[var(--rx-soft)] border-[var(--rx-green)]' : 'bg-[var(--rx-bg)] border-[var(--rx-line)]'
                }`}
              >
                <div className="mt-0.5 shrink-0">
                  {isPast ? (
                    <CheckCircle2 className="w-5 h-5 text-[var(--rx-green)]" />
                  ) : isCurrent ? (
                    <Loader2 className="w-5 h-5 text-[var(--rx-green)] animate-spin" />
                  ) : (
                    <div className="w-5 h-5 rounded-full border border-[var(--rx-line)] flex items-center justify-center text-[11px] font-bold text-[var(--rx-muted)]">
                      {idx + 1}
                    </div>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className={`text-[14px] font-semibold leading-snug ${isPast || isCurrent ? '' : 'text-[var(--rx-muted)]'}`}>
                    {st.description}
                  </p>
                  {isCurrent && <span className="inline-block mt-1 text-[12px] text-[var(--rx-green)] font-bold">Working on this now…</span>}
                </div>
              </div>
            );
          })}
        </div>

        {/* Live preview, only when there is something real to show */}
        {(visionSnapshot || jobState?.previewType === 'vision_stream') ? (
          <div className="md:col-span-7 rounded-2xl bg-[var(--rx-bg)] border border-[var(--rx-line)] p-3">
            <div className="text-[14px] font-bold flex items-center gap-2 mb-2.5">
              <Eye className="w-4 h-4 text-[var(--rx-green)]" />
              What I see on your screen
            </div>
            {visionSnapshot ? (
              <div className="relative w-full aspect-video rounded-xl overflow-hidden border border-[var(--rx-line)] bg-black flex items-center justify-center">
                <img src={visionSnapshot} alt="Your screen right now" className="w-full h-full object-contain" />
                {targetCoord && (
                  <div
                    className="absolute w-8 h-8 -ml-4 -mt-4 rounded-full border-2 border-rose-500 bg-rose-500/20 animate-ping flex items-center justify-center pointer-events-none"
                    style={{
                      left: `${Math.min(95, Math.max(5, (targetCoord.x / 1536) * 100))}%`,
                      top: `${Math.min(95, Math.max(5, (targetCoord.y / 864) * 100))}%`
                    }}
                  >
                    <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                  </div>
                )}
              </div>
            ) : (
              <div className="w-full aspect-video rounded-xl border border-dashed border-[var(--rx-line)] flex flex-col items-center justify-center gap-2 text-[var(--rx-muted)] text-[13px]">
                <Loader2 className="w-5 h-5 text-[var(--rx-green)] animate-spin" />
                <span>Looking at your screen…</span>
              </div>
            )}
            {aiThought && (
              <div className="mt-2.5 text-[13px] bg-[var(--rx-soft)] rounded-xl p-3 text-[var(--rx-ink)] leading-relaxed">
                <strong className="font-bold">What I am thinking:</strong> {aiThought}
              </div>
            )}
          </div>
        ) : (jobState?.appSlug === 'notepad' || jobState?.previewType === 'text') ? (
          <div className="md:col-span-7 rounded-2xl bg-[var(--rx-bg)] border border-[var(--rx-line)] p-3">
            <div className="text-[14px] font-bold mb-2.5">Your document</div>
            <div className="max-h-44 overflow-y-auto whitespace-pre-wrap leading-relaxed bg-[var(--rx-card)] p-3 rounded-xl border border-[var(--rx-line)] text-[14px] select-text">
              {jobState?.scriptCode || 'Writing your document…'}
            </div>
          </div>
        ) : null}
      </div>

      {/* Open the app */}
      {jobState?.appName && (
        <div className="px-4 sm:px-5 pb-4 flex items-center justify-between gap-3 flex-wrap">
          <button onClick={handleLaunchApp} className={outlineBtn}>
            <ExternalLink className="w-4 h-4" />
            Open {jobState.appName}
          </button>
          <button
            onClick={() => setShowScriptModal(!showScriptModal)}
            className="text-[13px] font-bold text-[var(--rx-muted)] hover:text-[var(--rx-ink)] flex items-center gap-1.5 cursor-pointer"
            aria-expanded={showScriptModal}
          >
            <ChevronRight className={`w-4 h-4 transition ${showScriptModal ? 'rotate-90' : ''}`} />
            {showScriptModal ? 'Hide the technical details' : 'Show the technical details'}
          </button>
        </div>
      )}
      {!jobState?.appName && (
        <div className="px-4 sm:px-5 pb-4 flex justify-end">
          <button
            onClick={() => setShowScriptModal(!showScriptModal)}
            className="text-[13px] font-bold text-[var(--rx-muted)] hover:text-[var(--rx-ink)] flex items-center gap-1.5 cursor-pointer"
            aria-expanded={showScriptModal}
          >
            <ChevronRight className={`w-4 h-4 transition ${showScriptModal ? 'rotate-90' : ''}`} />
            {showScriptModal ? 'Hide the technical details' : 'Show the technical details'}
          </button>
        </div>
      )}

      {/* Technical details: hidden by default, for people who want them */}
      {showScriptModal && (
        <div className="border-t border-[var(--rx-line)] p-4 sm:p-5 bg-[var(--rx-bg)] space-y-4">
          <div>
            <div className="text-[13px] font-bold text-[var(--rx-muted)] mb-2">Activity log ({logs.length})</div>
            <div className="max-h-40 overflow-y-auto space-y-1 font-mono text-[12px] text-[var(--rx-muted)] bg-[var(--rx-card)] border border-[var(--rx-line)] rounded-xl p-3 select-text">
              {logs.length === 0 ? (
                <p className="italic">Nothing logged yet…</p>
              ) : (
                logs.map((log, i) => (
                  <div key={i} className="leading-relaxed break-words">{log}</div>
                ))
              )}
              <div ref={logEndRef} />
            </div>
          </div>

          {jobState?.scriptCode && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <span className="text-[13px] font-bold text-[var(--rx-muted)]">Script ({jobState?.scriptFilename || 'task'})</span>
                <button onClick={copyScript} className="min-h-[32px] px-3 rounded-full border border-[var(--rx-line)] bg-[var(--rx-card)] text-[var(--rx-ink)] text-[12px] font-bold flex items-center gap-1.5 cursor-pointer">
                  {copied ? <Check className="w-3.5 h-3.5 text-[var(--rx-green)]" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
              <pre className="max-h-48 overflow-auto p-3 rounded-xl bg-[var(--rx-card)] border border-[var(--rx-line)] text-[var(--rx-ink)] text-[12px] font-mono select-text">
                {jobState.scriptCode}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
