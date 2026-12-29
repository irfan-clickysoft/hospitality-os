import { sql } from 'kysely';
import type { Def, Row } from './types.js';
import { dec, pctOf } from './util.js';

/** Every group with a block of rooms over the dates: what it holds, how much has been taken, what is still waiting, and whether the cutoff is close with little taken. */
export const groupPickup: Def = {
  id: 'group-pickup', name: 'Group blocks and pickup', category: 'sales', kind: 'operational', permissions: ['reservation.view', 'management.view', 'report.view'], roles: ['manager', 'frontdesk', 'accounts'],
  purpose: 'Each group with rooms held for the dates: room-nights held, taken, still waiting and given back, the cutoff date, and the groups whose cutoff is near with few rooms taken.',
  basis: [{ id: 'arrival', label: 'Dates of the block' }], range: 'next90',
  params: [{ key: 'view', label: 'Show', default: 'OPEN', options: [{ value: 'OPEN', label: 'Open groups' }, { value: 'ALL', label: 'All groups, including cancelled' }] }],
  definitions: [
    { term: 'Held', text: 'Room-nights the group’s blocks hold: rooms × nights, for every block that overlaps the dates chosen.' },
    { term: 'Taken', text: 'Room-nights already used by a booking made for the group. A booking that is cancelled later does not put its room back in the block.' },
    { term: 'Waiting', text: 'Room-nights still held for the group and not yet taken. They go back on sale when the cutoff day closes.' },
    { term: 'Given back', text: 'Held room-nights that were released unused (at the cutoff, by hand, or because the group was cancelled).' },
    { term: 'Pickup %', text: 'Taken ÷ held.' },
    { term: 'Status', text: 'The group’s status on the business’s own list (inquiry, tentative, definite, lost, or its own). A group in a status that does not hold rooms has nothing out of sale: its rooms count as neither held nor waiting.' },
    { term: 'At risk', text: 'The cutoff is within 7 days (or has passed with rooms still waiting) and less than half of the held room-nights are taken.' },
    { term: 'Revenue', text: 'Room charges of the group’s confirmed, in-house and completed bookings, before tax, at booked prices.' },
  ],
  async run(c) {
    const all = c.params.view === 'ALL';
    const r = await sql<{ id: string; seq: number; name: string; contact: string; cutoff: string; status: string; holds: boolean; stage: string | null; arrival: string; departure: string; peak: number; held: string; picked: string; waiting: string; bookings: number; revenue: string }>`
      SELECT g.id, g.seq, g.name, g.contact_name AS contact, g.cutoff_date::text AS cutoff, g.status, g.holds_rooms AS holds, (SELECT s.name FROM group_block_status s WHERE s.tenant_id = g.tenant_id AND s.id = g.block_status_id) AS stage, min(b.arrival)::text AS arrival, max(b.departure)::text AS departure, max(b.rooms)::int AS peak,
        coalesce(sum(n.rooms), 0)::text AS held, coalesce(sum(n.picked), 0)::text AS picked, coalesce(sum(CASE WHEN b.released_at IS NULL THEN n.rooms - n.picked ELSE 0 END), 0)::text AS waiting,
        (SELECT count(*)::int FROM reservation x WHERE x.tenant_id = g.tenant_id AND x.group_id = g.id AND x.status NOT IN ('CANCELLED','NO_SHOW')) AS bookings,
        coalesce((SELECT round(sum(l.total_minor))::bigint FROM reservation_room l JOIN reservation x ON x.tenant_id = l.tenant_id AND x.id = l.reservation_id WHERE x.tenant_id = g.tenant_id AND x.group_id = g.id AND l.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')), 0)::text AS revenue
      FROM reservation_group g JOIN group_block b ON b.tenant_id = g.tenant_id AND b.group_id = g.id LEFT JOIN group_block_night n ON n.tenant_id = b.tenant_id AND n.block_id = b.id
      WHERE g.tenant_id = ${c.tenantId} AND g.property_id = ${c.propertyId} AND b.arrival <= ${c.to}::date AND b.departure > ${c.from}::date ${all ? sql`` : sql`AND g.status = 'OPEN'`}
      GROUP BY g.tenant_id, g.id, g.seq, g.name, g.contact_name, g.cutoff_date, g.status, g.holds_rooms, g.block_status_id ORDER BY min(b.arrival), g.seq`.execute(c.trx);
    const bd = c.prop.businessDate; let held = 0, picked = 0, waiting = 0, atRisk = 0, revenue = 0n, bookings = 0;
    const rows: Row[] = r.rows.map((g) => {
      const asked = !g.holds && g.status === 'OPEN';                                             // a status that holds nothing (an inquiry): what it asked for is not held (19.22)
      const h = asked ? 0 : Number(g.held), p = Number(g.picked), w = asked ? 0 : Number(g.waiting); const daysLeft = Math.round((Date.parse(g.cutoff) - Date.parse(bd)) / 86_400_000);
      const risk = g.status === 'OPEN' && w > 0 && daysLeft <= 7 && h > 0 && p * 2 < h;
      held += h; picked += p; waiting += w; revenue += BigInt(g.revenue); bookings += g.bookings; if (risk) atRisk++;
      return { code: `GRP-${String(g.seq).padStart(4, '0')}`, name: g.name, contact: g.contact, arrival: g.arrival, departure: g.departure, cutoff: g.cutoff, daysLeft: g.status !== 'OPEN' ? null : daysLeft < 0 ? 0 : daysLeft, peak: g.peak, held: h, picked: p, waiting: g.status === 'OPEN' ? w : 0, given: Math.max(0, h - p - (g.status === 'OPEN' ? w : 0)), pickupPct: pctOf(p, h), bookings: g.bookings, revenue: g.revenue,
        stage: g.stage ?? '', state: g.status !== 'OPEN' ? 'Cancelled' : asked ? 'Not holding rooms' : risk ? 'At risk' : w === 0 ? 'Fully taken or released' : 'On track' };
    });
    return {
      kpis: [{ key: 'groups', label: 'Groups', value: rows.length, type: 'int', definition: 'Groups with a block that overlaps the dates chosen.' }, { key: 'held', label: 'Room-nights held', value: held, type: 'int', definition: 'Rooms × nights held by the blocks.' },
        { key: 'taken', label: 'Taken', value: picked, type: 'int', definition: 'Room-nights already used by the groups’ bookings.' }, { key: 'pct', label: 'Pickup', value: pctOf(picked, held), type: 'pct', definition: 'Taken ÷ held.' },
        { key: 'waiting', label: 'Still waiting', value: waiting, type: 'int', definition: 'Held room-nights not yet taken (they go back on sale at the cutoff).' }, { key: 'risk', label: 'Groups at risk', value: atRisk, type: 'int', definition: 'Cutoff within 7 days, or passed, with less than half taken.' },
        { key: 'rev', label: 'Room revenue on the books', value: dec(revenue), type: 'money', definition: 'Before tax, at booked prices.' }],
      columns: [{ key: 'code', label: 'Group' }, { key: 'name', label: 'Name' }, { key: 'contact', label: 'Contact' }, { key: 'stage', label: 'Status' }, { key: 'arrival', label: 'Arrives', type: 'date' }, { key: 'departure', label: 'Leaves', type: 'date' }, { key: 'cutoff', label: 'Cutoff', type: 'date' }, { key: 'daysLeft', label: 'Days to cutoff', type: 'int' },
        { key: 'peak', label: 'Rooms', type: 'int' }, { key: 'held', label: 'Held', type: 'int', total: true }, { key: 'picked', label: 'Taken', type: 'int', total: true }, { key: 'waiting', label: 'Waiting', type: 'int', total: true }, { key: 'given', label: 'Given back', type: 'int', total: true }, { key: 'pickupPct', label: 'Pickup %', type: 'pct' },
        { key: 'bookings', label: 'Bookings', type: 'int', total: true }, { key: 'revenue', label: 'Room revenue', type: 'money', total: true }, { key: 'state', label: 'State', type: 'badge' }],
      rows, notes: [bookings ? `${bookings} active booking(s) across these groups.` : 'No bookings have been made for these groups yet.', 'Room-nights are counted night by night, so a guest who stays fewer nights than the block uses only those nights.'],
    };
  },
};
