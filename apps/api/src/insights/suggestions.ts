import { sql } from 'kysely';
import type { Def, Row } from './types.js';
import { dec, pctOf } from './util.js';

const WHAT = { ACCEPTED: 'Accepted', CHANGED: 'Accepted at another price', TURNED_DOWN: 'Turned down' } as const;
/** How the price suggestions did (Phase 3 G7, register 31.06): what was decided for each night and what was then sold. */
export const suggestionResults: Def = {
  id: 'price-suggestions', name: 'Price suggestions: how they did', category: 'sales', kind: 'analytical', permissions: ['management.view', 'report.view'], roles: ['manager', 'accounts'],
  purpose: 'Each price suggestion a manager accepted, changed or turned down, and what was sold for that night afterwards, so the owner sees whether the suggestions are worth following.',
  basis: [{ id: 'stay', label: 'Stay date' }], range: 'last30',
  params: [{ key: 'view', label: 'Show', default: 'all', options: [{ value: 'all', label: 'Every decision' }, { value: 'set', label: 'Accepted only' }, { value: 'down', label: 'Turned down only' }] }],
  definitions: [{ term: 'Price before', text: 'The price of the rate for that room type and night when the suggestion was decided.' }, { term: 'Sold before and after', text: 'Rooms of that type sold for the night, on any rate, by whether the booking was made before the decision or after it. When a night was decided more than once, each decision is followed until the next one. Cancelled bookings and no-shows are left out.' },
    { term: 'Sold at the new price', text: 'Of the rooms sold after, those booked on the rate the suggestion was for. Rates that follow it moved too, but are not counted here.' },
    { term: 'Against the price before', text: 'Rooms sold at the new price × (the price set − the price before). It is above zero for a price that was raised and below zero for one that was lowered: a lower price pays only if it sold rooms that would have stayed empty, which no report can prove.' }],
  async run(c) {
    const r = (await sql<{ date: string; rtype: string; plan: string; decision: keyof typeof WHAT; before: string; suggested: string; final: string | null; who: string; rooms: number; prior: number; after: number; own: number }>`WITH d AS (
        SELECT x.*, lead(x.decided_at) OVER (PARTITION BY x.rate_plan_id, x.room_type_id, x.business_date ORDER BY x.decided_at) AS until FROM rate_suggestion_decision x WHERE x.tenant_id = ${c.tenantId} AND x.property_id = ${c.propertyId} AND x.business_date BETWEEN ${c.from}::date AND ${c.to}::date)
      SELECT d.business_date::text AS date, rt.name AS rtype, p.name AS plan, d.decision, d.before_minor::text AS before, d.suggested_minor::text AS suggested, d.final_minor::text AS final, u.full_name AS who, coalesce(i.physical - i.out_of_order - i.out_of_service, 0)::int AS rooms, s.prior, s.after, s.own
      FROM d JOIN room_type rt ON rt.tenant_id = d.tenant_id AND rt.id = d.room_type_id JOIN rate_plan p ON p.tenant_id = d.tenant_id AND p.id = d.rate_plan_id JOIN staff_user u ON u.tenant_id = d.tenant_id AND u.id = d.decided_by
      LEFT JOIN inventory_day i ON i.tenant_id = d.tenant_id AND i.property_id = d.property_id AND i.room_type_id = d.room_type_id AND i.business_date = d.business_date
      CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE l.created_at <= d.decided_at)::int AS prior, count(*) FILTER (WHERE l.created_at > d.decided_at AND (d.until IS NULL OR l.created_at <= d.until))::int AS after,
          count(*) FILTER (WHERE l.created_at > d.decided_at AND (d.until IS NULL OR l.created_at <= d.until) AND l.rate_plan_id = d.rate_plan_id)::int AS own
        FROM stay_night n JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id WHERE n.tenant_id = d.tenant_id AND n.property_id = d.property_id AND n.business_date = d.business_date AND l.room_type_id = d.room_type_id
          AND (l.status IN ('CHECKED_IN','CHECKED_OUT') OR (l.status = 'CONFIRMED' AND n.business_date >= ${c.prop.businessDate}::date))) s
      ORDER BY d.business_date, rt.sort_order, rt.name, d.decided_at`.execute(c.trx)).rows;
    const show = c.params.view ?? 'all'; const gain = (x: (typeof r)[number]) => (x.final === null ? null : (BigInt(x.final) - BigInt(x.before)) * BigInt(x.own));
    const rows = r.filter((x) => show === 'all' || (show === 'down') === (x.final === null)).map((x): Row => ({ date: x.date, rtype: x.rtype, plan: x.plan, decision: WHAT[x.decision], before: x.before, suggested: x.suggested, final: x.final, prior: x.prior, after: x.after, own: x.own, gain: gain(x)?.toString() ?? null, who: x.who }));
    const set = r.filter((x) => x.final !== null); const down = r.filter((x) => x.final === null);
    // the share sold is told only for nights that are over, and once for a night decided several times
    const filled = (xs: typeof r) => { const m = new Map(xs.filter((x) => x.date < c.prop.businessDate && x.rooms > 0).map((x) => [`${x.date}|${x.rtype}`, x])); const all = [...m.keys()].map((k) => { const same = r.filter((x) => `${x.date}|${x.rtype}` === k); return { rooms: same[0]!.rooms, sold: Math.max(...same.map((x) => x.prior + x.after)) }; }); return all.length ? pctOf(all.reduce((t, x) => t + x.sold, 0), all.reduce((t, x) => t + x.rooms, 0)) : null; };
    const fs = filled(set); const fd = filled(down); const sum = (k: 'after' | 'own') => set.reduce((t, x) => t + x[k], 0);
    return { kpis: [{ key: 'set', label: 'Accepted', value: set.length, type: 'int', definition: 'Suggestions accepted, at the suggested price or another.' }, { key: 'down', label: 'Turned down', value: down.length, type: 'int', definition: 'Suggestions turned down.' },
        { key: 'after', label: 'Rooms sold after accepting', value: sum('after'), type: 'int', definition: 'Rooms of the room type sold for those nights after the price was set, on any rate.' }, { key: 'gain', label: 'Against the price before', value: dec(set.reduce((t, x) => t + gain(x)!, 0n)), type: 'money', definition: 'Rooms sold at the new price × the change in price.' },
        { key: 'fs', label: 'Share sold, accepted nights', value: fs ?? '—', type: fs === null ? 'text' : 'pct', definition: 'Rooms of the type sold ÷ rooms of the type, for nights that are over.' }, { key: 'fd', label: 'Share sold, turned-down nights', value: fd ?? '—', type: fd === null ? 'text' : 'pct', definition: 'The same for nights whose suggestion was turned down.' }],
      columns: [{ key: 'date', label: 'Night', type: 'date' }, { key: 'rtype', label: 'Room type' }, { key: 'plan', label: 'Rate', hidden: true }, { key: 'decision', label: 'Decision', type: 'badge' }, { key: 'before', label: 'Price before', type: 'money' }, { key: 'suggested', label: 'Suggested', type: 'money' }, { key: 'final', label: 'Price set', type: 'money' },
        { key: 'prior', label: 'Sold before', type: 'int' }, { key: 'after', label: 'Sold after', type: 'int', total: true }, { key: 'own', label: 'Sold at the new price', type: 'int', total: true }, { key: 'gain', label: 'Against the price before', type: 'money', total: true }, { key: 'who', label: 'Decided by' }],
      rows, notes: ['This shows what was sold at each price. It cannot show what would have been sold at the other one.', 'For nights still to come, the figures are those so far.'] };
  },
};
