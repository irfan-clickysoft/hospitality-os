/**
 * A newer Stay360 on the server. The app opened from a home-screen icon has no reload button and can stay open for days, so when it
 * comes back to the front (and every half hour while it is in use) it compares the script it is running with the one the server now
 * sends. If they differ it offers a reload. Nothing reloads by itself, so a form being typed is never lost, and work waiting to be
 * sent is kept on the phone through a reload.
 */
import { useEffect, useState } from 'react';

/** The app's main script in a built index.html, e.g. /assets/index-3f9a1c.js. */
export function scriptOf(html: string): string | null {
  return html.match(/<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/)?.[1] ?? null;
}

export function useNewVersion(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!import.meta.env.PROD || ready) return;
    const mine = document.querySelector('script[type="module"][src]')?.getAttribute('src');
    if (!mine) return;
    let stop = false; let last = Date.now();
    const check = async () => {
      if (stop || document.visibilityState !== 'visible' || Date.now() - last < 60_000) return;
      last = Date.now();
      try {
        const r = await fetch('/', { cache: 'no-store', headers: { accept: 'text/html' } });
        const now = r.ok ? scriptOf(await r.text()) : null;
        if (!stop && now && now !== mine) setReady(true);
      } catch { /* no signal: try again next time */ }
    };
    const onShow = () => { void check(); };
    document.addEventListener('visibilitychange', onShow);
    window.addEventListener('focus', onShow);
    const timer = window.setInterval(onShow, 30 * 60_000);
    return () => { stop = true; document.removeEventListener('visibilitychange', onShow); window.removeEventListener('focus', onShow); window.clearInterval(timer); };
  }, [ready]);
  return ready;
}
