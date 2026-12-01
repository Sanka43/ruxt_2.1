// RuXt built-in browser MCP server (stdio, JSON-RPC 2.0, newline-delimited).
// Launched by mcpClientManager for an agent whose manifest has  "mcpServers": { "browser": { "builtin": "browser" } }.
// Env:  RUXT_BROWSER_POLICY  JSON from permissions.browser   RUXT_BROWSER_PROFILE  persistent profile folder
// Every rule that matters (allowed sites, secret fields, sensitive clicks) is enforced here, not in the prompt.

import readline from 'readline';
import http from 'http';
import { randomBytes } from 'crypto';
import { spawn } from 'child_process';
import { findBrowserExecutable, freePort, waitForDevTools, isSignInHost, restartUrlFor } from '../services/browserLaunch.js';
import path from 'path';
import fs from 'fs';
import { normalizeBrowserPolicy, checkUrl, isSensitiveClick, isSecretField, wrapUntrusted } from '../services/browserPolicy.js';

const policy = normalizeBrowserPolicy(safeJson(process.env.RUXT_BROWSER_POLICY));
const profileDir = process.env.RUXT_BROWSER_PROFILE || path.join(process.cwd(), 'data', 'browser-profiles', 'default');
const ACTION_TIMEOUT = Number(process.env.RUXT_BROWSER_ACTION_TIMEOUT_MS) || 15_000;
const USER_WAIT_MAX_MS = 10 * 60_000;

function safeJson(s) { try { return JSON.parse(s || '{}'); } catch (_) { return {}; } }

// ---------------------------------------------------------------- browser session (lazy)

let context = null;
let activePage = null;
let blockedNav = null;
let browserHandle = null; // set when we attached to a Chrome we started ourselves
let browserProc = null;
let browserPort = 0;
let browserExe = '';
let detached = false; // true while the person has the window and nothing of ours is attached to it
let reattaching = null;
let lastSiteUrl = '';
const cache = { url: '', title: '', shot: null };

// Preferred: start the installed Chrome/Edge as an ordinary process and attach over the DevTools port. Nothing in
// it says "automated", so a person can sign in (Google refuses sign-in in a test-driver launch).
async function launchAttached(chromium) {
  const exe = findBrowserExecutable();
  if (!exe) return null;
  const port = await freePort();
  browserPort = port; browserExe = exe;
  const args = [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profileDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-session-crashed-bubble', ...(policy.headless ? ['--headless=new'] : []), 'about:blank'];
  const proc = spawn(exe, args, { stdio: 'ignore' });
  browserProc = proc;
  proc.on('exit', () => { if (browserProc === proc) { browserProc = null; browserHandle = null; context = null; activePage = null; detached = false; } });
  try {
    await waitForDevTools(port);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    browserHandle = browser;
    browser.on('disconnected', () => { if (browserHandle === browser) { browserHandle = null; context = null; activePage = null; } });
    const ctx = browser.contexts()[0] || await browser.newContext();
    try { await (await browser.newBrowserCDPSession()).send('Browser.setDownloadBehavior', { behavior: 'deny' }); } catch (_) { /* older Chrome */ }
    return ctx;
  } catch (e) {
    try { proc.kill(); } catch (_) {}
    browserProc = null; browserHandle = null;
    throw e;
  }
}

// Fallback when no Chrome/Edge executable can be found by path: Playwright's own channel lookup.
async function launchDriven(chromium) {
  const base = { headless: policy.headless, acceptDownloads: false, viewport: null, args: ['--no-first-run', '--no-default-browser-check', '--disable-blink-features=AutomationControlled'], ignoreDefaultArgs: ['--enable-automation'] };
  let lastErr;
  for (const extra of [{ channel: 'chrome' }, { channel: 'msedge' }]) {
    try { return await chromium.launchPersistentContext(profileDir, { ...base, ...extra }); } catch (e) { lastErr = e; }
  }
  throw new Error(`No Chrome or Edge could be started (${String(lastErr?.message || lastErr).split('\n')[0]}). Install Google Chrome or Microsoft Edge.`);
}

/** Close the browser the polite way (so cookies and the login are written to disk), then make sure it is gone. */
async function closeBrowser() {
  if (detached && browserProc) { try { await reattach(); } catch (_) {} }
  const proc = browserProc;
  const handle = browserHandle;
  const ctx = context;
  context = null; activePage = null; browserHandle = null; browserProc = null; detached = false;
  if (handle) {
    try { await (await handle.newBrowserCDPSession()).send('Browser.close'); } catch (_) {}
    if (proc) {
      await new Promise((resolve) => { const t = setTimeout(resolve, 5000); proc.once('exit', () => { clearTimeout(t); resolve(); }); if (proc.exitCode !== null) resolve(); });
      try { if (proc.exitCode === null) proc.kill(); } catch (_) {}
    }
  } else if (ctx) {
    await ctx.close().catch(() => {});
  }
}

// Navigation guard + page tracking for a browser context. Run again after re-attaching.
async function installContext(ctx) {
  context = ctx;
  // Every top-level navigation (typed, clicked, redirected) is checked, not just browser_navigate.
  // Redirects are followed by hand so the next hop is checked BEFORE any request goes to it.
  // Sign-in pages of big identity providers go straight to the browser instead: re-fetching them from here would
  // change how the request looks, and those sites turn people away for it.
  await ctx.route('**/*', async (route) => {
    const req = route.request();
    if (!req.isNavigationRequest() || req.frame().parentFrame()) return route.continue();
    const verdict = checkUrl(req.url(), policy);
    if (!verdict.ok) { blockedNav = verdict.reason; return route.abort('blockedbyclient'); }
    if (isSignInHost(new URL(req.url()).hostname)) return route.continue();
    let response;
    try { response = await route.fetch({ maxRedirects: 0 }); } catch (_) { return route.continue(); }
    const location = response.headers()['location'];
    if (response.status() >= 300 && response.status() < 400 && location) {
      const next = checkUrl(new URL(location, req.url()).href, policy);
      if (!next.ok) { blockedNav = next.reason; return route.abort('blockedbyclient'); }
    }
    return route.fulfill({ response });
  });
  ctx.on('close', () => { if (context === ctx) { context = null; activePage = null; } });
  ctx.on('page', (p) => { activePage = p; });
}

async function ensureContext() {
  if (detached) await reattach();
  if (context) return context;
  const { chromium } = await import('playwright-core');
  fs.mkdirSync(profileDir, { recursive: true });
  const ctx = (await launchAttached(chromium)) || (await launchDriven(chromium));
  await installContext(ctx);
  return ctx;
}

// ---- handing the window to the person
// Sites such as Google turn people away when a sign-in happens in a window that automation is attached to (the
// attachment itself is detectable). So while the person has the browser, we let go of it, and open the page again
// in a fresh tab that nothing is attached to. Cookies live in the profile, so the login is there when we re-attach.

async function detachForUser() {
  if (policy.headless || !browserHandle || detached) return;
  const p = activePage && !activePage.isClosed() ? activePage : null;
  const here = p ? p.url() : '';
  if (p) {
    cache.url = here; cache.title = await p.title().catch(() => '');
    try { cache.shot = await p.screenshot({ type: 'jpeg', quality: 50, timeout: 4000 }); } catch (_) {}
    await p.goto('about:blank').catch(() => {});
  }
  const target = restartUrlFor(here, lastSiteUrl);
  const handle = browserHandle;
  browserHandle = null; context = null; activePage = null; detached = true;
  await handle.close().catch(() => {}); // only disconnects: the browser process keeps running
  const opener = spawn(browserExe, [`--user-data-dir=${profileDir}`, target], { stdio: 'ignore', detached: true });
  opener.unref();
}

function reattach() {
  if (!detached) return Promise.resolve();
  if (reattaching) return reattaching;
  reattaching = (async () => {
    try {
      const { chromium } = await import('playwright-core');
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${browserPort}`);
      browserHandle = browser;
      browser.on('disconnected', () => { if (browserHandle === browser) { browserHandle = null; context = null; activePage = null; } });
      const ctx = browser.contexts()[0] || await browser.newContext();
      detached = false;
      await installContext(ctx);
      const pages = ctx.pages().filter((x) => !x.isClosed());
      activePage = [...pages].reverse().find((x) => x.url() && x.url() !== 'about:blank') || pages[pages.length - 1] || await ctx.newPage();
    } catch (e) {
      detached = false; browserHandle = null; context = null; activePage = null;
      throw new Error('The browser window was closed while you had it. Start the step again.');
    } finally { reattaching = null; }
  })();
  return reattaching;
}

async function page() {
  const ctx = await ensureContext();
  if (activePage && !activePage.isClosed()) return activePage;
  const open = ctx.pages().filter((p) => !p.isClosed());
  activePage = open[open.length - 1] || await ctx.newPage();
  return activePage;
}

// ---------------------------------------------------------------- snapshot

// Runs in the page. Marks interactive elements with data-ruxt-ref and returns plain text lines.
const SNAPSHOT_FN = () => {
  document.querySelectorAll('[data-ruxt-ref]').forEach((e) => e.removeAttribute('data-ruxt-ref'));
  const lines = [];
  const meta = {};
  let n = 0;
  const MAX_LINES = 400;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.opacity !== '0';
  };
  const clip = (s, k = 120) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > k ? `${s.slice(0, k)}...` : s; };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria) return clip(aria);
    if (el.labels && el.labels[0]) return clip(el.labels[0].innerText);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) { const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' '); if (t.trim()) return clip(t); }
    if (el.tagName === 'IMG') return clip(el.alt);
    return clip(el.innerText || el.value || el.placeholder || el.title || el.getAttribute('name') || '');
  };
  const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=switch],[role=combobox],[role=option],[contenteditable=""],[contenteditable=true],[onclick]';
  const TEXTY = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'LI', 'TD', 'TH', 'LABEL', 'FIGCAPTION', 'BLOCKQUOTE', 'DT', 'DD', 'SPAN', 'DIV']);
  const walk = (node) => {
    if (lines.length >= MAX_LINES) return;
    if (node.nodeType !== 1) return;
    const el = node;
    if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'TEMPLATE', 'IFRAME'].includes(el.tagName.toUpperCase())) {
      if (el.tagName === 'IFRAME') lines.push('(an embedded frame is here; its content is not shown)');
      return;
    }
    if (!visible(el)) return;
    if (el.matches(INTERACTIVE)) {
      const ref = `e${++n}`;
      el.setAttribute('data-ruxt-ref', ref);
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const editable = !!el.isContentEditable && tag !== 'input' && tag !== 'textarea';
      const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? (type || 'text') : editable ? 'textbox' : tag);
      const name = labelOf(el);
      meta[ref] = {
        role, name, editable, type: tag === 'button' ? (type || 'submit') : type, tag,
        autocomplete: el.getAttribute('autocomplete') || '', label: el.labels && el.labels[0] ? clip(el.labels[0].innerText) : '',
        id: el.id || '', href: tag === 'a' ? el.getAttribute('href') || '' : '', inForm: !!el.closest('form')
      };
      let extra = '';
      if (tag === 'input' || tag === 'textarea') extra = type === 'password' ? ' value=(hidden)' : (el.value ? ` value="${clip(el.value, 60)}"` : '');
      if (tag === 'select') extra = ` options=[${[...el.options].slice(0, 15).map((o) => clip(o.text, 30)).join(' | ')}]`;
      if (el.checked) extra += ' checked';
      if (el.disabled) extra += ' disabled';
      lines.push(`[${ref}] ${role} "${name}"${extra}`);
      return; // children are part of this control
    }
    const kids = [...el.childNodes];
    const hasBlockKid = kids.some((k) => k.nodeType === 1 && !['SPAN', 'B', 'I', 'EM', 'STRONG', 'A', 'CODE', 'SMALL'].includes(k.tagName));
    if (TEXTY.has(el.tagName) && !hasBlockKid) {
      const t = clip(el.innerText, 300);
      if (t) lines.push(/^H[1-6]$/.test(el.tagName) ? `# ${t}` : t);
      return;
    }
    kids.forEach(walk);
  };
  walk(document.body);
  const captcha = !!document.querySelector('iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="challenges.cloudflare"],.g-recaptcha,.h-captcha,#cf-challenge-running');
  return { lines, meta, title: document.title, url: location.href, total: n, captcha };
};

let refMeta = {};

async function takeSnapshot() {
  const p = await page();
  let snap;
  for (let attempt = 0; ; attempt++) {
    try { snap = await p.evaluate(SNAPSHOT_FN); break; } catch (e) {
      // the page navigated while we were reading it: wait for it to settle and read again
      if (attempt >= 3 || !/context was destroyed|navigation|Target closed/i.test(String(e.message))) throw e;
      await settle(p);
    }
  }
  refMeta = snap.meta;
  try { const h = new URL(snap.url); if (/^https?:$/.test(h.protocol) && !isSignInHost(h.hostname)) lastSiteUrl = snap.url; } catch (_) {}
  const header = `Page: ${snap.title || '(no title)'}\nURL: ${snap.url}\nInteractive elements: ${snap.total} (use the [eN] ref in click/type/select)\n`;
  const needsUser = [];
  if (Object.values(snap.meta).some((m) => m.type === 'password')) needsUser.push('a login form (password field)');
  if (snap.captcha) needsUser.push('a CAPTCHA / bot check');
  const note = needsUser.length
    ? `\n\nRuXt note: this page has ${needsUser.join(' and ')}. Do not try to fill or solve it. Call browser_wait_for_user to let the user do it, then carry on with the task.`
    : '';
  return wrapUntrusted(`${header}\n${snap.lines.join('\n')}`, snap.url) + note;
}

function refSelector(ref) {
  if (!/^e\d+$/.test(String(ref))) throw new Error('ref must look like e12; take a browser_snapshot first');
  if (!refMeta[ref]) throw new Error(`ref ${ref} is not on the last snapshot; call browser_snapshot again`);
  return `[data-ruxt-ref="${ref}"]`;
}

// ---------------------------------------------------------------- user control (used by the app's live panel, never by the agent)

const control = { mode: 'agent', stopped: false, actions: [], seq: 0, waiting: null }; // mode: agent | paused | user; waiting = { message, since, done, deadline }
const WAIT_SLICE_MS = Number(process.env.RUXT_BROWSER_WAIT_SLICE_MS) || 45_000; // each call stays short: AI hosts drop long tool calls
const WAIT_FOR_RESUME_MS = 5 * 60_000;

function summarize(name, args) {
  const a = args || {};
  const el = a.ref ? refMeta[a.ref] : null;
  const what = el ? `${el.role} "${String(el.name).slice(0, 50)}"` : '';
  switch (name) {
    case 'browser_navigate': return `Open ${String(a.url).slice(0, 120)}`;
    case 'browser_click': case 'browser_click_sensitive': return `Click ${what || a.ref}${a.reason ? ` (${String(a.reason).slice(0, 80)})` : ''}`;
    case 'browser_type': return el && isSecretField(el) ? 'Type into a secret field (refused)' : `Type "${String(a.text).slice(0, 40)}" into ${what || a.ref}`;
    case 'browser_select': return `Select "${String(a.option).slice(0, 40)}" in ${what || a.ref}`;
    case 'browser_press_key': return `Press ${a.key}`;
    case 'browser_scroll': return `Scroll ${a.direction}`;
    case 'browser_wait_for_user': return `Waiting for you: ${String(a.message).slice(0, 100)}`;
    default: return name.replace(/^browser_/, '').replace(/_/g, ' ');
  }
}

// When an AI host launched this server, RuXt's approval prompt is not in the call path, so ask RuXt here.
// No answer (server down, token wrong, timeout) means no.
async function hostAuthorize(tool, args) {
  const url = process.env.RUXT_APPROVAL_URL;
  if (!url) return true;
  try {
    const res = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: process.env.RUXT_HOST_TOKEN, agentSlug: process.env.RUXT_AGENT_SLUG, tool, args }),
      signal: AbortSignal.timeout(150_000)
    });
    return res.ok && (await res.json()).approved === true;
  } catch (_) { return false; }
}

async function gate() {
  const until = Date.now() + WAIT_FOR_RESUME_MS;
  while (control.mode !== 'agent' && !control.stopped && Date.now() < until) await new Promise((r) => setTimeout(r, 400));
  if (control.stopped) { control.stopped = false; return fail('The user pressed Stop. End this task now; do not retry or continue. Tell the user you stopped.'); }
  if (control.mode !== 'agent') return fail('The user still has control of the browser. Stop and ask them to hand it back.');
  return null;
}

const CONTROL = {
  async ruxt_ctl_status() {
    let url = '', title = '';
    if (detached) { url = cache.url; title = cache.title; }
    else if (context && activePage && !activePage.isClosed()) { url = activePage.url(); title = await activePage.title().catch(() => ''); }
    return text(JSON.stringify({ open: !!context || detached, url, title, mode: control.mode, waiting: control.waiting ? { message: control.waiting.message, since: control.waiting.since } : null, actions: control.actions.slice(-40) }));
  },
  async ruxt_ctl_screenshot() {
    if (detached && cache.shot) return { content: [{ type: 'image', data: cache.shot.toString('base64'), mimeType: 'image/jpeg' }] };
    if (!context || !activePage || activePage.isClosed()) return fail('no page');
    const buf = await activePage.screenshot({ type: 'jpeg', quality: 50, timeout: 4000 });
    return { content: [{ type: 'image', data: buf.toString('base64'), mimeType: 'image/jpeg' }] };
  },
  async ruxt_ctl_mode({ mode }) {
    if (!['agent', 'paused', 'user'].includes(mode)) return fail('mode must be agent, paused or user');
    control.mode = mode;
    if (mode === 'agent' && control.waiting) control.waiting.done = true; // "I'm done, continue"
    if (mode === 'user') { if (activePage && !activePage.isClosed()) await activePage.bringToFront().catch(() => {}); await detachForUser(); }
    else await reattach();
    return text(`mode ${mode}`);
  },
  async ruxt_ctl_stop() {
    control.stopped = true; control.mode = 'agent'; control.waiting = null;
    await closeBrowser();
    return text('stopped');
  }
};

const CONTROL_TOOLS = [
  { name: 'ruxt_ctl_status', description: 'internal', inputSchema: { type: 'object', properties: {} } },
  { name: 'ruxt_ctl_screenshot', description: 'internal', inputSchema: { type: 'object', properties: {} } },
  { name: 'ruxt_ctl_mode', description: 'internal', inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'] } },
  { name: 'ruxt_ctl_stop', description: 'internal', inputSchema: { type: 'object', properties: {} } }
];

// ---------------------------------------------------------------- tools

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (t) => ({ isError: true, content: [{ type: 'text', text: t }] });
const REF = { type: 'string', description: 'Element ref such as e12 from the latest browser_snapshot' };

const TOOLS = [
  { name: 'browser_navigate', description: 'Open a web page in the visible browser. Only the sites in this agent\'s allowed list can be opened.', inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'browser_snapshot', description: 'Read the current page as text: headings, text, and every clickable or fillable element with a [eN] ref. Call this after each navigation or click, before acting.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_click', description: 'Click an element by ref. Refuses buttons that buy, send, delete, submit or sign in; use browser_click_sensitive for those (the user is asked first).', inputSchema: { type: 'object', properties: { ref: REF }, required: ['ref'] } },
  { name: 'browser_click_sensitive', description: 'Click a button or link that has real-world effect (buy, send, delete, submit, sign in). The user must approve each use, so say what it does in "reason".', inputSchema: { type: 'object', properties: { ref: REF, reason: { type: 'string', description: 'What this click will do, in plain words' } }, required: ['ref', 'reason'] } },
  { name: 'browser_type', description: 'Type text into a field by ref. Never works on password, card or code fields; ask the user to do those with browser_wait_for_user.', inputSchema: { type: 'object', properties: { ref: REF, text: { type: 'string' }, submit: { type: 'boolean', description: 'Press Enter afterwards (treated as a sensitive action in forms)' } }, required: ['ref', 'text'] } },
  { name: 'browser_select', description: 'Choose an option of a <select> by its visible text.', inputSchema: { type: 'object', properties: { ref: REF, option: { type: 'string' } }, required: ['ref', 'option'] } },
  { name: 'browser_press_key', description: 'Press a key such as Escape, Tab, ArrowDown, PageDown.', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } },
  { name: 'browser_scroll', description: 'Scroll the page.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down'] }, pages: { type: 'number', description: 'Screens to scroll, default 1' } }, required: ['direction'] } },
  { name: 'browser_wait_for', description: 'Wait until some text appears on the page, or for a number of seconds (max 20).', inputSchema: { type: 'object', properties: { text: { type: 'string' }, seconds: { type: 'number' } } } },
  { name: 'browser_back', description: 'Go back one page.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_tabs', description: 'List, switch to, or close tabs.', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'switch', 'close'] }, index: { type: 'number' } }, required: ['action'] } },
  { name: 'browser_get_text', description: 'Return all readable text of the page (long articles). Use browser_snapshot to act, this to read.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_screenshot', description: 'Take a screenshot of the visible page, for charts, images and layouts the text snapshot cannot show.', inputSchema: { type: 'object', properties: {} } },
  { name: 'browser_wait_for_user', description: 'Hand the browser to the user and wait for them to finish: logging in, CAPTCHA, payment, 2-step codes, or any step you should not do yourself. If a site needs an account, call this right away: do NOT click its Sign in / Log in button yourself (the person starts the sign-in in a clean window, which big sites require). The window comes to the front and the app shows an "I\'m done, continue" button. If the result says STILL WAITING, call this tool again with the same message; do nothing else meanwhile. When it says the user is done, read the page and continue the task. Never ask for their password in chat.', inputSchema: { type: 'object', properties: { message: { type: 'string', description: 'What the user should do, in plain words' }, minutes: { type: 'number', description: 'Give up after this long, default 15, max 60' } }, required: ['message'] } },
  { name: 'browser_close', description: 'Close the browser. The login session is kept for next time.', inputSchema: { type: 'object', properties: {} } }
];

async function navigationVerdict(url) {
  const v = checkUrl(url, policy);
  return v.ok ? null : v.reason;
}

async function settle(p) {
  await p.waitForLoadState('domcontentloaded', { timeout: ACTION_TIMEOUT }).catch(() => {});
  await p.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {});
}

const HANDLERS = {
  async browser_navigate({ url }) {
    const why = await navigationVerdict(url);
    if (why) return fail(`Blocked: ${why}`);
    const p = await page();
    blockedNav = null;
    try { await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 }); } catch (e) {
      if (blockedNav) return fail(`Blocked: ${blockedNav}`);
      return fail(`Could not open ${url}: ${String(e.message).split('\n')[0]}`);
    }
    await settle(p);
    if (blockedNav) return fail(`Blocked: a redirect led to a site that is not allowed (${blockedNav})`);
    try { const h = new URL(url); if (!isSignInHost(h.hostname)) lastSiteUrl = url; } catch (_) {}
    return text(await takeSnapshot());
  },

  async browser_snapshot() { return text(await takeSnapshot()); },

  async browser_click({ ref }) {
    const sel = refSelector(ref);
    const el = refMeta[ref];
    if (isSensitiveClick(el) && !policy.canSubmitForms) {
      return fail(`"${el.name || el.role}" looks like it has a real-world effect (buy, send, delete, submit or sign in). Use browser_click_sensitive with a reason, so the user can approve it.`);
    }
    return doClick(sel);
  },

  async browser_click_sensitive({ ref, reason }) {
    const sel = refSelector(ref);
    if (!String(reason || '').trim()) return fail('reason is required');
    return doClick(sel);
  },

  async browser_type({ ref, text: value, submit }) {
    const sel = refSelector(ref);
    const el = refMeta[ref];
    if (isSecretField(el)) {
      return fail('This is a password, card or verification-code field. I never type those. Use browser_wait_for_user so the user can enter it themselves.');
    }
    if (!['input', 'textarea'].includes(el.tag) && !el.editable && !['combobox', 'textbox'].includes(el.role)) return fail(`${el.role} "${el.name}" is not a text field`);
    const p = await page();
    try {
      await p.locator(sel).fill(String(value), { timeout: 5000 });
    } catch (_) {
      // Rich editors (Gemini, ChatGPT, Notion, Slack...) are not plain inputs, so fill() refuses them.
      // Focus the field and type like a person: select what is there, then insert the text.
      try {
        await p.locator(sel).click({ timeout: 5000 });
        await p.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await p.keyboard.insertText(String(value));
      } catch (e) {
        return fail(`Could not type into [${ref}] "${el.name}": ${String(e.message).split(String.fromCharCode(10))[0]}. Try browser_screenshot to see what is covering it, or scroll it into view.`);
      }
    }
    if (submit) {
      if (el.inForm && !policy.canSubmitForms) return fail('Typed the text, but pressing Enter submits a form. Click the form\'s button with browser_click_sensitive instead.');
      await p.keyboard.press('Enter');
      await settle(p);
      if (blockedNav) return fail(`Blocked: ${blockedNav}`);
    }
    return text(`Typed into [${ref}] "${el.name}".`);
  },

  async browser_select({ ref, option }) {
    const sel = refSelector(ref);
    const p = await page();
    await p.locator(sel).selectOption({ label: String(option) }, { timeout: ACTION_TIMEOUT });
    return text(`Selected "${option}" in [${ref}].`);
  },

  async browser_press_key({ key }) {
    const p = await page();
    if (/^(enter|return)$/i.test(key) && !policy.canSubmitForms) return fail('Enter can submit a form. Use browser_click_sensitive on the button, or browser_type with submit for a search box.');
    await p.keyboard.press(String(key));
    await settle(p);
    return text(`Pressed ${key}.`);
  },

  async browser_scroll({ direction, pages = 1 }) {
    const p = await page();
    const n = Math.max(1, Math.min(10, Number(pages) || 1));
    await p.evaluate(([dir, k]) => window.scrollBy(0, (dir === 'up' ? -1 : 1) * window.innerHeight * 0.9 * k), [direction, n]);
    return text(await takeSnapshot());
  },

  async browser_wait_for({ text: needle, seconds }) {
    const p = await page();
    if (needle) {
      try { await p.getByText(String(needle)).first().waitFor({ timeout: Math.min(20, Number(seconds) || 15) * 1000 }); } catch (_) { return fail(`"${needle}" did not appear in time.`); }
    } else {
      await p.waitForTimeout(Math.min(20, Math.max(0, Number(seconds) || 2)) * 1000);
    }
    return text(await takeSnapshot());
  },

  async browser_back() {
    const p = await page();
    await p.goBack({ timeout: ACTION_TIMEOUT }).catch(() => {});
    await settle(p);
    return text(await takeSnapshot());
  },

  async browser_tabs({ action, index }) {
    const ctx = await ensureContext();
    const pages = ctx.pages().filter((p) => !p.isClosed());
    if (action === 'list') return text(pages.map((p, i) => `${i}${p === activePage ? ' *' : ''} ${p.url()}`).join('\n') || 'No tabs open.');
    const target = pages[Number(index)];
    if (!target) return fail(`No tab ${index}.`);
    if (action === 'switch') { activePage = target; await target.bringToFront(); return text(await takeSnapshot()); }
    if (action === 'close') { await target.close(); activePage = null; return text(`Closed tab ${index}.`); }
    return fail('action must be list, switch or close');
  },

  async browser_get_text() {
    const p = await page();
    const body = await p.evaluate(() => document.body.innerText);
    return text(wrapUntrusted(body, p.url()));
  },

  async browser_screenshot() {
    const p = await page();
    const buf = await p.screenshot({ type: 'jpeg', quality: 70 });
    return { content: [{ type: 'image', data: buf.toString('base64'), mimeType: 'image/jpeg' }, { type: 'text', text: `Screenshot of ${p.url()}` }] };
  },

  async browser_wait_for_user({ message, minutes }) {
    if (!control.waiting) await detachForUser(); // first call only: the person gets a window nothing is attached to
    if (!detached) { const p = await page(); await p.bringToFront().catch(() => {}); }
    if (!control.waiting) {
      const mins = Math.min(60, Math.max(1, Number(minutes) || 15));
      control.waiting = { message: String(message).slice(0, 300), since: Date.now(), done: false, deadline: Date.now() + mins * 60_000 };
    }
    control.mode = 'user';
    const w = control.waiting;
    const sliceEnd = Date.now() + WAIT_SLICE_MS;
    while (Date.now() < sliceEnd && !w.done && !control.stopped && Date.now() < w.deadline) await new Promise((r) => setTimeout(r, 400));
    if (control.stopped) { control.stopped = false; control.waiting = null; control.mode = 'agent'; await reattach().catch(() => {}); return fail('The user pressed Stop. End this task now; do not retry or continue. Tell the user you stopped.'); }
    if (w.done) {
      control.waiting = null; control.mode = 'agent';
      await reattach();
      return text(`The user says they are done. Read the page and continue the task.\n\n${await takeSnapshot()}`);
    }
    if (Date.now() >= w.deadline) {
      control.waiting = null; control.mode = 'agent';
      await reattach().catch(() => {});
      return fail('The user did not finish in time. Stop here, tell the user what is waiting for them, and that they can ask you to continue.');
    }
    return text('STILL WAITING for the user. Call browser_wait_for_user again with the same message to keep waiting. Do not use other browser tools meanwhile.');
  },

  async browser_close() {
    await closeBrowser();
    return text('Browser closed.');
  }
};

async function doClick(sel) {
  const p = await page();
  blockedNav = null;
  await p.locator(sel).click({ timeout: ACTION_TIMEOUT });
  await settle(p);
  if (blockedNav) return fail(`Blocked: the click led to a site that is not allowed (${blockedNav})`);
  return text(await takeSnapshot());
}

// ---------------------------------------------------------------- JSON-RPC over stdio

function send(msg) { process.stdout.write(`${JSON.stringify(msg)}\n`); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ruxt-browser', version: '1.0.0' } } });
    }
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: [...TOOLS, ...CONTROL_TOOLS] } });
    if (method === 'tools/call') {
      const ctl = CONTROL[params?.name];
      if (ctl) {
        let result;
        try { result = await ctl(params.arguments || {}); } catch (e) { result = fail(String(e.message).split('\n')[0]); }
        return send({ jsonrpc: '2.0', id, result });
      }
      const fn = HANDLERS[params?.name];
      if (!fn) return send({ jsonrpc: '2.0', id, result: fail(`Unknown tool ${params?.name}`) });
      if (!(await hostAuthorize(params.name, params.arguments || {}))) {
        return send({ jsonrpc: '2.0', id, result: fail(`The user did not approve ${params.name}. Do not retry it; tell the user it was not run and ask how to proceed.`) });
      }
      const blocked = params.name === 'browser_wait_for_user' ? null : await gate();
      if (blocked) return send({ jsonrpc: '2.0', id, result: blocked });
      const summary = summarize(params.name, params.arguments);
      const lastEntry = control.actions[control.actions.length - 1];
      // repeated waits for the same thing are one line, not one per poll
      const entry = params.name === 'browser_wait_for_user' && lastEntry && lastEntry.tool === params.name && lastEntry.summary === summary
        ? Object.assign(lastEntry, { status: 'running', at: Date.now() })
        : { n: ++control.seq, tool: params.name, summary, status: 'running', at: Date.now() };
      if (entry !== lastEntry) { control.actions.push(entry); if (control.actions.length > 100) control.actions.shift(); }
      let result;
      try { result = await fn(params.arguments || {}); } catch (e) { result = fail(`${params.name} failed: ${String(e.message).split('\n')[0]}`); }
      entry.status = result?.isError ? 'error' : 'ok';
      entry.ms = Date.now() - entry.at;
      if (result?.isError) entry.error = String(result.content?.[0]?.text || '').slice(0, 160);
      return send({ jsonrpc: '2.0', id, result });
    }
    return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message) } });
  }
}

// When an AI host launched this server, RuXt cannot reach it through its own MCP client. So the server opens a
// loopback control port (token-protected) and registers it with RuXt, which lets the app's live panel
// show it and pause / take over / stop it.
function startControlChannel() {
  const registerUrl = process.env.RUXT_REGISTER_URL;
  if (!registerUrl) return;
  const controlToken = randomBytes(16).toString('hex');
  const srv = http.createServer((req, res) => {
    const deny = (code) => { res.statusCode = code; res.end(); };
    if (req.method !== 'POST' || req.headers['x-ruxt-control'] !== controlToken) return deny(403);
    const handler = CONTROL[req.url.slice(1)];
    if (!handler) return deny(404);
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 10_000) req.destroy(); });
    req.on('end', async () => {
      let result;
      try { result = await handler(safeJson(body)); } catch (e) { result = fail(String(e.message).split('\n')[0]); }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(result));
    });
  });
  srv.listen(0, '127.0.0.1', () => {
    const { port } = srv.address();
    const register = () => fetch(registerUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: process.env.RUXT_HOST_TOKEN, agentSlug: process.env.RUXT_AGENT_SLUG, port, controlToken }),
      signal: AbortSignal.timeout(4000)
    }).catch(() => {});
    register();
    setInterval(register, 5000).unref();
  });
  srv.unref();
}
startControlChannel();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => { try { handle(JSON.parse(line)); } catch (_) { /* ignore junk */ } });
const bye = async () => { try { await closeBrowser(); } catch (_) {} process.exit(0); };
process.on('SIGTERM', bye);
rl.on('close', bye);
