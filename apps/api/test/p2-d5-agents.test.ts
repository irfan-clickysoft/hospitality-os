import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D5 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): what the business's commission agents (agents.test.ts) gained for travel agents. An agent
// has an IATA number, the company that bills for it and how its commission is settled. A booking and a quotation name the agent beside any company that
// pays; a rate contracted with an agent opens to bookings through that agent, and the agent stays on the booking through changes of date.
const K = p1Kit('d5ag');
const { call, ok, code, key, hotel, u, guest, detail, staff, adminDb } = K;
beforeAll(K.setup); afterAll(K.teardown);

describe('travel agents on the commission agents list', () => {
  it('have an IATA number, a billing company and a settlement, shared by the branches; bookings and quotations name them, and agent rates open to them', async () => {
    const w = await hotel(), w2 = await hotel();
    const O = K.k.O;

    // 1. the profile, beside the agent's terms; only someone who manages the business's rates changes the list
    const acme = await ok(call('POST', '/v1/companies', O, { name: 'Acme Ltd' }), 201);
    const terms = { kind: 'PERCENT', pct: 10, onFees: true };
    const desk = await staff(w, 'front_desk_agent');
    await code(call('POST', '/v1/booking-agents', desk, { name: 'Sky Travels', iataCode: '27312345', terms }), 403, 'PERMISSION_DENIED');
    const sky = await ok(call('POST', '/v1/booking-agents', O, { name: 'Sky Travels', phone: '0300 1112223', iataCode: '27312345', companyId: acme.id, terms }), 201);
    expect(sky).toMatchObject({ iataCode: '27312345', companyId: acme.id, settlement: 'WE_PAY', terms: { kind: 'PERCENT', pct: 10, base: 'ROOM', onFees: true } });
    await code(call('POST', '/v1/booking-agents', O, { name: 'Moon Tours', iataCode: '27312345', terms }), 409, 'DUPLICATE_IATA');
    await code(call('POST', '/v1/booking-agents', O, { name: 'Moon Tours', iataCode: '27AB', terms }), 400, 'VALIDATION_FAILED');
    const gone = await ok(call('POST', '/v1/companies', O, { name: 'Gone Ltd' }), 201);
    await ok(call('PUT', `/v1/companies/${gone.id}/status`, K.k.OM, { status: 'ARCHIVED', reason: 'Closed down' }));
    await code(call('POST', '/v1/booking-agents', O, { name: 'Moon Tours', companyId: gone.id, terms }), 422, 'COMPANY_UNKNOWN');
    const moon = await ok(call('POST', '/v1/booking-agents', O, { name: 'Moon Tours', terms: { kind: 'PER_BOOKING', amount: '1500' } }), 201);       // no IATA number yet
    expect(moon).toMatchObject({ iataCode: null, companyId: null, settlement: 'WE_PAY', terms: { kind: 'PER_BOOKING', onFees: false } });
    expect(await ok(call('PATCH', `/v1/booking-agents/${moon.id}`, O, { iataCode: '27354321', settlement: 'THEY_DEDUCT' }))).toMatchObject({ iataCode: '27354321', settlement: 'THEY_DEDUCT' });
    expect((await ok(call('GET', '/v1/booking-agents', desk))).items.map((a: any) => a.name)).toEqual(['Moon Tours', 'Sky Travels']);

    // 2. a rate contracted with Sky Travels: offered only through it
    const agt = (await ok(call('POST', u(w, 'rate-plans'), O, { code: 'SKY', name: 'Sky net rate', residency: 'RESIDENT', audience: 'AGENT', companyIds: [sky.id] }), 201)).id;
    await ok(call('PUT', u(w, `rate-plans/${agt}/base-rates`), O, { items: [{ roomTypeId: w.rt, amount: '10000', extraAdult: '2500', extraChild: '1000' }] }));
    const quote = (extra: Record<string, unknown>) => ok(call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'AGENT', ...extra }));
    const sold = (q: any) => q.options.find((o: any) => o.plan.code === 'SKY');
    expect(sold(await quote({}))?.quoteToken ?? null).toBeNull();
    expect(sold(await quote({ agentId: moon.id }))?.quoteToken ?? null).toBeNull();
    await code(call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, agentId: acme.id }), 422, 'AGENT_UNKNOWN');
    const opt = sold(await quote({ agentId: sky.id }));
    expect(opt.quoteToken).toBeTruthy();

    // 3. booked through the agent, for a company that pays: both stay on the booking
    const both = sold(await quote({ agentId: sky.id, companyId: acme.id }));
    const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'TRAVEL_AGENT', lines: [{ quoteToken: both.quoteToken }] }, key()), 201);
    let d = await detail(w, r.id);
    expect(d.agent).toEqual({ id: sky.id, name: 'Sky Travels' });
    expect(d.companyId).toBe(acme.id);
    const bar = (await quote({})).options.find((o: any) => o.plan.code === 'BAR');
    await code(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'TRAVEL_AGENT', lines: [{ quoteToken: opt.quoteToken }, { quoteToken: bar.quoteToken }] }, key()), 422, 'MIXED_QUOTES');
    await code(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'TRAVEL_AGENT', agentId: moon.id, lines: [{ quoteToken: opt.quoteToken }] }, key()), 422, 'MIXED_QUOTES');
    const list = await ok(call('GET', u(w, `reservations?agentId=${sky.id}`), O));
    expect(list.items.map((x: any) => [x.confirmationNo, x.agent?.name])).toEqual([[r.confirmationNo, 'Sky Travels']]);
    const ra = await adminDb.selectFrom('reservation_agent').select(['kind', 'pct', 'settlement', 'on_fees']).where('reservation_id', '=', r.id).executeTakeFirstOrThrow();
    expect(ra).toMatchObject({ kind: 'PERCENT', settlement: 'WE_PAY', on_fees: true });           // the terms agreed when the agent was put on the booking

    // 4. the agent stays through a change of dates (the agent rate is priced again for it) and cannot be taken off while a room is on its rate
    await ok(call('PATCH', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}`), O, { departure: '2026-11-08', version: d.lines[0].version, reason: 'Guest stays a night more' }));
    d = await detail(w, r.id);
    expect(d.lines[0].departure).toBe('2026-11-08');
    await code(call('PATCH', u(w, `reservations/${r.id}`), O, { agentId: null, version: d.version }), 409, 'RATE_NEEDS_AGENT');
    await code(call('PATCH', u(w, `reservations/${r.id}`), O, { agentId: moon.id, version: d.version }), 409, 'RATE_NEEDS_AGENT');

    // 5. a booking on the public rate: the agent is named afterwards, corrected, taken off; not once commission rests on it
    const pub = await ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: bar.quoteToken }] }, key()), 201);
    let pd = await detail(w, pub.id);
    expect(pd.agent ?? null).toBeNull();
    await code(call('PATCH', u(w, `reservations/${pub.id}`), O, { agentId: acme.id, version: pd.version }), 422, 'AGENT_UNKNOWN');
    pd = await ok(call('PATCH', u(w, `reservations/${pub.id}`), O, { agentId: moon.id, version: pd.version }));
    expect(pd.agent.name).toBe('Moon Tours');
    pd = await ok(call('PATCH', u(w, `reservations/${pub.id}`), desk, { agentId: sky.id, version: pd.version }));
    expect(pd.agent.name).toBe('Sky Travels');
    pd = await ok(call('PATCH', u(w, `reservations/${pub.id}`), O, { agentId: null, version: pd.version }));
    expect(pd.agent ?? null).toBeNull();
    pd = await ok(call('PATCH', u(w, `reservations/${pub.id}`), O, { agentId: moon.id, version: pd.version }));
    await adminDb.insertInto('commission_accrual').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, reservation_id: pub.id, reservation_room_id: pub.lines[0].id, source: 'TRAVEL_AGENT', settlement: 'WE_PAY',
      agent_id: moon.id, kind: 'PER_BOOKING', rate_minor: '150000', base_minor: '2400000', pct: '0', amount_minor: '150000', arrival: '2026-11-05', checkout_date: '2026-11-07', accrued_on: '2026-11-07' } as never).execute();
    await code(call('PATCH', u(w, `reservations/${pub.id}`), O, { agentId: sky.id, version: pd.version }), 409, 'AGENT_LOCKED');
    const audit = await adminDb.selectFrom('audit_log').select(['action', 'after']).where('tenant_id', '=', K.k.T.tenantId).where('resource_id', '=', pub.id).where('action', '=', 'reservation.update').execute();
    expect(audit.filter((a: any) => 'agentId' in (a.after ?? {})).length).toBe(4);

    // 6. one list for every branch: the second branch books through the same agent
    const q2 = await ok(call('POST', u(w2, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'AGENT', agentId: sky.id }));
    const r2 = await ok(call('POST', u(w2, 'reservations'), O, { guestId: await guest(), source: 'TRAVEL_AGENT', lines: [{ quoteToken: q2.options[0].quoteToken }] }, key()), 201);
    expect((await detail(w2, r2.id)).agent.name).toBe('Sky Travels');

    // 7. a quotation for the agent: its agent rate is priced, and the booking made from it names the agent
    const qt = await ok(call('POST', u(w, 'quotations'), O, { customerName: 'Sky Travels group', agentId: sky.id, phone: '0300 1112223', validUntil: '2026-11-20', discount: { kind: 'NONE' },
      lines: [{ roomTypeId: w.rt, rooms: 1, arrival: '2026-11-10', departure: '2026-11-12', adults: 2, discount: { kind: 'NONE' } }] }), 201);
    expect(qt.agentId).toBe(sky.id);
    await code(call('POST', u(w, 'quotations'), O, { customerName: 'Wrong', agentId: acme.id, phone: '0300 1112223', validUntil: '2026-11-20', discount: { kind: 'NONE' },
      lines: [{ roomTypeId: w.rt, rooms: 1, arrival: '2026-11-10', departure: '2026-11-12', adults: 2, discount: { kind: 'NONE' } }] }), 422, 'AGENT_UNKNOWN');
    await ok(call('POST', u(w, `quotations/${qt.id}/link`), O, {}));
    await ok(call('POST', u(w, `quotations/${qt.id}/mark`), O, { status: 'ACCEPTED' }));
    const made = await ok(call('POST', u(w, `quotations/${qt.id}/convert`), O, {}));
    const fromQuote = await detail(w, made.bookings[0].id);
    expect(fromQuote.agent.name).toBe('Sky Travels');
    expect(fromQuote.source).toBe('TRAVEL_AGENT');

    // 8. an agent switched off is no longer offered, but the bookings that name it keep it
    await ok(call('PATCH', `/v1/booking-agents/${moon.id}`, O, { active: false }));
    expect((await ok(call('GET', '/v1/booking-agents', desk))).items.map((a: any) => a.name)).toEqual(['Sky Travels']);
    expect((await detail(w, pub.id)).agent.name).toBe('Moon Tours');
    await code(call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, agentId: moon.id }), 422, 'AGENT_UNKNOWN');
  });
});
