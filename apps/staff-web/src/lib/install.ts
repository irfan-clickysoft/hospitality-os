/**
 * Installing Stay360 as an app ("Add to Home Screen"). Chrome and Edge offer the install once, often before the page has drawn, so
 * the offer is caught as soon as the app loads and kept until someone presses "Install the app" in their profile menu. Chrome's own
 * pop-up is held back, so it never comes up unasked, on guest pages either (they are on this same site and install the guest's own
 * page: guest-install.ts). iPhones never make an offer; for them the menu shows the steps (Share → Add to Home Screen).
 */
import { useSyncExternalStore } from 'react';

type InstallOffer = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };
export type Platform = 'ios' | 'android' | 'computer';

let offer: InstallOffer | null = null;
let installedHere = false;
let version = 0;
const subs = new Set<() => void>();
const emit = () => { version += 1; subs.forEach((f) => f()); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** iPads say "Macintosh" but have a touch screen; every browser on an iPhone is Safari underneath. */
export function platformOf(userAgent: string, maxTouchPoints: number): Platform {
  if (/iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(userAgent)) return 'android';
  return 'computer';
}

/** Opened from the home-screen icon (its own full-screen window), not in a browser tab. */
export function isStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const m = (q: string) => !!window.matchMedia?.(q).matches;
  return m('(display-mode: standalone)') || m('(display-mode: fullscreen)') || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** Call once at start-up, before the app draws. */
export function watchInstall(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); offer = e as InstallOffer; emit(); });
  window.addEventListener('appinstalled', () => { offer = null; installedHere = true; emit(); });
  window.matchMedia?.('(display-mode: standalone)').addEventListener?.('change', emit);
}

/** Show the browser's own install question. 'unavailable' when the browser has made no offer (show the steps instead). */
export async function promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const o = offer;
  if (!o) return 'unavailable';
  offer = null; emit(); // an offer can be used once; the browser makes a new one if it is turned down
  try { await o.prompt(); return (await o.userChoice).outcome; } catch { return 'unavailable'; }
}

export function useInstall(): { standalone: boolean; installedHere: boolean; canPrompt: boolean; platform: Platform } {
  useSyncExternalStore(subscribe, () => version, () => version);
  return {
    standalone: isStandalone(), installedHere, canPrompt: offer !== null,
    platform: typeof navigator === 'undefined' ? 'computer' : platformOf(navigator.userAgent, navigator.maxTouchPoints ?? 0),
  };
}
