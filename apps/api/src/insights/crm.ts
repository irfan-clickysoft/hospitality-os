import { sql } from 'kysely';
import type { Ctx, Def, Row } from './types.js';
import { dec, pctOf } from './util.js';

/**
 * The sales team's own reports (Phase 2 D10 slice 2, docs/opera-gap-analysis/03-phase-2-plan.md#d10):
 *   - production per salesperson: the stays booked for the company accounts each one looks after, the business they won, and their activity (20.11)
 *   - lead conversion by where the leads came from, or by the salesperson who had them (20.14)
 */

const NOBODY = 'No salesperson';
const SOURCE: Record<string, string> = { PHONE: 'Phone', EMAIL: 'E-mail', WEBSITE: 'Website', WALK_IN: 'Walk-in', REFERRAL: 'Referral', EVENT: 'Event', SOCIAL: 'Social media', OTHER: 'Other' };
/** The local day of a moment at the branch. */
const localDay = (c: Ctx, col: string) => sql`(${sql.ref(col)} AT TIME ZONE ${c.prop.timezone})::date`;

export const salesProduction: Def = {
  id: 'sales-production', name: 'Sales production by salesperson', category: 'sales', kind: 'analytical', permissions: ['sales.view', 'management.view'], roles: ['manager'],
  purpose: 'For each salesperson: the room nights and room revenue of stays booked for the company accounts they look after, the opportunities they won and lost, the contracts signed and the calls, visits and meetings they logged.',
  basis: [{ id: 'stay', label: 'Stay date (production); date closed, signed or done (sales work)' }], range: 'month',
  definitions: [
    { term: 'Accounts', text: 'Company accounts the salesperson looks after now (set on the account’s Sales card).' },
    { term: 'Room nights and revenue', text: 'Confirmed, in-house and checked-out nights at this branch with a stay date in the period, for bookings made for one of their accounts (directly or as part of the account’s group). Room charges as booked, before tax. Bookings for accounts nobody looks after are under “No salesperson”.' },
    { term: 'Won and lost', text: 'Their opportunities for this branch closed as won or lost on a day in the period. Win rate = won ÷ (won + lost).' },
    { term: 'Value won', text: 'What the opportunities they won were worth, in the branch’s money.' },
    { term: 'Contracts signed', text: 'Contracts they look after, for this branch or for every branch, signed on a day in the period.' },
    { term: 'Activities done', text: 'Calls, visits, e-mails and meetings they logged as done in the period, at any branch (sales work is not tied to one branch).' },
  ],
  async run(c) {
    const prod = await sql<{ owner: string | null; nights: number; lines: number; rev: string }>`
      SELECT co.sales_owner_id AS owner, count(*)::int AS nights, count(DISTINCT l.id)::int AS lines, coalesce(sum(n.total_minor), 0)::text AS rev
      FROM stay_night n JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        LEFT JOIN reservation_group g ON g.tenant_id = r.tenant_id AND g.id = r.group_id
        JOIN company co ON co.tenant_id = r.tenant_id AND co.id = coalesce(r.company_id, g.company_id)
      WHERE n.tenant_id = ${c.tenantId} AND n.property_id = ${c.propertyId} AND n.business_date BETWEEN ${c.from}::date AND ${c.to}::date AND l.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
      GROUP BY 1`.execute(c.trx);
    const accounts = await sql<{ owner: string; n: number }>`SELECT sales_owner_id AS owner, count(*)::int AS n FROM company WHERE tenant_id = ${c.tenantId} AND sales_owner_id IS NOT NULL AND status <> 'ARCHIVED' GROUP BY 1`.execute(c.trx);
    const opps = await sql<{ owner: string; won: number; lost: number; value: string }>`
      SELECT owner_id AS owner, count(*) FILTER (WHERE stage = 'WON')::int AS won, count(*) FILTER (WHERE stage = 'LOST')::int AS lost, coalesce(sum(value_minor) FILTER (WHERE stage = 'WON'), 0)::text AS value
      FROM sales_opportunity WHERE tenant_id = ${c.tenantId} AND property_id = ${c.propertyId} AND stage IN ('WON','LOST') AND ${localDay(c, 'closed_at')} BETWEEN ${c.from}::date AND ${c.to}::date GROUP BY 1`.execute(c.trx);
    const signed = await sql<{ owner: string; n: number }>`SELECT owner_id AS owner, count(*)::int AS n FROM sales_contract WHERE tenant_id = ${c.tenantId} AND (property_id IS NULL OR property_id = ${c.propertyId})
      AND signed_on BETWEEN ${c.from}::date AND ${c.to}::date AND status IN ('SIGNED','ENDED') GROUP BY 1`.execute(c.trx);
    const acts = await sql<{ owner: string; n: number }>`SELECT owner_id AS owner, count(*)::int AS n FROM sales_activity WHERE tenant_id = ${c.tenantId} AND status = 'DONE' AND ${localDay(c, 'done_at')} BETWEEN ${c.from}::date AND ${c.to}::date GROUP BY 1`.execute(c.trx);
    const ids = [...new Set([...prod.rows.map((x) => x.owner), ...accounts.rows.map((x) => x.owner), ...opps.rows.map((x) => x.owner), ...signed.rows.map((x) => x.owner), ...acts.rows.map((x) => x.owner)].filter((x): x is string => !!x))];
    const names = new Map(ids.length ? (await c.trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute()).map((u) => [u.id, u.full_name]) : []);
    type E = { nights: number; lines: number; rev: bigint; accounts: number; won: number; lost: number; value: bigint; signed: number; acts: number };
    const m = new Map<string, E>(); const of = (k: string | null) => { const key = k ?? ''; const e = m.get(key) ?? { nights: 0, lines: 0, rev: 0n, accounts: 0, won: 0, lost: 0, value: 0n, signed: 0, acts: 0 }; m.set(key, e); return e; };
    for (const x of prod.rows) { const e = of(x.owner); e.nights += x.nights; e.lines += x.lines; e.rev += BigInt(x.rev); }
    for (const x of accounts.rows) of(x.owner).accounts = x.n;
    for (const x of opps.rows) { const e = of(x.owner); e.won = x.won; e.lost = x.lost; e.value = BigInt(x.value); }
    for (const x of signed.rows) of(x.owner).signed = x.n;
    for (const x of acts.rows) of(x.owner).acts = x.n;
    const rows: Row[] = [...m.entries()].map(([k, e]) => ({ who: k ? names.get(k) ?? 'Unknown' : NOBODY, accounts: k ? e.accounts : null, bookings: e.lines, nights: e.nights, rev: e.rev.toString(), adr: e.nights ? (e.rev / BigInt(e.nights)).toString() : null,
      won: k ? e.won : null, lost: k ? e.lost : null, winRate: k && e.won + e.lost ? pctOf(e.won, e.won + e.lost) : null, value: k ? e.value.toString() : null, signed: k ? e.signed : null, acts: k ? e.acts : null }))
      .sort((p, q) => (p.who === NOBODY ? 1 : q.who === NOBODY ? -1 : BigInt(q.rev as string) > BigInt(p.rev as string) ? 1 : BigInt(q.rev as string) < BigInt(p.rev as string) ? -1 : String(p.who).localeCompare(String(q.who))));
    const owned = rows.filter((r) => r.who !== NOBODY); const all = [...m.values()]; const mine = [...m.entries()].filter(([k]) => k).map(([, e]) => e);
    const rev = mine.reduce((t, e) => t + e.rev, 0n); const total = all.reduce((t, e) => t + e.rev, 0n); const won = mine.reduce((t, e) => t + e.won, 0); const lost = mine.reduce((t, e) => t + e.lost, 0);
    const warnings = owned.length === 0 ? ['No company account has a salesperson yet, so all corporate production is under “No salesperson”. Set who looks after each account on its Sales card.'] : [];
    return {
      kpis: [{ key: 'rev', label: 'Revenue from looked-after accounts', value: dec(rev), type: 'money', definition: 'Room revenue of stays for accounts that have a salesperson, before tax.' },
        { key: 'share', label: 'Share of corporate revenue', value: pctOf(Number(rev), Number(total)), type: 'pct', definition: 'Revenue from looked-after accounts ÷ all room revenue from company accounts in the period.' },
        { key: 'value', label: 'Value won', value: dec(mine.reduce((t, e) => t + e.value, 0n)), type: 'money', definition: 'Opportunities won in the period, for this branch.' },
        { key: 'rate', label: 'Win rate', value: won + lost ? pctOf(won, won + lost) : '—', type: won + lost ? 'pct' : 'text', definition: 'Won ÷ (won + lost) in the period.' }],
      columns: [{ key: 'who', label: 'Salesperson' }, { key: 'accounts', label: 'Accounts', type: 'int', total: true }, { key: 'bookings', label: 'Bookings', type: 'int', total: true }, { key: 'nights', label: 'Room nights', type: 'int', total: true },
        { key: 'rev', label: 'Room revenue', type: 'money', total: true }, { key: 'adr', label: 'ADR', type: 'money' }, { key: 'won', label: 'Won', type: 'int', total: true }, { key: 'lost', label: 'Lost', type: 'int', total: true },
        { key: 'winRate', label: 'Win rate', type: 'pct' }, { key: 'value', label: 'Value won', type: 'money', total: true }, { key: 'signed', label: 'Contracts signed', type: 'int', total: true }, { key: 'acts', label: 'Activities done', type: 'int', total: true }],
      rows, warnings, chart: { kind: 'bar', x: 'who', series: [{ key: 'rev', label: 'Room revenue' }] },
      notes: ['Room revenue only, before tax: extras, food and beverage are not included. Production follows who looks after the account now, not who did when the booking was made.'],
    };
  },
};

export const salesConversion: Def = {
  id: 'sales-conversion', name: 'Lead conversion by source and salesperson', category: 'sales', kind: 'analytical', permissions: ['sales.view', 'management.view'], roles: ['manager'],
  purpose: 'Of the leads that came in during the period, how many were qualified, how many became business won or lost, and what was won, by where the leads came from or by the salesperson who had them.',
  basis: [{ id: 'came', label: 'Date the lead came in' }], range: 'month',
  params: [{ key: 'view', label: 'Show by', default: 'SOURCE', options: [{ value: 'SOURCE', label: 'Where the lead came from' }, { value: 'OWNER', label: 'Salesperson' }] },
    { key: 'group', label: 'Branches', default: 'THIS', options: [{ value: 'THIS', label: 'This branch' }, { value: 'ALL', label: 'Every branch, and leads not yet tied to one' }] }],
  definitions: [
    { term: 'Leads', text: 'Leads entered with a day in the period, at the branch’s clock. “This branch”: leads for this branch, or whose opportunity is for it.' },
    { term: 'Still open', text: 'New or being worked, not yet qualified or closed.' },
    { term: 'Qualified %', text: 'Leads qualified into an opportunity ÷ leads.' },
    { term: 'Won, lost, in the pipeline', text: 'Where the opportunities those leads became stand now.' },
    { term: 'Win rate', text: 'Won ÷ (won + lost).' },
    { term: 'Lead to won %', text: 'Won ÷ leads: how many leads in a hundred end up as business won.' },
    { term: 'Value won', text: 'What the opportunities won were worth. Only opportunities in this branch’s money are added up.' },
    { term: 'Salesperson', text: 'Who has the lead now.' },
  ],
  async run(c) {
    const byOwner = c.params.view === 'OWNER'; const all = c.params.group === 'ALL';
    const r = await sql<{ k: string | null; leads: number; open: number; qualified: number; dq: number; won: number; lost: number; pipe: number; value: string; other: number }>`
      SELECT ${byOwner ? sql`l.owner_id` : sql`l.source`} AS k, count(*)::int AS leads, count(*) FILTER (WHERE l.status IN ('NEW','WORKING'))::int AS open,
        count(*) FILTER (WHERE l.status = 'QUALIFIED')::int AS qualified, count(*) FILTER (WHERE l.status = 'DISQUALIFIED')::int AS dq,
        count(*) FILTER (WHERE o.stage = 'WON')::int AS won, count(*) FILTER (WHERE o.stage = 'LOST')::int AS lost, count(*) FILTER (WHERE o.stage IN ('PROSPECT','PROPOSAL','NEGOTIATION'))::int AS pipe,
        coalesce(sum(o.value_minor) FILTER (WHERE o.stage = 'WON' AND o.currency = ${c.prop.currency}), 0)::text AS value, count(*) FILTER (WHERE o.stage = 'WON' AND o.currency <> ${c.prop.currency})::int AS other
      FROM sales_lead l LEFT JOIN sales_opportunity o ON o.tenant_id = l.tenant_id AND o.id = l.opportunity_id
      WHERE l.tenant_id = ${c.tenantId} AND ${localDay(c, 'l.created_at')} BETWEEN ${c.from}::date AND ${c.to}::date ${all ? sql`` : sql`AND coalesce(o.property_id, l.property_id) = ${c.propertyId}`}
      GROUP BY 1`.execute(c.trx);
    const ids = byOwner ? r.rows.map((x) => x.k).filter((x): x is string => !!x) : [];
    const names = new Map(ids.length ? (await c.trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute()).map((u) => [u.id, u.full_name]) : []);
    const rows: Row[] = r.rows.map((x) => ({ what: byOwner ? names.get(x.k ?? '') ?? 'Unknown' : SOURCE[x.k ?? ''] ?? x.k ?? 'Not recorded', leads: x.leads, open: x.open, qualified: x.qualified, dq: x.dq, qPct: pctOf(x.qualified, x.leads),
      won: x.won, lost: x.lost, pipe: x.pipe, winRate: x.won + x.lost ? pctOf(x.won, x.won + x.lost) : null, toWon: pctOf(x.won, x.leads), value: x.value }))
      .sort((p, q) => Number(q.leads) - Number(p.leads) || String(p.what).localeCompare(String(q.what)));
    const sum = (k: keyof (typeof r.rows)[number]) => r.rows.reduce((t, x) => t + Number(x[k]), 0);
    const leads = sum('leads'), won = sum('won'), lost = sum('lost'), other = sum('other');
    const warnings = other ? [`${other} won opportunit${other === 1 ? 'y is' : 'ies are'} in another currency and not added to the value won.`] : [];
    return {
      kpis: [{ key: 'leads', label: 'Leads', value: leads, type: 'int', definition: 'Leads that came in during the period.' }, { key: 'q', label: 'Qualified', value: pctOf(sum('qualified'), leads), type: 'pct', definition: 'Qualified ÷ leads.' },
        { key: 'win', label: 'Win rate', value: won + lost ? pctOf(won, won + lost) : '—', type: won + lost ? 'pct' : 'text', definition: 'Won ÷ (won + lost).' },
        { key: 'value', label: 'Value won', value: dec(r.rows.reduce((t, x) => t + BigInt(x.value), 0n)), type: 'money', definition: 'What the won opportunities from these leads were worth.' }],
      columns: [{ key: 'what', label: byOwner ? 'Salesperson' : 'Source' }, { key: 'leads', label: 'Leads', type: 'int', total: true }, { key: 'open', label: 'Still open', type: 'int', total: true },
        { key: 'qualified', label: 'Qualified', type: 'int', total: true }, { key: 'dq', label: 'Disqualified', type: 'int', total: true }, { key: 'qPct', label: 'Qualified %', type: 'pct' },
        { key: 'won', label: 'Won', type: 'int', total: true }, { key: 'lost', label: 'Lost', type: 'int', total: true }, { key: 'pipe', label: 'In the pipeline', type: 'int', total: true },
        { key: 'winRate', label: 'Win rate', type: 'pct' }, { key: 'toWon', label: 'Lead to won %', type: 'pct' }, { key: 'value', label: 'Value won', type: 'money', total: true }],
      rows, warnings, chart: { kind: 'bar', x: 'what', series: [{ key: 'leads', label: 'Leads' }, { key: 'won', label: 'Won' }] },
      notes: ['Opportunities added straight to the pipeline without a lead are not in this report; what each salesperson won is in Sales production by salesperson.'],
    };
  },
};
