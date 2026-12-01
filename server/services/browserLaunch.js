import fs from 'fs';
import net from 'net';
import path from 'path';

// Helpers for starting the user's own Chrome / Edge as an ordinary browser process that RuXt then attaches to
// over the DevTools port. A browser started this way carries none of the automation flags a test-driver launch
// adds (--enable-automation, navigator.webdriver), so sites such as Google accept a person signing in to it.

/** Path of an installed Chrome or Edge, or null. RUXT_BROWSER_EXECUTABLE wins. */
export function findBrowserExecutable(env = process.env, platform = process.platform, exists = fs.existsSync) {
  if (env.RUXT_BROWSER_EXECUTABLE) return exists(env.RUXT_BROWSER_EXECUTABLE) ? env.RUXT_BROWSER_EXECUTABLE : null;
  const c = [];
  if (platform === 'win32') {
    const roots = [env['ProgramFiles'], env['ProgramFiles(x86)'], env['LOCALAPPDATA']].filter(Boolean);
    for (const r of roots) c.push(path.win32.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    for (const r of roots) c.push(path.win32.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else if (platform === 'darwin') {
    c.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
      for (const d of String(env.PATH || '').split(':').filter(Boolean)) c.push(path.posix.join(d, n));
    }
  }
  return c.find((f) => exists(f)) || null;
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

/** Resolves once the browser answers on its DevTools port, rejects after timeoutMs. */
export async function waitForDevTools(port, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch (_) { /* not up yet */ }
    if (Date.now() > end) throw new Error('the browser did not start in time');
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Identity providers whose sign-in must not be proxied through the automation layer. Their redirects only go to
 * the sites that asked for the sign-in, so they are passed straight to the browser instead of being re-fetched.
 */
const SIGN_IN_HOSTS = ['accounts.google.com', 'login.microsoftonline.com', 'login.live.com', 'appleid.apple.com', 'github.com', 'facebook.com', 'www.facebook.com'];
export function isSignInHost(host) {
  const h = String(host).toLowerCase();
  return SIGN_IN_HOSTS.some((d) => h === d || h.endsWith(`.${d}`));
}

/**
 * Where to reopen a page for the person, in a window nothing is attached to. A sign-in URL that already carries
 * state from an automated session (accounts.google.com/...) is not reused: go back to the site that asked for it.
 */
export function restartUrlFor(currentUrl, lastSiteUrl = '') {
  try {
    const u = new URL(currentUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      if (!isSignInHost(u.hostname)) return u.href;
      const back = u.searchParams.get('continue');
      if (back) {
        const b = new URL(back);
        if ((b.protocol === 'http:' || b.protocol === 'https:') && !isSignInHost(b.hostname)) return b.origin + '/';
      }
    }
  } catch (_) { /* fall through */ }
  return lastSiteUrl || 'about:blank';
}
