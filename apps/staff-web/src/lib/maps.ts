import { type Locale } from '../i18n/index.js';
/** Where a branch is on Google Maps, worked out from the link and address staff entered in the branch's settings. */

/** Coordinates written in a Google Maps link: a pin (`!3d…!4d…`), a search or place query (`?q=33.6,73.0`), or the view it was copied from (`@33.6,73.0,17z`). */
export function coordinates(link: string | null | undefined): { lat: number; lng: number } | null {
  if (!link) return null;
  let s = link; try { s = decodeURIComponent(link); } catch { /* a stray % in the link: read it as it is */ }
  const n = String.raw`(-?\d{1,3}(?:\.\d+)?)`;
  const m = s.match(new RegExp(`!3d${n}!4d${n}`)) ?? s.match(new RegExp(`[?&](?:q|query|ll|destination|center)=(?:loc:)?${n},\\s*${n}`)) ?? s.match(new RegExp(`@${n},${n}`));
  if (!m) return null;
  const lat = Number(m[1]), lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}
export interface Place { name: string; address?: string | null; city?: string | null; mapsUrl?: string | null }
/** What to search for when the link itself has no coordinates (the short `maps.app.goo.gl` links do not): the branch's name and its address. */
export function placeText(p: Place): string {
  const parts: string[] = [];
  for (const x of [p.name, p.address, p.city]) { const v = x?.replace(/\s+/g, ' ').trim(); if (v && !parts.some((y) => y.toLowerCase().includes(v.toLowerCase()))) parts.push(v); }
  return parts.join(', ');
}
/** Whether there is enough to show a map that points at the right place: coordinates, or a street address. */
export const canShowMap = (p: Place): boolean => !!coordinates(p.mapsUrl) || !!p.address?.trim();
/** The map to show on a page. It needs no key, and is told nothing about who is looking. */
export function mapEmbedUrl(p: Place, lang: Locale = 'en'): string {
  const c = coordinates(p.mapsUrl);
  return `https://www.google.com/maps?${new URLSearchParams({ q: c ? `${c.lat},${c.lng}` : placeText(p), z: '16', hl: lang, output: 'embed' }).toString()}`;
}
/** Where "Open in Google Maps" goes: the branch's own link, or a search for its address when it has none. */
export const mapLink = (p: Place): string | null => (p.mapsUrl?.trim() ? p.mapsUrl.trim() : p.address?.trim() ? `https://www.google.com/maps/search/?${new URLSearchParams({ api: '1', query: placeText(p) }).toString()}` : null);
