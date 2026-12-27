/** How a branch's booking page is doing, as GET /booking-page/days answers (apps/api/src/booking-page/booking-page.service.ts, `days`). */
export interface PilotDay {
  day: string; searches: number; soldOut: number; visitors: number;
  holds: number; booked: number; ranOut: number; wentBack: number; callBacks: number; open: number;
  transfers: { made: number; paid: number; lapsed: number; waiting: number; cancelled: number };
}
export interface Figures {
  from: string; to: string; items: PilotDay[];
  /** `confirmed`: booked, less bank transfers that lapsed or still wait. `conversionPct`: confirmed of every 100 visitors who searched (I §I.7). */
  totals: Omit<PilotDay, 'day'> & { confirmed: number; callBacksWaiting: number; conversionPct: number | null; bookedPerSearchPct: number | null; ranOutPct: number | null; lapsedPct: number | null };
}

/** The hotel's date now, in its own time zone: the days are counted by it. */
export function hotelToday(timeZone: string, now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const v = (k: string) => parts.find((x) => x.type === k)?.value ?? '';
  return `${v('year')}-${v('month')}-${v('day')}`;
}
/** The last `days` days, today included. */
export function lastDays(days: number, timeZone: string, now = new Date()): { from: string; to: string } {
  const to = hotelToday(timeZone, now);
  const d = new Date(`${to}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - (days - 1));
  return { from: d.toISOString().slice(0, 10), to };
}
/** A share of 100 as the screen shows it, or a dash when there was nothing to divide by. */
export const share = (p: number | null): string => (p === null ? '—' : `${p}%`);
