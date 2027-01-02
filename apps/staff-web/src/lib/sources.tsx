import { useEffect } from 'react';
import { useT } from '../i18n/index.js';
import { useAuth, useLive } from '../state.js';

/**
 * Where bookings come from (Phase 1, B1): the built-in sources and the ones the business added, from one list. The shell loads it once; every screen takes the
 * names from `t('src.<CODE>')` and what may be picked from `useSourceCodes`.
 */
export interface BookingSource { code: string; name: string; nameUr: string | null; builtIn: boolean; ota: boolean; reportsAs: string; active: boolean; canSwitchOff: boolean }

/** Loads the list for the whole app. Without it (no signal on a first visit) the built-in sources are still there. */
export function SourcesLoader() {
  const { setSources } = useT(); const { me } = useAuth();
  const list = useLive<{ items: BookingSource[] }>(me?.grants.some((g) => g.permission === 'property.view') ? '/v1/booking-sources' : null, 600_000, 'booking-sources');
  useEffect(() => { if (list.data) setSources(list.data.items); }, [list.data, setSources]);
  return null;
}

const DIRECT = ['PHONE', 'WHATSAPP', 'WEBSITE'], OTA = ['OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA'], REST = ['WALK_IN', 'CRS', 'OTHER'];
/** The codes in the order the desk meets them: direct, companies and agents, booking sites, the rest. */
export function orderSources(items: BookingSource[]): string[] {
  const own = (ota: boolean) => items.filter((s) => !s.builtIn && s.ota === ota).map((s) => s.code);
  return [...DIRECT, ...own(false), 'CORPORATE', 'TRAVEL_AGENT', ...OTA, ...own(true), 'OTA_OTHER', ...REST];
}
/** The sources to offer: switched-on ones; `all` for looking back at old bookings; `keep` is the one already chosen, which stays on the list whatever became of it. */
export function useSourceCodes(o: { drop?: readonly string[]; keep?: string | null; all?: boolean; ota?: boolean } = {}): string[] {
  const { sources } = useT(); const off = new Set(o.all ? [] : sources.filter((s) => !s.active).map((s) => s.code));
  return orderSources(sources).filter((c) => c === o.keep || (!off.has(c) && !o.drop?.includes(c) && (o.ota === undefined || c.startsWith('OTA_') === o.ota))).concat(o.keep && !orderSources(sources).includes(o.keep) ? [o.keep] : []);
}
/** The sales channel a source is priced for. */
export const channelOf = (source: string): string => (source.startsWith('OTA_') ? 'OTA' : source === 'CORPORATE' ? 'CORPORATE' : source === 'TRAVEL_AGENT' ? 'AGENT' : source === 'PHONE' ? 'PHONE' : 'DIRECT');
