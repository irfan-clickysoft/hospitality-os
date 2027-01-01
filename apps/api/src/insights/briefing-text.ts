/**
 * The sentences of the morning account (Phase 3 G6, 31.25), in English, as the owners' email writes them. The staff app has the same texts as `bi.<code>`, with their Urdu
 * (apps/staff-web/src/i18n/g6.ts); test/what-changed.test.ts keeps the two the same.
 * What a placeholder holds goes by its name: {a} and {b} are money, {p} and {q} a percentage, {w} a weekday, {d} a day, {m} a month; anything else is written as it is.
 */
export const BRIEF = {
  OPEN: 'The night is not closed yet, so these figures can still change.',
  BEHIND: 'This day has no figures yet: the night of {d} has not been closed.',
  NONE_SOLD: 'No room was sold.',
  OCC: '{n} of {of} rooms were sold: {p} occupancy.',
  OCC_LW: 'On the same day last week occupancy was {p}.',
  RATE: 'The average rate was {a}.',
  RATE_UP: 'That is {b} more than on the same day last week.',
  RATE_DOWN: 'That is {b} less than on the same day last week.',
  RATE_SAME: 'That is the same as on the same day last week.',
  REV: 'Room revenue was {a}.',
  REV_UP: 'That is {p} more than on the same day last week ({b}).',
  REV_DOWN: 'That is {p} less than on the same day last week ({b}).',
  REV_SAME: 'It was about the same on the same day last week ({b}).',
  REV_LW0: 'On the same day last week there was none.',
  ALL: 'All branches together sold {n} of {of} rooms and made {a} in room revenue.',
  BUD_OVER: 'Room revenue for {m} so far is {a}: {p} above the budget to date ({b}).',
  BUD_UNDER: 'Room revenue for {m} so far is {a}: {p} below the budget to date ({b}).',
  BUD_ON: 'Room revenue for {m} so far is {a}, in line with the budget to date ({b}).',
  BUD_OCC: 'Occupancy for the month so far is {p}; the budget has {q}.',
  NO_BUDGET: 'No budget is set for {m}, so there is nothing to compare the month with.',
  CASH_0: 'No money was collected.',
  CASH: '{a} was collected after refunds; cash payments came to {b}.',
  CASH_LW: 'On the same day last week {a} was collected.',
  COMP_0: 'No guest complaint was reported.',
  COMP_1: 'One guest complaint was reported.',
  COMP_N: '{n} guest complaints were reported.',
  COMP_LW: 'On the same day last week: {n}.',
  REV_LOW: 'Room revenue was {p} below what this branch usually makes on a {w}: {a}, where {b} is usual.',
  REV_HIGH: 'Room revenue was {p} above what this branch usually makes on a {w}: {a}, where {b} is usual.',
  CANCEL: '{n} rooms were cancelled in the last 7 days; a usual week has {u}.',
  COMPLAINTS: '{n} guest complaints were reported in the last 7 days; a usual week has {u}.',
  DRAWER_SHORT: 'The front desk cash was counted {a} short.',
  DRAWER_OVER: 'The front desk cash was counted {a} over.',
  FIN_SHORT: 'In Finance, {x} was counted {a} short.',
  FIN_OVER: 'In Finance, {x} was counted {a} over.',
  METER: 'The meter {x} used {p} more a day than usual.',
} as const;
export type BriefCode = keyof typeof BRIEF;
export interface Part { code: BriefCode; v: Record<string, string | number> }

const date = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { ...o, timeZone: 'UTC' });
/** Money is written without its decimals, as in the rest of the email. */
const whole = (v: string, cur: string) => `${v.startsWith('-') ? '-' : ''}${cur} ${v.replace(/^-/, '').split('.')[0]!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
/** A sentence, or several, in plain English. */
export const sayBrief = (parts: Part[], currency: string): string => parts.map((p) => BRIEF[p.code].replace(/\{(\w+)\}/g, (_, k: string) => {
  const v = String(p.v[k] ?? '');
  return k === 'a' || k === 'b' ? whole(v, currency) : k === 'p' || k === 'q' ? `${v}%` : k === 'w' ? date(v, { weekday: 'long' }) : k === 'd' ? date(v, { weekday: 'long', day: 'numeric', month: 'long' }) : k === 'm' ? date(`${v}-01`, { month: 'long' }) : v;
})).join(' ');
