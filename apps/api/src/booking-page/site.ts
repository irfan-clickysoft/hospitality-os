/** A business in these states has no booking page: its addresses answer as if they never existed. */
export const CLOSED_BUSINESS = ['CANCELLED', 'ARCHIVED', 'SUSPENDED'];

/**
 * The booking page's own address (the owner's decision of 28 December 2026; docs/booking-page.md, "The page's own address"): the guests' page
 * is served from a name of its own, such as https://book.sunsetbb.com, apart from the staff app and its sign-ins.
 *
 * BOOK_BASE_URL names it in full (a developer's machine: http://127.0.0.1:3001); otherwise BOOK_ADDRESS, the name the web server serves it on,
 * means https://BOOK_ADDRESS. With neither, the page stays at the system's own address, as before: null here.
 */
export function bookSite(): string | null {
  const full = (process.env.BOOK_BASE_URL ?? '').trim();
  const name = (process.env.BOOK_ADDRESS ?? '').trim();
  return (full || (name ? `https://${name}` : '')).replace(/\/+$/, '') || null;
}

/**
 * The guest's own booking page (#/b/<token>) is part of the staff app, at the system's own address (PUBLIC_BASE_URL). Shown on the booking
 * page, the link is relative while both share an address, and given in full once the booking page has its own.
 */
export function guestPageLink(token: string): string {
  const own = (process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
  return bookSite() && own ? `${own}/#/b/${token}` : `#/b/${token}`;
}

/** Where links to the page lead: its own address, or the system's own (PUBLIC_BASE_URL). null: no link can be written. */
export function pageSite(): string | null {
  return bookSite() ?? ((process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '') || null);
}

const parts = () => { const s = bookSite(); try { return s ? new URL(s) : null; } catch { return null; } };   // a name that is no address: as if unset

/** The origin a browser on the page's own address sends, to let its bookings through (authz/permission.guard.ts); null with no own address. */
export function bookOrigin(): string | null { return parts()?.origin ?? null; }

/** The name, with its port if it has one, that a request for the page on its own address carries in its Host header; null with no own address. */
export function bookHost(): string | null { return parts()?.host ?? null; }

/**
 * The business whose page the page's own address opens at / (BOOK_HOME, its address name, such as sunset): https://book.sunsetbb.com then
 * goes to https://book.sunsetbb.com/book/sunset. Unset, or not an address name, / there is not found, as before. The system's other names are
 * not changed: / is the staff app there.
 */
export function bookHome(): string | null {
  const b = (process.env.BOOK_HOME ?? '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(b) && b !== 'stop-offers' ? b : null;
}
