import { sql } from 'kysely';
import type { Ctx, Def, Kpi, Row } from './types.js';
import { dec } from './util.js';

/**
 * Loyalty reports (Phase 2 D9 slice 3): the members of the programme, what happened to their points, and the points still owed. The programme is one
 * for the whole business, so members and points owed are the business's; activity can be read for this branch or for the whole programme.
 */

const NOT_SET = 'The loyalty programme has not been set up, so there is nothing to show.';
const KIND: Record<string, string> = {
  EARN: 'Earned on stays', BILL: 'Used to pay bills', REWARD: 'Spent on rewards', ADJUST: 'Added or taken away by hand', MERGE: 'Moved when two profiles were merged',
  BACK_BILL: 'Given back from bills', BACK_REWARD: 'Given back from rewards', EXPIRE: 'Expired',
};
const ORDER = ['EARN', 'ADJUST', 'MERGE', 'BILL', 'REWARD', 'BACK_BILL', 'BACK_REWARD', 'EXPIRE'];
/** What a line of the points history was, from its kind and what it names. */
const WHAT = sql.raw(`CASE WHEN x.kind = 'REDEEM' AND x.posting_id IS NOT NULL THEN 'BILL' WHEN x.kind = 'REDEEM' THEN 'REWARD'
  WHEN x.kind = 'REVERSAL' AND x.posting_id IS NOT NULL THEN 'BACK_BILL' WHEN x.kind = 'REVERSAL' THEN 'BACK_REWARD' ELSE x.kind END`);
const VIA: Record<string, string> = { DESK: 'At the desk', GUEST_PAGE: 'On their booking page' };

async function programme(c: Ctx) { return c.trx.selectFrom('loyalty_programme').select(['active', 'point_value_minor', 'qualify_months']).executeTakeFirst(); }
const notSet = (): ReturnType<Def['run']> => Promise.resolve({ kpis: [], columns: [{ key: 'what', label: 'Nothing to show' }], rows: [], notes: [NOT_SET] });

export const members: Def = {
  id: 'loyalty-members', name: 'Loyalty members', category: 'sales', kind: 'register', permissions: ['guest.view', 'report.view'], roles: ['manager', 'frontdesk'],
  purpose: 'Who belongs to the loyalty programme: members in each tier, who joined and who left in the period, and the points they hold. Members belong to the whole business; the branch is where they joined.',
  basis: [{ id: 'joined', label: 'Date joined' }], range: 'month',
  params: [{ key: 'group', label: 'Show', default: 'tier', options: [{ value: 'tier', label: 'By tier' }, { value: 'branch', label: 'By branch joined' }, { value: 'list', label: 'Each member who joined' }] }],
  definitions: [
    { term: 'Open members', text: 'Memberships not closed, whenever they joined.' },
    { term: 'Joined', text: 'Memberships whose join date (the business day of the branch where they joined) falls in the period.' },
    { term: 'Closed', text: 'Memberships closed in the period, by a manager or because two profiles of the same person were merged.' },
    { term: 'Points held', text: 'The sum of every line on the points history of open memberships.' },
  ],
  async run(c) {
    if (!(await programme(c))) return notSet();
    const r = await sql<Record<string, any>>`SELECT m.id, m.member_no, g.full_name AS guest, t.name AS tier, t.rank, p.name AS branch, m.status, m.joined_via, m.joined_on::text AS joined_on,
        (m.joined_on BETWEEN ${c.from}::date AND ${c.to}::date) AS joined_now, (m.closed_at AT TIME ZONE ${c.prop.timezone})::date BETWEEN ${c.from}::date AND ${c.to}::date AS closed_now,
        coalesce((SELECT sum(x.points) FROM loyalty_points x WHERE x.tenant_id = m.tenant_id AND x.member_id = m.id), 0)::int AS points
      FROM loyalty_member m JOIN guest g ON g.tenant_id = m.tenant_id AND g.id = m.guest_id JOIN loyalty_tier t ON t.tenant_id = m.tenant_id AND t.id = m.tier_id
        JOIN property p ON p.tenant_id = m.tenant_id AND p.id = m.joined_property_id
      WHERE m.tenant_id = ${c.tenantId} ORDER BY m.joined_on DESC, m.member_no`.execute(c.trx);
    const all = r.rows; const open = all.filter((x) => x.status === 'ACTIVE');
    const kpis: Kpi[] = [
      { key: 'open', label: 'Open members', value: open.length, type: 'int', definition: 'Memberships not closed.' },
      { key: 'joined', label: 'Joined in the period', value: all.filter((x) => x.joined_now).length, type: 'int', definition: 'Memberships whose join date falls in the period, at any branch.' },
      { key: 'here', label: 'Joined at this branch', value: all.filter((x) => x.joined_now && x.branch === c.prop.name).length, type: 'int', definition: 'Of those, the ones who joined at this branch.' },
      { key: 'closed', label: 'Closed in the period', value: all.filter((x) => x.status === 'CLOSED' && x.closed_now).length, type: 'int', definition: 'Memberships closed in the period.' },
      { key: 'points', label: 'Points held', value: open.reduce((s, x) => s + x.points, 0), type: 'int', definition: 'Points on the histories of open memberships.' },
    ];
    const g = c.params.group ?? 'tier';
    if (g === 'list') {
      return { kpis, rows: all.filter((x) => x.joined_now).map((x): Row => ({ no: x.member_no, guest: x.guest, tier: x.tier, joined: x.joined_on, branch: x.branch, via: VIA[x.joined_via] ?? x.joined_via, status: x.status === 'ACTIVE' ? 'Open' : 'Closed', points: x.points })),
        columns: [{ key: 'no', label: 'Member number' }, { key: 'guest', label: 'Guest' }, { key: 'tier', label: 'Tier' }, { key: 'joined', label: 'Joined', type: 'date' }, { key: 'branch', label: 'Branch joined' }, { key: 'via', label: 'How' },
          { key: 'status', label: 'Membership', type: 'badge' }, { key: 'points', label: 'Points', type: 'int', total: true }] };
    }
    const key = (x: Record<string, any>) => (g === 'branch' ? x.branch : x.tier) as string;
    const groups = new Map<string, { rank: number; open: number; joined: number; closed: number; points: number }>();
    for (const x of all) {
      const e = groups.get(key(x)) ?? { rank: x.rank, open: 0, joined: 0, closed: 0, points: 0 };
      if (x.status === 'ACTIVE') { e.open++; e.points += x.points; }
      if (x.joined_now) e.joined++; if (x.status === 'CLOSED' && x.closed_now) e.closed++;
      groups.set(key(x), e);
    }
    const rows = [...groups.entries()].sort((a, b) => (g === 'branch' ? a[0].localeCompare(b[0]) : a[1].rank - b[1].rank)).map(([k, e]): Row => ({ what: k, open: e.open, joined: e.joined, closed: e.closed, points: e.points }));
    return { kpis, rows, columns: [{ key: 'what', label: g === 'branch' ? 'Branch joined' : 'Tier' }, { key: 'open', label: 'Open members', type: 'int', total: true }, { key: 'joined', label: 'Joined', type: 'int', total: true },
      { key: 'closed', label: 'Closed', type: 'int', total: true }, { key: 'points', label: 'Points held', type: 'int', total: true }],
      notes: g === 'tier' ? ['A member is counted in the tier they are in now.'] : ['A member is counted at the branch where they joined; they are a member at every branch.'] };
  },
};

export const activity: Def = {
  id: 'loyalty-activity', name: 'Loyalty points activity', category: 'sales', kind: 'analytical', permissions: ['report.view'], roles: ['manager', 'accounts'],
  purpose: 'What happened to members’ points in the period: earned on stays, used to pay bills, spent on rewards, changed by hand and given back, at this branch or across the whole programme.',
  basis: [{ id: 'made', label: 'Date of the line' }], range: 'month',
  params: [
    { key: 'group', label: 'Show', default: 'kind', options: [{ value: 'kind', label: 'By kind' }, { value: 'day', label: 'By day' }, { value: 'list', label: 'Each line' }] },
    { key: 'view', label: 'Where', default: 'branch', options: [{ value: 'branch', label: 'This branch' }, { value: 'all', label: 'The whole programme' }] },
  ],
  definitions: [
    { term: 'Earned on stays', text: 'Points the nightly run gave for stays that ended at the branch, one line for each earning rule that gave points.' },
    { term: 'Used to pay bills', text: 'Points a member used to pay part of a bill, and what they paid at the value a point had then.' },
    { term: 'Spent on rewards', text: 'Points spent on a reward from the catalogue, handed over at the branch.' },
    { term: 'Given back', text: 'Points spent and then given back to the member, with a reason.' },
    { term: 'This branch', text: 'Lines made at this branch. Points added or taken away by hand by a manager, and points moved when profiles are merged, belong to no branch: choose the whole programme to see them.' },
  ],
  async run(c) {
    if (!(await programme(c))) return notSet();
    const here = (c.params.view ?? 'branch') !== 'all';
    const r = await sql<Record<string, any>>`SELECT x.id, ${WHAT} AS what, x.points, to_char(x.created_at AT TIME ZONE ${c.prop.timezone}, 'YYYY-MM-DD') AS day, to_char(x.created_at AT TIME ZONE ${c.prop.timezone}, 'YYYY-MM-DD HH24:MI') AS at,
        m.member_no, g.full_name AS guest, rv.confirmation_no AS conf, rv.id AS rid, e.name AS rule, w.name AS reward, x.note, s.full_name AS by, p.name AS branch,
        CASE WHEN fp.id IS NULL THEN NULL ELSE abs(fp.amount_minor) END::text AS paid
      FROM loyalty_points x JOIN loyalty_member m ON m.tenant_id = x.tenant_id AND m.id = x.member_id JOIN guest g ON g.tenant_id = m.tenant_id AND g.id = m.guest_id
        LEFT JOIN reservation rv ON rv.tenant_id = x.tenant_id AND rv.id = x.reservation_id LEFT JOIN loyalty_earn_rule e ON e.tenant_id = x.tenant_id AND e.id = x.rule_id
        LEFT JOIN loyalty_reward w ON w.tenant_id = x.tenant_id AND w.id = x.reward_id LEFT JOIN folio_posting fp ON fp.tenant_id = x.tenant_id AND fp.id = x.posting_id
        LEFT JOIN staff_user s ON s.id = x.created_by LEFT JOIN property p ON p.tenant_id = x.tenant_id AND p.id = x.property_id
      WHERE x.tenant_id = ${c.tenantId} AND (x.created_at AT TIME ZONE ${c.prop.timezone})::date BETWEEN ${c.from}::date AND ${c.to}::date
        AND (${!here} OR x.property_id = ${c.propertyId}) ORDER BY x.created_at DESC, x.id`.execute(c.trx);
    const rows = r.rows;
    const sum = (k: string) => rows.filter((x) => x.what === k).reduce((s, x) => s + Number(x.points), 0);
    const money = (k: string) => rows.filter((x) => x.what === k).reduce((s, x) => s + BigInt(x.paid ?? 0), 0n);
    const kpis: Kpi[] = [
      { key: 'earned', label: 'Points earned', value: sum('EARN'), type: 'int', definition: 'Points given for stays.' },
      { key: 'bills', label: 'Points used on bills', value: -sum('BILL') - sum('BACK_BILL'), type: 'int', definition: 'Points used to pay bills, less those given back.' },
      { key: 'paid', label: 'Bills paid with points', value: dec(money('BILL') - money('BACK_BILL')), type: 'money', definition: 'What those points paid, less what was given back.' },
      { key: 'rewards', label: 'Points spent on rewards', value: -sum('REWARD') - sum('BACK_REWARD'), type: 'int', definition: 'Points spent on rewards, less those given back.' },
      { key: 'net', label: 'Net change', value: rows.reduce((s, x) => s + Number(x.points), 0), type: 'int', definition: 'Every line in the period added up: more earned than spent is above zero.' },
    ];
    const g = c.params.group ?? 'kind';
    const notes = here ? ['Lines made at this branch only. Points changed by hand and moved in merges belong to no branch; choose the whole programme to include them.'] : [];
    if (g === 'list') {
      return { kpis, notes, rows: rows.map((x): Row => ({ _res: x.rid, at: x.at, no: x.member_no, guest: x.guest, what: KIND[x.what] ?? x.what, detail: x.rule ?? x.reward ?? x.note ?? '', conf: x.conf ?? '', ...(here ? {} : { branch: x.branch ?? '' }), points: Number(x.points), paid: x.paid, by: x.by ?? 'The nightly run' })),
        columns: [{ key: 'at', label: 'When', type: 'datetime' }, { key: 'no', label: 'Member number' }, { key: 'guest', label: 'Guest' }, { key: 'what', label: 'What' }, { key: 'detail', label: 'Rule, reward or reason' }, { key: 'conf', label: 'Booking' },
          ...(here ? [] : [{ key: 'branch', label: 'Branch' }]), { key: 'points', label: 'Points', type: 'int' as const, total: true }, { key: 'paid', label: 'On the bill', type: 'money' as const }, { key: 'by', label: 'By' }] };
    }
    if (g === 'day') {
      const days = new Map<string, Record<string, number>>();
      for (const x of rows) { const d = days.get(x.day) ?? {}; d[x.what] = (d[x.what] ?? 0) + Number(x.points); days.set(x.day, d); }
      return { kpis, notes, rows: [...days.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, v]): Row => ({ day: d, earned: v.EARN ?? 0, hand: (v.ADJUST ?? 0) + (v.MERGE ?? 0), bills: -(v.BILL ?? 0) - (v.BACK_BILL ?? 0), rewards: -(v.REWARD ?? 0) - (v.BACK_REWARD ?? 0), net: Object.values(v).reduce((s, n) => s + n, 0) })),
        columns: [{ key: 'day', label: 'Day', type: 'date' }, { key: 'earned', label: 'Earned', type: 'int', total: true }, { key: 'hand', label: 'By hand and merges', type: 'int', total: true }, { key: 'bills', label: 'Used on bills', type: 'int', total: true },
          { key: 'rewards', label: 'Spent on rewards', type: 'int', total: true }, { key: 'net', label: 'Net change', type: 'int', total: true }],
        chart: { x: 'day', kind: 'bar', series: [{ key: 'earned', label: 'Earned' }, { key: 'bills', label: 'Used on bills' }, { key: 'rewards', label: 'Spent on rewards' }] } };
    }
    return { kpis, notes, rows: ORDER.filter((k) => rows.some((x) => x.what === k)).map((k): Row => ({ what: KIND[k]!, lines: rows.filter((x) => x.what === k).length, points: sum(k), paid: k === 'BILL' || k === 'BACK_BILL' ? money(k).toString() : null })),
      columns: [{ key: 'what', label: 'What' }, { key: 'lines', label: 'Lines', type: 'int', total: true }, { key: 'points', label: 'Points', type: 'int', total: true }, { key: 'paid', label: 'On bills', type: 'money' }] };
  },
};

export const liability: Def = {
  id: 'loyalty-liability', name: 'Loyalty points still owed', category: 'finance', kind: 'financial', permissions: ['report.view', 'books.view'], roles: ['manager', 'accounts'],
  purpose: 'The points open memberships hold now, which the business still owes its members, and what they would pay on bills at the value a point has today. For the whole business.',
  basis: [{ id: 'now', label: 'As of now' }], range: 'none',
  definitions: [
    { term: 'Points held', text: 'The sum of every line on the points history of open memberships, now.' },
    { term: 'Worth on bills', text: 'Points held at the value one point has when it pays a bill, set on the programme. Blank when points do not pay bills.' },
    { term: 'Closed memberships', text: 'Points left on closed memberships cannot be spent, so they are not owed; they are shown apart.' },
  ],
  async run(c) {
    const p = await programme(c);
    if (!p) return notSet();
    const value = p.point_value_minor ? BigInt(p.point_value_minor) : null;
    const r = await sql<Record<string, any>>`SELECT t.name AS tier, t.rank, m.status, count(*)::int AS n, count(*) FILTER (WHERE b.points > 0)::int AS holding, coalesce(sum(b.points), 0)::bigint::text AS points
      FROM loyalty_member m JOIN loyalty_tier t ON t.tenant_id = m.tenant_id AND t.id = m.tier_id
        LEFT JOIN LATERAL (SELECT sum(x.points) AS points FROM loyalty_points x WHERE x.tenant_id = m.tenant_id AND x.member_id = m.id) b ON true
      WHERE m.tenant_id = ${c.tenantId} GROUP BY t.name, t.rank, m.status ORDER BY t.rank`.execute(c.trx);
    const open = r.rows.filter((x) => x.status === 'ACTIVE'); const closed = r.rows.filter((x) => x.status === 'CLOSED');
    const held = open.reduce((s, x) => s + BigInt(x.points), 0n);
    const worth = (pts: bigint) => (value !== null ? (pts * value).toString() : null);
    return {
      kpis: [
        { key: 'held', label: 'Points held', value: Number(held), type: 'int', definition: 'Points on the histories of open memberships.' },
        { key: 'worth', label: 'Worth on bills', value: value !== null ? dec(held * value) : 'Points do not pay bills', type: value !== null ? 'money' : 'text', definition: 'Points held at the value one point has on a bill today.' },
        { key: 'members', label: 'Members holding points', value: open.reduce((s, x) => s + x.holding, 0), type: 'int', definition: 'Open memberships with more than no points.' },
        { key: 'closed', label: 'Points on closed memberships', value: closed.reduce((s, x) => s + Number(x.points), 0), type: 'int', definition: 'Not owed: a closed membership cannot spend them.' },
      ],
      rows: open.map((x): Row => ({ tier: x.tier, members: x.n, holding: x.holding, points: Number(x.points), worth: worth(BigInt(x.points)) })),
      columns: [{ key: 'tier', label: 'Tier' }, { key: 'members', label: 'Open members', type: 'int', total: true }, { key: 'holding', label: 'Holding points', type: 'int', total: true }, { key: 'points', label: 'Points held', type: 'int', total: true },
        { key: 'worth', label: 'Worth on bills', type: 'money', total: true }],
      notes: ['Points are not entered in the books as they are earned; when a member uses them on a bill, what they pay is entered as the programme’s cost (Loyalty Points Redeemed). This report is the figure to hold against that.',
        ...(value === null ? ['The programme gives points no value on bills, so no money figure is shown.'] : [])],
    };
  },
};
