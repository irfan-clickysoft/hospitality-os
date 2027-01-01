import { sql } from 'kysely';
import type { Ctx, Def, Row } from './types.js';
import { addDays, dec, pctOf } from './util.js';

const monday = (d: string) => { const t = new Date(`${d}T00:00:00Z`); const w = (t.getUTCDay() + 6) % 7; t.setUTCDate(t.getUTCDate() - w); return t.toISOString().slice(0, 10); };
const keyOf = (d: string, unit: string) => (unit === 'month' ? `${d.slice(0, 8)}01` : unit === 'week' ? monday(d) : d);
const dayList = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };

/** The branch and stay dates a figure is asked for. */
export type Span = Pick<Ctx, 'trx' | 'tenantId' | 'propertyId' | 'from' | 'to'>;

/** Room nights and revenue on the books right now for a range of stay dates (confirmed and in-house; tentative holds are not counted). */
export async function booksNow(c: Span) {
  const r = await sql<{ d: string; n: number; rev: string }>`SELECT n.business_date::text AS d, count(*)::int AS n, coalesce(sum(n.total_minor), 0)::text AS rev FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id
    WHERE n.tenant_id = ${c.tenantId} AND n.property_id = ${c.propertyId} AND n.business_date BETWEEN ${c.from}::date AND ${c.to}::date AND l.status IN ('CONFIRMED','CHECKED_IN') GROUP BY n.business_date`.execute(c.trx);
  return new Map(r.rows.map((x) => [x.d, { n: x.n, rev: BigInt(x.rev) }]));
}
/** Rooms that could be sold on each date: active rooms less those blocked that night. */
export async function sellable(c: Span) {
  const r = await sql<{ d: string; s: number }>`WITH d AS (SELECT generate_series(${c.from}::date, ${c.to}::date, '1 day')::date AS day)
    SELECT d.day::text AS d, ((SELECT count(*) FROM room WHERE tenant_id = ${c.tenantId} AND property_id = ${c.propertyId} AND status = 'ACTIVE') - (SELECT count(DISTINCT b.room_id) FROM room_block b WHERE b.tenant_id = ${c.tenantId} AND b.property_id = ${c.propertyId} AND b.cancelled_at IS NULL AND b.start_date <= d.day AND b.end_date > d.day))::int AS s FROM d`.execute(c.trx);
  return new Map(r.rows.map((x) => [x.d, x.s]));
}

export const bookingPace: Def = {
  id: 'booking-pace', name: 'Booking pace and pickup', category: 'sales', kind: 'analytical', permissions: ['management.view', 'report.view'], roles: ['manager', 'accounts'],
  purpose: 'How the books for coming dates have moved since an earlier day: nights gained or lost, split into new bookings, cancellations and changes.',
  basis: [{ id: 'stay', label: 'Stay date' }], range: 'next30',
  params: [{ key: 'compare', label: 'Compare with the books', default: '7', options: [{ value: '1', label: '1 day ago' }, { value: '7', label: '7 days ago' }, { value: '14', label: '14 days ago' }, { value: '30', label: '30 days ago' }] },
    { key: 'group', label: 'Group by', default: 'day', options: [{ value: 'day', label: 'Day' }, { value: 'week', label: 'Week' }, { value: 'month', label: 'Month' }] }],
  definitions: [{ term: 'On the books', text: 'Confirmed and in-house room nights for a stay date at booked prices, excluding tax. Tentative holds are left out.' }, { term: 'Earlier books', text: 'The saved snapshot from the business day that closed on or before the comparison day. Its date is shown.' },
    { term: 'Net pickup', text: 'On the books now − on the books then, for the same stay dates.' }, { term: 'New bookings', text: 'Nights of bookings made after the snapshot and still active.' }, { term: 'Cancellations', text: 'Nights of bookings that existed at the snapshot and were since cancelled or no-showed.' },
    { term: 'Changes and other', text: 'What is left: date or room changes, extensions, early departures, check-in changes. = net pickup − new bookings + cancellations.' }],
  async run(c) {
    const days = Number(c.params.compare) || 7; const unit = c.params.group ?? 'day'; const target = addDays(c.prop.businessDate, -days);
    const snap = await sql<{ d: string; taken: string }>`SELECT snapshot_date::text AS d, taken_at::text AS taken FROM booking_snapshot_run WHERE tenant_id = ${c.tenantId} AND property_id = ${c.propertyId} AND snapshot_date <= ${target}::date ORDER BY snapshot_date DESC LIMIT 1`.execute(c.trx);
    const s = snap.rows[0]; const now = await booksNow(c);
    const then = new Map<string, { n: number; rev: bigint }>(); const add = new Map<string, number>(); const canc = new Map<string, number>();
    if (s) {
      const t = await sql<{ d: string; n: number; rev: string }>`SELECT stay_date::text AS d, sum(rooms)::int AS n, sum(revenue_minor)::text AS rev FROM booking_snapshot WHERE tenant_id = ${c.tenantId} AND property_id = ${c.propertyId} AND snapshot_date = ${s.d}::date AND stay_date BETWEEN ${c.from}::date AND ${c.to}::date GROUP BY stay_date`.execute(c.trx);
      for (const x of t.rows) then.set(x.d, { n: x.n, rev: BigInt(x.rev) });
      const a = await sql<{ d: string; n: number }>`SELECT n.business_date::text AS d, count(*)::int AS n FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        WHERE n.tenant_id = ${c.tenantId} AND n.property_id = ${c.propertyId} AND n.business_date BETWEEN ${c.from}::date AND ${c.to}::date AND l.status IN ('CONFIRMED','CHECKED_IN') AND r.created_at > ${s.taken}::timestamptz GROUP BY n.business_date`.execute(c.trx);
      for (const x of a.rows) add.set(x.d, x.n);
      const k = await sql<{ d: string; n: number }>`SELECT n.business_date::text AS d, count(*)::int AS n FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        WHERE n.tenant_id = ${c.tenantId} AND n.property_id = ${c.propertyId} AND n.business_date BETWEEN ${c.from}::date AND ${c.to}::date AND l.status IN ('CANCELLED','NO_SHOW') AND r.created_at <= ${s.taken}::timestamptz
          AND EXISTS (SELECT 1 FROM reservation_history h WHERE h.reservation_room_id = l.id AND h.to_status IN ('CANCELLED','NO_SHOW') AND h.occurred_at > ${s.taken}::timestamptz) GROUP BY n.business_date`.execute(c.trx);
      for (const x of k.rows) canc.set(x.d, x.n);
    }
    const groups = new Map<string, Row>();
    for (const d of dayList(c.from, c.to)) {
      const key = keyOf(d, unit); const g = groups.get(key) ?? { period: unit === 'day' ? key : `${key}${unit === 'month' ? ' (month)' : ' (week)'}`, nowN: 0, thenN: s ? 0 : null, pickup: s ? 0 : null, nowRev: '0', thenRev: s ? '0' : null, pickupRev: s ? '0' : null, added: s ? 0 : null, cancelled: s ? 0 : null, changed: s ? 0 : null };
      const n = now.get(d) ?? { n: 0, rev: 0n }; const th = then.get(d) ?? { n: 0, rev: 0n };
      g.nowN = (g.nowN as number) + n.n; g.nowRev = (BigInt(g.nowRev as string) + n.rev).toString();
      if (s) { g.thenN = (g.thenN as number) + th.n; g.thenRev = (BigInt(g.thenRev as string) + th.rev).toString(); g.pickup = (g.pickup as number) + n.n - th.n; g.pickupRev = (BigInt(g.pickupRev as string) + n.rev - th.rev).toString(); g.added = (g.added as number) + (add.get(d) ?? 0); g.cancelled = (g.cancelled as number) + (canc.get(d) ?? 0); g.changed = (g.pickup as number) - (g.added as number) + (g.cancelled as number); }
      groups.set(key, g);
    }
    const rows = [...groups.values()];
    const sum = (k: string) => rows.reduce((t, r) => t + Number(r[k] ?? 0), 0);
    const warnings = s ? [] : [`No saved snapshot from ${days} day(s) ago or earlier yet. Snapshots are saved each time a business day is closed; pickup appears once there is one.`];
    return { kpis: [{ key: 'now', label: 'Nights on the books now', value: sum('nowN'), type: 'int', definition: 'Confirmed and in-house room nights in the period.' }, { key: 'then', label: s ? `Nights on ${s.d}` : 'Nights then', value: s ? sum('thenN') : '—', type: s ? 'int' : 'text', definition: 'The same stay dates in the snapshot used.' },
        { key: 'net', label: 'Net pickup', value: s ? sum('pickup') : '—', type: s ? 'int' : 'text', definition: 'Now minus then.' }, { key: 'add', label: 'New bookings', value: s ? sum('added') : '—', type: s ? 'int' : 'text', definition: 'Nights of bookings made since the snapshot.' },
        { key: 'can', label: 'Cancellations', value: s ? sum('cancelled') : '—', type: s ? 'int' : 'text', definition: 'Nights lost to cancellations and no-shows since the snapshot.' }, { key: 'rev', label: 'Revenue pickup', value: s ? dec(rows.reduce((t, r) => t + BigInt(r.pickupRev as string), 0n)) : '—', type: s ? 'money' : 'text', definition: 'Room revenue on the books now minus then, excluding tax.' }],
      columns: [{ key: 'period', label: unit === 'day' ? 'Stay date' : 'Period', type: unit === 'day' ? 'date' : 'text' }, { key: 'nowN', label: 'Nights now', type: 'int', total: true }, { key: 'thenN', label: 'Nights then', type: 'int', total: true }, { key: 'pickup', label: 'Net pickup', type: 'int', total: true }, { key: 'added', label: 'New bookings', type: 'int', total: true }, { key: 'cancelled', label: 'Cancellations', type: 'int', total: true }, { key: 'changed', label: 'Changes and other', type: 'int', total: true },
        { key: 'nowRev', label: 'Revenue now', type: 'money', total: true }, { key: 'thenRev', label: 'Revenue then', type: 'money', total: true, hidden: true }, { key: 'pickupRev', label: 'Revenue pickup', type: 'money', total: true }],
      chart: { kind: 'bar', x: 'period', series: [{ key: 'pickup', label: 'Net pickup (nights)' }] }, rows, warnings,
      notes: [s ? `Compared with the books as saved when ${s.d} closed.` : 'Comparison needs a saved snapshot.', 'Cancelled revenue is not split out; the revenue columns show the net movement.'] };
  },
};

/** Groups (D10 slice 2, register 19.17), for each stay date: nights of group bookings on the books, and rooms still held in open blocks and not yet taken, with the
 *  group's agreed rate (rooms whose block has no agreed rate are counted apart and valued at the date's ADR). */
async function groupNights(c: Ctx) {
  const otb = await sql<{ d: string; n: number; rev: string }>`SELECT n.business_date::text AS d, count(*)::int AS n, coalesce(sum(n.total_minor), 0)::text AS rev FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id
    JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
    WHERE n.tenant_id = ${c.tenantId} AND n.property_id = ${c.propertyId} AND n.business_date BETWEEN ${c.from}::date AND ${c.to}::date AND l.status IN ('CONFIRMED','CHECKED_IN') AND r.group_id IS NOT NULL GROUP BY n.business_date`.execute(c.trx);
  const held = await sql<{ d: string; rated: number; rev: string; unrated: number }>`SELECT n.business_date::text AS d,
      coalesce(sum(n.rooms - n.picked) FILTER (WHERE b.rate_minor IS NOT NULL), 0)::int AS rated, coalesce(sum((n.rooms - n.picked)::bigint * b.rate_minor) FILTER (WHERE b.rate_minor IS NOT NULL), 0)::text AS rev,
      coalesce(sum(n.rooms - n.picked) FILTER (WHERE b.rate_minor IS NULL), 0)::int AS unrated
    FROM group_block_night n JOIN group_block b ON b.tenant_id = n.tenant_id AND b.id = n.block_id JOIN reservation_group g ON g.tenant_id = b.tenant_id AND g.id = b.group_id
    WHERE n.tenant_id = ${c.tenantId} AND b.property_id = ${c.propertyId} AND n.business_date BETWEEN ${c.from}::date AND ${c.to}::date AND b.released_at IS NULL AND g.status = 'OPEN' AND g.holds_rooms AND n.rooms > n.picked
    GROUP BY n.business_date`.execute(c.trx);
  return { otb: new Map(otb.rows.map((x) => [x.d, { n: x.n, rev: BigInt(x.rev) }])), held: new Map(held.rows.map((x) => [x.d, { rated: x.rated, rev: BigInt(x.rev), unrated: x.unrated }])) };
}

export const BUCKETS: Array<[number, number]> = [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, 6], [7, 7], [8, 14], [15, 21], [22, 30], [31, 60], [61, 90], [91, 180], [181, 365]];
export const bucketOf = (lead: number) => BUCKETS.findIndex(([a, b]) => lead >= a && lead <= b);
export const MIN_SAMPLES = 8;

/** What bookings usually still add at each distance from a stay date, from the last 90 dates (the forecast and the price suggestions rest on it). `hist`: how many past pairs there are. */
export async function typicalPickup(trx: Ctx['trx'], t: string, propertyId: string, bd: string) {
  const hist = await sql<{ lead: number; pickup: number }>`WITH h AS (SELECT snapshot_date AS sd, stay_date AS d, sum(rooms)::int AS otb FROM booking_snapshot WHERE tenant_id = ${t} AND property_id = ${propertyId} AND stay_date BETWEEN ${addDays(bd, -90)}::date AND ${addDays(bd, -1)}::date AND snapshot_date <= stay_date GROUP BY 1, 2)
      SELECT (h.d - h.sd)::int AS lead, (s.rooms_sold - h.otb)::int AS pickup FROM h JOIN daily_property_stats s ON s.tenant_id = ${t} AND s.property_id = ${propertyId} AND s.business_date = h.d`.execute(trx);
  const stats = BUCKETS.map(() => ({ n: 0, sum: 0 })); for (const x of hist.rows) { const b = bucketOf(x.lead); if (b >= 0) { stats[b]!.n++; stats[b]!.sum += x.pickup; } }
  return { hist: hist.rows.length, stats };
}

export const forecast: Def = {
  id: 'forecast', name: 'Occupancy and revenue forecast', category: 'sales', kind: 'analytical', permissions: ['management.view', 'report.view'], roles: ['manager', 'accounts'],
  purpose: 'Expected room nights, occupancy and room revenue for coming dates: what is on the books plus the pickup that usually follows at that distance from the date, with the evidence shown, and the group business on the books and still held.',
  basis: [{ id: 'stay', label: 'Stay date' }], range: 'next30',
  params: [{ key: 'view', label: 'Rooms held for groups', default: 'BESIDE', options: [{ value: 'BESIDE', label: 'Shown beside the forecast' }, { value: 'ADD', label: 'Added to the forecast' }] }],
  definitions: [{ term: 'Group nights and revenue on the books', text: 'Confirmed and in-house nights of bookings made for a group, at booked prices before tax. They are already part of “On the books”.' },
    { term: 'Group rooms still held', text: 'Rooms held in open group blocks for the date and not yet taken by a booking. They go back on sale at the group’s cutoff.' },
    { term: 'Group revenue still held', text: 'Rooms still held × the group’s agreed rate; where a block has no agreed rate, the ADR used for the date.' },
    { term: 'Added to the forecast', text: 'When chosen, the rooms still held are added to the forecast nights (never above the sellable rooms) and their revenue to the forecast revenue. Shown beside it, the forecast is the statistical one alone.' },
    { term: 'Method', text: 'Forecast nights = nights on the books now + typical pickup, capped at sellable rooms. Typical pickup for a distance (lead) of L days is the average, over the last 90 stay dates, of (rooms finally sold − nights that were on the books L days before). Leads are grouped (0,1,2…7, 8–14, 15–21, 22–30, 31–60, 61–90, 91–180, 181–365).' },
    { term: 'Samples', text: 'How many past (date, lead) pairs the typical pickup is based on. Fewer than 8: no forecast is shown for that date. Fewer than 30: low confidence.' }, { term: 'Forecast revenue', text: 'Forecast nights × room ADR. ADR is the average price of the nights on the books for that date; if none, the property’s ADR over the last 30 closed days.' },
    { term: 'Not the same as', text: 'On the books (confirmed only), the sales pipeline (unconfirmed), recognized revenue (earned) or cash collected. A forecast is an estimate, never a promise.' }],
  async run(c) {
    const bd = c.prop.businessDate;
    const { hist, stats } = await typicalPickup(c.trx, c.tenantId, c.propertyId, bd);
    const now = await booksNow(c); const sell = await sellable(c); const grp = await groupNights(c); const addGroups = c.params.view === 'ADD';
    let unpriced = 0;
    const adrRow = await sql<{ rev: string; sold: string }>`SELECT coalesce(sum(room_revenue_minor), 0)::text AS rev, coalesce(sum(rooms_sold), 0)::text AS sold FROM daily_property_stats WHERE tenant_id = ${c.tenantId} AND property_id = ${c.propertyId} AND business_date BETWEEN ${addDays(bd, -30)}::date AND ${addDays(bd, -1)}::date`.execute(c.trx);
    const recentAdr = BigInt(adrRow.rows[0]!.sold) > 0n ? BigInt(adrRow.rows[0]!.rev) / BigInt(adrRow.rows[0]!.sold) : null;
    const rows: Row[] = []; let missing = 0;
    for (const d of dayList(c.from, c.to)) {
      if (d < bd) continue;
      const lead = Math.round((Date.parse(d) - Date.parse(bd)) / 86_400_000); const b = bucketOf(lead); const st = b >= 0 ? stats[b]! : { n: 0, sum: 0 };
      const o = now.get(d) ?? { n: 0, rev: 0n }; const cap = sell.get(d) ?? 0; const enough = st.n >= MIN_SAMPLES;
      const pickup = enough ? Math.round((st.sum / st.n) * 10) / 10 : null; const fn = enough ? Math.min(cap, Math.max(0, Math.round(o.n + (st.sum / st.n)))) : null;
      const adr = o.n > 0 ? o.rev / BigInt(o.n) : recentAdr; if (!enough) missing++;
      const go = grp.otb.get(d) ?? { n: 0, rev: 0n }; const gh = grp.held.get(d) ?? { rated: 0, rev: 0n, unrated: 0 };
      const held = gh.rated + gh.unrated; const heldRev = gh.rev + (adr ?? 0n) * BigInt(gh.unrated); if (adr === null) unpriced += gh.unrated;
      let nights = fn; let revenue = fn === null || adr === null ? null : adr * BigInt(fn);
      if (addGroups && nights !== null && held > 0) { const added = Math.min(cap, nights + held) - nights; nights += added; revenue = (revenue ?? 0n) + (heldRev * BigInt(added)) / BigInt(held); }
      rows.push({ date: d, lead, otb: o.n, pickup, samples: st.n, nights, occ: nights === null ? null : pctOf(nights, cap), adr: adr === null ? null : adr.toString(), revenue: revenue === null ? null : revenue.toString(),
        gOtb: go.n, gRev: go.rev.toString(), held, heldRev: heldRev.toString(), confidence: !enough ? 'Not enough history' : st.n >= 30 ? 'Good' : 'Low' });
    }
    const ok = rows.filter((r) => r.nights !== null); const tN = ok.reduce((t, r) => t + Number(r.nights), 0); const tO = ok.reduce((t, r) => t + Number(r.otb), 0); const tS = ok.reduce((t, r) => t + (sell.get(r.date as string) ?? 0), 0);
    const tRev = ok.reduce((t, r) => t + BigInt((r.revenue as string | null) ?? 0), 0n);
    const warnings: string[] = [];
    if (hist === 0) warnings.push('No snapshot history yet, so no forecast can be made. Snapshots are saved each time a business day closes; a forecast needs a few weeks of them.');
    else if (missing) warnings.push(`${missing} of ${rows.length} dates do not have enough history at their distance (fewer than ${MIN_SAMPLES} samples) and show no forecast.`);
    if (unpriced) warnings.push(`${unpriced} group room-night(s) still held have no agreed rate and no ADR to value them with, so they are counted at nothing.`);
    const gOn = rows.reduce((t, r) => t + BigInt(r.gRev as string), 0n); const gHeld = rows.reduce((t, r) => t + BigInt(r.heldRev as string), 0n); const hN = rows.reduce((t, r) => t + Number(r.held), 0);
    return { kpis: [{ key: 'grp', label: 'Group revenue on the books and held', value: dec(gOn + gHeld), type: 'money', definition: 'Revenue of group bookings on the books, plus the rooms still held for groups at their agreed rate, for the dates shown. Before tax.' },
      { key: 'held', label: 'Group rooms still held', value: hN, type: 'int', definition: 'Room-nights held in open group blocks and not yet taken.' }, { key: 'n', label: 'Forecast room nights', value: ok.length ? tN : '—', type: ok.length ? 'int' : 'text', definition: 'Sum of forecast nights for dates that have a forecast.' }, { key: 'otb', label: 'Of which on the books', value: ok.length ? tO : '—', type: ok.length ? 'int' : 'text', definition: 'Confirmed and in-house nights for the same dates.' },
        { key: 'occ', label: 'Forecast occupancy', value: ok.length ? pctOf(tN, tS) : '—', type: ok.length ? 'pct' : 'text', definition: 'Forecast nights ÷ sellable nights for those dates.' }, { key: 'rev', label: 'Forecast room revenue', value: ok.length ? dec(tRev) : '—', type: ok.length ? 'money' : 'text', definition: 'Forecast nights × ADR, excluding tax. An estimate.' }],
      columns: [{ key: 'date', label: 'Stay date', type: 'date' }, { key: 'lead', label: 'Days ahead', type: 'int' }, { key: 'otb', label: 'On the books', type: 'int', total: true }, { key: 'pickup', label: 'Typical pickup (nights)' }, { key: 'samples', label: 'Samples', type: 'int', hidden: false }, { key: 'nights', label: 'Forecast nights', type: 'int', total: true }, { key: 'occ', label: 'Forecast occupancy %', type: 'pct' },
        { key: 'adr', label: 'ADR used', type: 'money' }, { key: 'revenue', label: 'Forecast revenue', type: 'money', total: true },
        { key: 'gOtb', label: 'Group nights on the books', type: 'int', total: true }, { key: 'gRev', label: 'Group revenue on the books', type: 'money', total: true },
        { key: 'held', label: 'Group rooms still held', type: 'int', total: true }, { key: 'heldRev', label: 'Group revenue still held', type: 'money', total: true }, { key: 'confidence', label: 'Confidence', type: 'badge' }],
      chart: { kind: 'line', x: 'date', series: [{ key: 'occ', label: 'Forecast occupancy %' }] }, rows, warnings,
      notes: ['A statistical estimate from this property’s own history; it does not know about events, rate changes or groups not yet blocked. Each row shows what it was based on.',
        addGroups ? 'Rooms still held for groups are added to the forecast nights and revenue.' : 'Rooms still held for groups are shown beside the forecast, not in it: choose “Added to the forecast” to count them in.', 'How close past forecasts were is in the Forecast accuracy report.'] };
  },
};

/** How close the room-night forecast saved each night was to the nights really sold. */
export const forecastAccuracy: Def = {
  id: 'forecast-accuracy', name: 'Forecast accuracy', category: 'sales', kind: 'analytical', permissions: ['management.view', 'report.view'], roles: ['manager', 'accounts'],
  purpose: 'How close the forecast was to what was really sold, for stay dates that have passed, and whether it beats simply counting what was already on the books.',
  basis: [{ id: 'stay', label: 'Stay date' }], range: 'last30',
  params: [
    { key: 'lead', label: 'Forecast made', default: '7', options: [{ value: '1', label: '1 day before' }, { value: '3', label: '3 days before' }, { value: '7', label: '7 days before' }, { value: '14', label: '14 days before' }, { value: '30', label: '30 days before' }] },
    { key: 'group', label: 'Show', default: 'date', options: [{ value: 'date', label: 'Each stay date' }, { value: 'lead', label: 'By how far ahead' }] }],
  definitions: [
    { term: 'Forecast', text: 'The room-night forecast saved when the business day closed, the number of days before the stay date you choose. See the Occupancy and revenue forecast for the method.' },
    { term: 'Actual', text: 'Room nights sold for that stay date, from the night audit.' },
    { term: 'Error', text: 'Forecast − actual. Positive means the forecast was too high.' },
    { term: 'Accuracy', text: '100% − (sum of the errors, ignoring sign) ÷ actual nights. 100% is perfect.' },
    { term: 'Bias', text: 'Sum of the errors ÷ actual nights. Positive means the forecast runs high over time.' },
    { term: 'On-books error', text: 'The error if you had just used the nights already on the books and forecast no more pickup. The forecast is worth having when its error is smaller.' },
    { term: 'Recording starts', text: 'Forecasts are saved from the day this was introduced, only for dates with enough history, so earlier dates cannot be scored.' },
  ],
  async run(c) {
    const g = c.params.group ?? 'date'; const lead = Number(c.params.lead) || 7; const bd = c.prop.businessDate; const to = c.to < bd ? c.to : addDays(bd, -1);
    const r = await sql<Record<string, any>>`SELECT f.stay_date::text AS d, f.lead, f.on_books, f.forecast_nights AS fc, s.rooms_sold AS actual
      FROM forecast_saved f JOIN daily_property_stats s ON s.tenant_id = f.tenant_id AND s.property_id = f.property_id AND s.business_date = f.stay_date
      WHERE f.tenant_id = ${c.tenantId} AND f.property_id = ${c.propertyId} AND f.stay_date BETWEEN ${c.from}::date AND ${to}::date ${g === 'date' ? sql`AND f.lead = ${lead}` : sql``} ORDER BY f.stay_date, f.lead`.execute(c.trx);
    const rows = r.rows; const sum = (f: (x: Record<string, any>) => number) => rows.reduce((t, x) => t + f(x), 0);
    const act = sum((x) => x.actual); const abs = sum((x) => Math.abs(x.fc - x.actual)); const err = sum((x) => x.fc - x.actual); const ob = sum((x) => Math.abs(x.on_books - x.actual));
    const acc = (a: number, t: number) => (t > 0 ? Math.max(0, Math.round((1 - a / t) * 1000) / 10) : null); const bias = (e: number, t: number) => (t > 0 ? Math.round((e / t) * 1000) / 10 : null);
    const kp = [{ key: 'n', label: g === 'date' ? 'Dates scored' : 'Forecasts scored', value: rows.length, type: 'int' as const, definition: 'Stay dates in the period that have passed and have a saved forecast.' },
      { key: 'acc', label: 'Accuracy', value: rows.length ? acc(abs, act) ?? '—' : '—', type: rows.length && acc(abs, act) !== null ? 'pct' as const : 'text' as const, definition: '100% − absolute error ÷ actual nights.' },
      { key: 'bias', label: 'Bias', value: rows.length ? bias(err, act) ?? '—' : '—', type: rows.length && bias(err, act) !== null ? 'pct' as const : 'text' as const, definition: 'Net error ÷ actual nights. Positive: forecasts run high.' },
      { key: 'ob', label: 'Accuracy of on-books alone', value: rows.length ? acc(ob, act) ?? '—' : '—', type: rows.length && acc(ob, act) !== null ? 'pct' as const : 'text' as const, definition: 'The same score if no pickup had been added.' }];
    const warnings = rows.length ? [] : ['No forecasts to score yet. Forecasts are saved each time a business day closes, and a date can be scored once its stay date has passed.'];
    if (g === 'date') return { kpis: kp, warnings, columns: [{ key: 'd', label: 'Stay date', type: 'date' }, { key: 'ob', label: 'On the books then', type: 'int', total: true }, { key: 'fc', label: 'Forecast', type: 'int', total: true }, { key: 'actual', label: 'Actually sold', type: 'int', total: true }, { key: 'err', label: 'Error', type: 'int', total: true }, { key: 'obErr', label: 'On-books error', type: 'int', total: true, hidden: true }],
      rows: rows.map((x): Row => ({ d: x.d, ob: x.on_books, fc: x.fc, actual: x.actual, err: x.fc - x.actual, obErr: x.on_books - x.actual })), chart: { kind: 'line', x: 'd', series: [{ key: 'fc', label: 'Forecast' }, { key: 'actual', label: 'Actually sold' }] }, notes: [`Forecasts made ${lead} day(s) before the stay date.`] };
    const m = new Map<number, { n: number; act: number; abs: number; err: number; ob: number }>();
    for (const x of rows) { const b = bucketOf(x.lead); const e = m.get(b) ?? { n: 0, act: 0, abs: 0, err: 0, ob: 0 }; e.n++; e.act += x.actual; e.abs += Math.abs(x.fc - x.actual); e.err += x.fc - x.actual; e.ob += Math.abs(x.on_books - x.actual); m.set(b, e); }
    const label = (b: number) => { const [a, z] = BUCKETS[b]!; return a === z ? `${a} day${a === 1 ? '' : 's'} before` : `${a}–${z} days before`; };
    return { kpis: kp, warnings, columns: [{ key: 'what', label: 'Forecast made' }, { key: 'n', label: 'Forecasts', type: 'int', total: true }, { key: 'acc', label: 'Accuracy', type: 'pct' }, { key: 'bias', label: 'Bias', type: 'pct' }, { key: 'ob', label: 'On-books alone', type: 'pct' }],
      rows: [...m.entries()].sort((p, q) => p[0] - q[0]).map(([b, e]): Row => ({ what: label(b), n: e.n, acc: acc(e.abs, e.act), bias: bias(e.err, e.act), ob: acc(e.ob, e.act) })), chart: { kind: 'bar', x: 'what', series: [{ key: 'acc', label: 'Accuracy %' }] }, notes: ['Every forecast saved for the dates in the period, grouped by how many days before the stay date it was made.'] };
  },
};
