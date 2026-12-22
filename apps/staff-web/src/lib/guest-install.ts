/**
 * Guest pages are on the staff app's own site: #/b/… is a booking, #/my/… is "all your stays" for one business. By default, "Install
 * app" in Chrome or "Add to Home Screen" on an iPhone would use the staff app's manifest, and the icon would open the staff sign-in.
 * On a guest page the page names its own manifest (served by the API), so the icon opens that page, and the home-screen name is the
 * hotel's.
 */

/** The booking a guest page shows, from its address. */
export const guestToken = (hash: string) => /^#\/b\/([0-9a-f]{32}-[0-9a-f]{32})$/.exec(hash)?.[1] ?? null;
/** The business whose "all your stays" page this is, by its company code. */
export const guestAppCode = (hash: string) => /^#\/my\/([a-z0-9][a-z0-9-]{1,62})\/?$/i.exec(hash)?.[1] ?? null;

const STAFF_MANIFEST = '/manifest.webmanifest';
const STAFF_NAME = 'Stay360';

/** The manifest a page at this address offers for installing. */
export function manifestFor(hash: string): string {
  const token = guestToken(hash);
  if (token) return `/v1/guest/booking/${token}/manifest.webmanifest`;
  const code = guestAppCode(hash);
  if (code) return `/v1/guest-app/b/${code}/manifest.webmanifest`;
  return STAFF_MANIFEST;
}

/** Name the right manifest for the address. Call at start-up, before the app draws, and whenever the address changes. */
export function syncInstallTarget(): void {
  const href = manifestFor(window.location.hash);
  const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (link && link.getAttribute('href') !== href) link.setAttribute('href', href);
  if (href === STAFF_MANIFEST) setHomeScreenName(null);
}

/** The name an iPhone suggests for the home-screen icon, also the tab's title: the hotel's on guest pages, Stay360 elsewhere. */
export function setHomeScreenName(name: string | null): void {
  const n = name?.trim() || STAFF_NAME;
  document.querySelector('meta[name="apple-mobile-web-app-title"]')?.setAttribute('content', n);
  if (document.title !== n) document.title = n;
}
