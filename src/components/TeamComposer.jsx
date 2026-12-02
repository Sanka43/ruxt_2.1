import React, { useMemo, useRef, useState } from 'react';
import { Plus, Mic, ArrowUp, Paperclip, X, Terminal } from 'lucide-react';

// The message box of the team chat: the same look as a chat with a single specialist.
// Type @ to pick a teammate to talk to, / for commands, attach plain-text files, or dictate.

export const SLASH_ACTIONS = [
  { id: 'reset', prefix: '/reset', title: 'Start the idea over', description: 'Forget the project idea being shaped in this chat (finished projects stay)', category: 'Chat' }
];

const TEXT_EXT = /\.(txt|md|markdown|json|csv|tsv|log|js|jsx|ts|tsx|mjs|cjs|css|scss|html|htm|xml|yml|yaml|toml|ini|py|rb|go|rs|java|c|h|cpp|cs|php|sh|sql|env\.example)$/i;
const MAX_FILE_BYTES = 200 * 1024;
const MENTION_RE = /(?:^|\s)@([a-zA-Z0-9_\-]*)$/;
const SLASH_RE = /(?:^|\s)\/([a-zA-Z0-9_\-]*)$/;

export default function TeamComposer({ value, onChange, files, onFilesChange, members = [], getAgentAvatar, disabled = false, placeholder, onSend, onSlash, onProblem }) {
  const [auto, setAuto] = useState(null); // { mode: 'mention' | 'action', query, index }
  const [recording, setRecording] = useState(false);
  const box = useRef(null);
  const picker = useRef(null);
  const latest = useRef(value);
  latest.current = value;

  const items = useMemo(() => {
    if (!auto) return [];
    const q = auto.query.trim().toLowerCase();
    if (auto.mode === 'mention') {
      return members.filter((m) => !q || m.name.toLowerCase().includes(q) || m.slug.toLowerCase().includes(q) || (m.role || '').toLowerCase().includes(q));
    }
    return SLASH_ACTIONS.filter((a) => !q || a.prefix.includes(q) || a.title.toLowerCase().includes(q));
  }, [auto, members]);

  const track = (el) => {
    const upTo = el.value.slice(0, el.selectionStart ?? el.value.length);
    const at = upTo.match(MENTION_RE);
    const slash = upTo.match(SLASH_RE);
    if (at) setAuto({ mode: 'mention', query: at[1], index: 0 });
    else if (slash) setAuto({ mode: 'action', query: slash[1], index: 0 });
    else setAuto(null);
  };

  const replaceToken = (re, text) => {
    const el = box.current;
    const pos = el ? el.selectionStart : value.length;
    const before = value.slice(0, pos).replace(re, (m) => `${/^\s/.test(m) ? m[0] : ''}${text}`);
    onChange(before + value.slice(pos));
    setAuto(null);
    setTimeout(() => { if (el) { el.focus(); el.setSelectionRange(before.length, before.length); } }, 10);
  };

  const pick = (item) => {
    if (auto?.mode === 'mention') { replaceToken(MENTION_RE, `@${item.name} `); return; }
    if (item.id === 'reset') { onChange(value.replace(SLASH_RE, '').trimEnd()); setAuto(null); onSlash?.('reset'); return; }
    replaceToken(SLASH_RE, `${item.prefix} `);
  };

  const onKeyDown = (e) => {
    if (auto && items.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setAuto((a) => ({ ...a, index: (a.index + 1) % items.length })); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setAuto((a) => ({ ...a, index: (a.index - 1 + items.length) % items.length })); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(items[auto.index] || items[0]); return; }
    }
    if (e.key === 'Escape' && auto) { e.preventDefault(); setAuto(null); return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (canSend) onSend(); }
  };

  const attach = (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    for (const f of picked) {
      if (!(f.type.startsWith('text/') || TEXT_EXT.test(f.name))) { onProblem?.(`${f.name}: only text and code files can be attached for now.`); continue; }
      if (f.size > MAX_FILE_BYTES) { onProblem?.(`${f.name} is too big (max 200 KB).`); continue; }
      const reader = new FileReader();
      reader.onload = () => onFilesChange((cur) => (cur.length >= 3 ? cur : [...cur, { id: `${Date.now()}-${Math.random()}`, name: f.name, size: `${(f.size / 1024).toFixed(1)} KB`, text: String(reader.result || '') }]));
      reader.readAsText(f);
    }
  };

  const toggleVoice = () => {
    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Rec) { onProblem?.('Voice input is not supported in this browser.'); return; }
    if (recording) { try { window._ruxtTeamRec?.stop(); } catch (_) { /* already stopped */ } window._ruxtTeamRec = null; setRecording(false); return; }
    try {
      const rec = new Rec();
      rec.continuous = true; rec.interimResults = false; rec.lang = 'en-US';
      rec.onstart = () => setRecording(true);
      rec.onresult = (ev) => {
        let t = '';
        for (let i = ev.resultIndex; i < ev.results.length; i += 1) t += ev.results[i][0].transcript;
        if (t) onChange(`${latest.current ? `${latest.current} ` : ''}${t}`);
      };
      rec.onerror = () => setRecording(false);
      rec.onend = () => setRecording(false);
      window._ruxtTeamRec = rec;
      rec.start();
    } catch (_) { setRecording(false); }
  };

  const canSend = !disabled && (value.trim().length > 0 || files.length > 0);
  const lines = Math.min(5, Math.max(2, value.split('\n').length));

  return (
    <div className="relative">
      {auto && items.length > 0 ? (
        <div ref={picker} className="absolute bottom-full left-0 right-0 mb-2 z-30 max-h-64 overflow-y-auto rounded-2xl border border-[var(--rx-line)] bg-[var(--rx-card)] shadow-2xl p-1" role="listbox" aria-label={auto.mode === 'mention' ? 'Teammates' : 'Commands'}>
          <div className="px-3 py-1.5 text-[11px] font-bold text-[var(--rx-muted)]">{auto.mode === 'mention' ? 'Talk to a teammate' : 'Commands'} · ↑↓ choose · Enter select · Esc close</div>
          {items.map((it, i) => (
            <div key={it.slug || it.id} role="option" aria-selected={i === auto.index} onMouseEnter={() => setAuto((a) => ({ ...a, index: i }))} onMouseDown={(e) => { e.preventDefault(); pick(it); }}
              className={`flex items-center gap-2.5 px-3 py-2 rounded-xl cursor-pointer ${i === auto.index ? 'bg-[var(--rx-soft)]' : ''}`}>
              {auto.mode === 'mention' ? (
                <>
                  <img src={getAgentAvatar ? getAgentAvatar(it.slug) : ''} alt="" className="w-7 h-7 rounded-lg object-cover shrink-0" onError={(e) => { e.target.style.visibility = 'hidden'; }} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2"><span className="text-sm font-semibold truncate">{it.name}</span>{it.leader ? <span className="text-[10px] px-1.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300 font-bold">LEADER</span> : null}</div>
                    <div className="text-[11px] text-[var(--rx-muted)] truncate">{it.role}</div>
                  </div>
                </>
              ) : (
                <>
                  <span className="w-7 h-7 rounded-lg bg-[var(--rx-soft)] flex items-center justify-center shrink-0"><Terminal className="w-3.5 h-3.5" /></span>
                  <div className="min-w-0 flex-1"><div className="text-sm"><span className="font-mono font-bold">{it.prefix}</span> {it.title}</div><div className="text-[11px] text-[var(--rx-muted)] truncate">{it.description}</div></div>
                </>
              )}
            </div>
          ))}
        </div>
      ) : null}

      <div className="bg-[var(--rx-card)] rounded-[28px] border border-[var(--rx-line)] shadow-[0_16px_40px_rgba(15,110,90,0.10)] focus-within:border-[var(--rx-green)] transition-all p-4">
        {files.length > 0 ? (
          <div className="flex flex-wrap gap-2 mb-2 pb-2 border-b border-[var(--rx-line)]">
            {files.map((f) => (
              <div key={f.id} className="flex items-center gap-1.5 pl-2 pr-1.5 py-1 rounded-lg bg-[var(--rx-soft)] border border-[var(--rx-line)] text-xs">
                <Paperclip className="w-3 h-3 text-[var(--rx-muted)]" />
                <span className="max-w-[130px] truncate text-[11px] font-medium">{f.name}</span>
                <span className="text-[9px] text-[var(--rx-muted)] font-mono">({f.size})</span>
                <button type="button" onClick={() => onFilesChange((cur) => cur.filter((x) => x.id !== f.id))} className="p-0.5 hover:text-rose-500 rounded cursor-pointer" aria-label={`Remove ${f.name}`}><X className="w-3 h-3" /></button>
              </div>
            ))}
          </div>
        ) : null}

        <textarea ref={box} rows={lines} value={value} disabled={disabled} maxLength={2000}
          onChange={(e) => { onChange(e.target.value); track(e.target); }} onKeyDown={onKeyDown} onClick={(e) => track(e.target)}
          placeholder={placeholder || 'Write your message here…'} aria-label="Message"
          className="w-full bg-transparent border-0 text-[var(--rx-ink)] placeholder:text-[var(--rx-muted)]/70 text-base focus:outline-none resize-none leading-relaxed min-h-[44px] overflow-y-auto" style={{ maxHeight: '140px' }} />

        <input type="file" multiple className="hidden" id="team-chat-file" onChange={attach} accept="text/*,.md,.json,.csv,.js,.jsx,.ts,.tsx,.css,.html,.xml,.yml,.yaml,.py,.java,.go,.rs,.php,.sh,.sql" />
        <div className="flex items-center justify-between pt-2 border-t border-[var(--rx-line)] flex-wrap gap-2">
          <button type="button" onClick={() => document.getElementById('team-chat-file')?.click()} disabled={disabled || files.length >= 3}
            className="min-h-[40px] px-4 rounded-full border border-[var(--rx-line)] text-sm font-bold hover:border-[var(--rx-green)] flex items-center gap-2 transition cursor-pointer disabled:opacity-50" title="Attach a text or code file (up to 3)">
            <Plus className="w-4 h-4" /><span>Add a file</span>
          </button>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={toggleVoice} className={`w-10 h-10 rounded-full flex items-center justify-center transition cursor-pointer ${recording ? 'bg-rose-600 text-white animate-pulse' : 'text-[var(--rx-muted)] hover:bg-[var(--rx-soft)]'}`} title={recording ? 'Listening… click to stop' : 'Voice input'} aria-pressed={recording}><Mic className="w-3.5 h-3.5" /></button>
            <button type="button" onClick={() => canSend && onSend()} disabled={!canSend} title="Send message (Enter)" aria-label="Send"
              className={`w-10 h-10 rounded-full flex items-center justify-center transition ${canSend ? 'bg-[var(--rx-green)] hover:brightness-110 text-white cursor-pointer' : 'bg-[var(--rx-soft)] text-[var(--rx-muted)] cursor-not-allowed'}`}><ArrowUp className="w-3.5 h-3.5 stroke-[2.5]" /></button>
          </div>
        </div>
      </div>
      <div className="flex items-center justify-between px-2 mt-1.5 text-[11px] text-[var(--rx-muted)]">
        <span className="hidden sm:inline">Use @ to mention • / for commands</span>
        <span className="ml-auto">Press <kbd className="px-1 rounded bg-[var(--rx-soft)] border border-[var(--rx-line)] font-mono text-[9px]">Enter</kbd> to send</span>
      </div>
    </div>
  );
}
