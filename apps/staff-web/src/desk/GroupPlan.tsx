import { useState } from 'react';
import { ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { dayRange, nightsBetween, shortDate, weekday } from '../lib/format.js';
import { useLive } from '../state.js';

/** The most nights one block can cover (the server's limit). */
export const MAX_PLAN_NIGHTS = 120;

/** Rooms still on sale each night, by room type, for the nights from `from` up to (not including) `to`. */
export function useFree(base: string, from: string, to: string) {
  const ok = !!from && !!to && to > from && nightsBetween(from, to) <= MAX_PLAN_NIGHTS;
  const a = useLive<{ roomTypes: Array<{ roomTypeId: string; nights: Array<{ date: string; available: number }> }> }>(ok ? `${base}/availability?from=${from}&to=${to}` : null, 60_000);
  return (roomTypeId: string): Record<string, number> => Object.fromEntries((a.data?.roomTypes.find((x) => x.roomTypeId === roomTypeId)?.nights ?? []).map((n) => [n.date, Math.max(0, n.available)]));
}

/** The nights from the first night up to (not including) the departure. */
export const planDates = (from: string, to: string): string[] => (from && to && to > from ? dayRange(from, Math.min(nightsBetween(from, to), MAX_PLAN_NIGHTS)) : []);

/** The first night and the departure of a block: a guest who arrives on the first night and leaves on the departure stays every night of it. */
export function PlanRange({ from, to, min, onChange }: { from: string; to: string; min: string; onChange: (from: string, to: string) => void }) {
  const { t } = useT();
  const long = !!from && !!to && to > from && nightsBetween(from, to) > MAX_PLAN_NIGHTS;
  return (<>
    <div className="grid2">
      <label>{t('gpl.from')}<input type="date" min={min} value={from} onChange={(e) => onChange(e.target.value, to && to <= e.target.value ? '' : to)} dir="ltr" /></label>
      <label>{t('gpl.to')}<input type="date" min={from || min} value={to} onChange={(e) => onChange(from, e.target.value)} dir="ltr" /></label>
    </div>
    {long && <p className="error" role="alert">{t('gpl.tooLong', { n: MAX_PLAN_NIGHTS })}</p>}
  </>);
}

/**
 * One room type's rooms, night by night: guests of one group arrive and leave on different days, so each night holds its own number of rooms.
 * `free` is what is still on sale each night; `held` what this block already holds (when changing it), so a night can go up to free + held;
 * `booked` what guests already took, the least a night can go down to. Nights before `firstOpen` are past and cannot change.
 */
export function RoomPlan({ label, dates, value, onChange, free, held, booked, firstOpen, onRemove }: {
  label: string; dates: string[]; value: Record<string, string>; onChange: (v: Record<string, string>) => void;
  free?: Record<string, number>; held?: Record<string, number>; booked?: Record<string, number>; firstOpen: string; onRemove?: () => void;
}) {
  const { t, locale } = useT(); const [same, setSame] = useState('');
  const open = dates.filter((d) => d >= firstOpen);
  const most = (d: string): number | null => (free && free[d] !== undefined ? free[d]! + (held?.[d] ?? 0) : null);
  const least = (d: string) => booked?.[d] ?? 0;
  const fill = (f: (d: string) => number) => onChange({ ...value, ...Object.fromEntries(open.map((d) => [d, String(Math.max(least(d), f(d)))])) });
  const total = dates.reduce((a, d) => a + (Number(value[d]) || 0), 0);
  const peak = dates.reduce((a, d) => Math.max(a, Number(value[d]) || 0), 0);
  return (
    <fieldset className="stack plan">
      <legend>{label}</legend>
      <div className="row wrap">
        <label className="inline">{t('gpl.same')} <input className="plan-num" value={same} onChange={(e) => setSame(e.target.value.replace(/\D/g, '').slice(0, 3))} inputMode="numeric" dir="ltr" /></label>
        <button type="button" disabled={!same || open.length === 0} onClick={() => fill(() => Math.min(100, Number(same)))}>{t('gpl.fill')}</button>
        {free && <button type="button" disabled={open.length === 0} onClick={() => fill((d) => Math.min(100, most(d) ?? 0))}>{t('gpl.wholeHouse')}</button>}
        <button type="button" disabled={open.length === 0} onClick={() => fill(() => 0)}>{t('gpl.clear')}</button>
        {onRemove && <button type="button" className="link" onClick={onRemove}>{t('gpl.remove')}</button>}
      </div>
      {dates.length > 0 && <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('gpl.night')}</th>{free && <th scope="col">{t('gpl.free')}</th>}{booked && <th scope="col">{t('gpl.booked')}</th>}<th scope="col">{t('grp.rooms')}</th></tr></thead>
        <tbody>{dates.map((d) => {
          const past = d < firstOpen; const n = Number(value[d]) || 0; const top = most(d);
          const bad = (top !== null && n > top && n > (held?.[d] ?? 0)) || n < least(d);
          return <tr key={d} className={past ? 'muted' : undefined}><th scope="row">{weekday(d, locale)} {shortDate(d, locale)}</th>{free && <td dir="ltr">{free[d] ?? '—'}</td>}{booked && <td dir="ltr">{booked[d] ?? 0}</td>}
            <td><input aria-label={`${label} · ${shortDate(d, locale)}`} inputMode="numeric" dir="ltr" disabled={past} value={value[d] ?? ''} placeholder="0" aria-invalid={bad || undefined} className={bad ? 'plan-num invalid' : 'plan-num'}
              onChange={(e) => onChange({ ...value, [d]: e.target.value.replace(/\D/g, '').slice(0, 3) })} />
              {bad && <span className="error small"> {n < least(d) ? t('gpl.belowBooked', { n: least(d) }) : t('gpl.overFree', { n: top ?? 0 })}</span>}</td></tr>;
        })}</tbody></table></div>}
      <p className="muted small">{t('gpl.total', { n: total, peak })}</p>
    </fieldset>
  );
}

/** True when every night is within what is free and not below what is booked. */
export function planOk(dates: string[], value: Record<string, string>, free?: Record<string, number>, held?: Record<string, number>, booked?: Record<string, number>): boolean {
  return dates.every((d) => { const n = Number(value[d]) || 0; const top = free && free[d] !== undefined ? free[d]! + (held?.[d] ?? 0) : null; return n <= 100 && n >= (booked?.[d] ?? 0) && (top === null || n <= Math.max(top, held?.[d] ?? 0)); });
}

/** A night the server named when it refused: not enough free rooms, already booked, or nothing left in the group's block. */
export type NightIssue = string | { date: string; asked?: number; free?: number; booked?: number };

/** useAction, keeping the nights the server named in a refusal so they can be listed. */
export function useNightsAction() {
  const a = useAction(); const [nights, setNights] = useState<NightIssue[] | null>(null);
  const run = <T,>(fn: () => Promise<T>) => { setNights(null); return a.run(async () => { try { return await fn(); } catch (e) { if (e instanceof ApiError && Array.isArray(e.body.nights)) setNights(e.body.nights as NightIssue[]); throw e; } }); };
  return { ...a, run, nights };
}

/** The nights behind a refusal, one per line. */
export function NightsProblem({ nights }: { nights: NightIssue[] | null }) {
  const { t, locale } = useT();
  if (!nights?.length) return null;
  return <ul className="error small">{nights.slice(0, 31).map((n) => typeof n === 'string'
    ? <li key={n}>{shortDate(n, locale)}</li>
    : <li key={n.date}>{shortDate(n.date, locale)}: {n.booked !== undefined ? t('gpl.nBooked', { n: n.booked }) : t('gpl.nFree', { free: n.free ?? 0, asked: n.asked ?? 0 })}</li>)}</ul>;
}
