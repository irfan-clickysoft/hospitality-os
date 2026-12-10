import { addDays } from './format.js';

/** The period buttons on the owner's page. */
export type PeriodKey = 'today' | 'yesterday' | 'thisWeek' | 'lastWeek' | 'thisMonth' | 'lastMonth' | 'custom';
export const PERIODS: PeriodKey[] = ['today', 'yesterday', 'thisWeek', 'lastWeek', 'thisMonth', 'lastMonth', 'custom'];

/** Weeks start on Monday. Dates are YYYY-MM-DD, worked in UTC so a day never shifts. */
export const monday = (d: string) => addDays(d, -((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7));
export const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
const prevMonthStart = (d: string) => { const x = new Date(`${monthStart(d)}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() - 1); return x.toISOString().slice(0, 10); };

/** The dates a period button stands for, counted from the business date (both ends included). */
export function rangeFor(k: PeriodKey, bd: string, custom: { from: string; to: string } | null = null): { from: string; to: string } {
  switch (k) {
    case 'today': return { from: bd, to: bd };
    case 'yesterday': return { from: addDays(bd, -1), to: addDays(bd, -1) };
    case 'thisWeek': return { from: monday(bd), to: bd };
    case 'lastWeek': return { from: addDays(monday(bd), -7), to: addDays(monday(bd), -1) };
    case 'thisMonth': return { from: monthStart(bd), to: bd };
    case 'lastMonth': return { from: prevMonthStart(bd), to: addDays(monthStart(bd), -1) };
    default: return custom ?? { from: monthStart(bd), to: bd };
  }
}
