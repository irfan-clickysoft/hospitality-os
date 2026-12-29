import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D5 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): commission per agent and per rate plan, on the business's commission agents. A stay's
// commission comes from the terms of the agent on the booking, else from the booking source's rate; a rate plan can put its own percentage in place of a
// percentage agent's or the source's (an agent paid a fixed amount keeps it), or earn none. Cancellation and no-show fees earn commission where a percentage
// agent's terms or the source's rate say so, and a fee taken back calls its commission off. Reports show production and commission per agent, for a branch and
// across branches, and the statement can be made for one agent.
const K = p1Kit('d5cm');
const { call, ok, code, key, hotel, u, guest, setBd, at, adminDb } = K;
beforeAll(K.setup); afterAll(K.teardown);

describe('commission per agent and rate plan', () => {
  it('comes from the agent, the source or the rate plan; fees earn it where agreed and lose it when taken back; reports and statements show it per agent', async () => {
    const w = await hotel({ rooms: 8 }), w2 = await hotel();
    const O = K.k.O, OM = K.k.OM;
    await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    const ledger = async (c: string) => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id')).select((e) => e.fn.sum('e.debit_minor').as('dr')).select((e) => e.fn.sum('e.credit_minor').as('cr')).where('e.tenant_id', '=', K.k.T.tenantId).where('a.code', '=', c).executeTakeFirstOrThrow(); return BigInt(r.dr ?? 0) - BigInt(r.cr ?? 0); };

    // agents: Sky earns 10% of the room, fees too; Moon is paid 1,500 a booking; Star keeps 8% of room and extras, not on fees
    const agent = (body: Record<string, unknown>) => ok(call('POST', '/v1/booking-agents', O, body), 201);
    const sky = await agent({ name: 'Sky Travels', iataCode: '27300001', terms: { kind: 'PERCENT', pct: 10, onFees: true } });
    const moon = await agent({ name: 'Moon Tours', terms: { kind: 'PER_BOOKING', amount: '1500' } });
    const star = await agent({ name: 'Star Holidays', settlement: 'THEY_DEDUCT', terms: { kind: 'PERCENT', pct: 8, base: 'ROOM_EXTRAS' } });
    // the sources: a travel-agent booking that names no agent 6%; Booking.com keeps 15%, fees too
    await ok(call('PUT', u(w, 'commission/rates/TRAVEL_AGENT'), O, { pct: 6, settlement: 'WE_PAY', effectiveFrom: '2026-11-01' }));
    await ok(call('PUT', u(w, 'commission/rates/OTA_BOOKING_COM'), O, { pct: 15, settlement: 'THEY_DEDUCT', effectiveFrom: '2026-11-01', onFees: true }));
    expect((await ok(call('GET', u(w, 'commission/rates'), O))).items.find((r: any) => r.source === 'OTA_BOOKING_COM').current).toMatchObject({ pct: 15, onFees: true });

    // rate plans: one that earns no commission, one with 5% of its own, one with a late-cancellation and no-show fee of one night
    const plan = async (code: string, extra: Record<string, unknown>) => { const id = (await ok(call('POST', u(w, 'rate-plans'), O, { code, name: code, residency: 'RESIDENT', ...extra }), 201)).id as string; await ok(call('PUT', u(w, `rate-plans/${id}/base-rates`), O, { items: [{ roomTypeId: w.rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] })); return id; };
    await code(call('POST', u(w, 'rate-plans'), O, { code: 'BAD', name: 'Bad', residency: 'RESIDENT', commissionable: false, commissionPct: 5 }), 422, 'NOT_COMMISSIONABLE');
    const net = await plan('NET', { commissionable: false });
    const promo = await plan('PROMO', { commissionPct: 5 });
    const fee = await plan('FEE', { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 } });
    const p = await ok(call('GET', u(w, `rate-plans/${promo}`), O)); expect(p).toMatchObject({ commissionable: true, commissionPct: 5 });
    expect(await ok(call('GET', u(w, `rate-plans/${net}`), O))).toMatchObject({ commissionable: false, commissionPct: null });
    await code(call('PATCH', u(w, `rate-plans/${net}`), O, { commissionPct: 3, version: (await ok(call('GET', u(w, `rate-plans/${net}`), O))).version }), 422, 'NOT_COMMISSIONABLE');
    const desk = await K.staff(w, 'front_desk_agent');
    await code(call('PATCH', u(w, `rate-plans/${promo}`), desk, { commissionPct: 50, version: p.version }), 403, 'PERMISSION_DENIED');

    const book = async (o: { plan: string; agentId?: string; source?: string; arrival: string; departure: string; rooms?: number }) => {
      const q = await ok(call('POST', u(w, 'quotes'), O, { arrival: o.arrival, departure: o.departure, adults: 2, channel: o.agentId ? 'AGENT' : 'PHONE', ...(o.agentId ? { agentId: o.agentId } : {}) }));
      const tok = q.options.find((x: any) => x.plan.code === o.plan).quoteToken; const lines = Array.from({ length: o.rooms ?? 1 }, () => ({ quoteToken: tok }));
      return ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: o.source ?? (o.agentId ? 'TRAVEL_AGENT' : 'PHONE'), lines }, key()), 201);
    };
    const stay = async (o: Parameters<typeof book>[0] & { room: string }) => {
      await setBd(w, o.arrival); at(o.arrival, '12:00');
      const r = await book(o); const line = r.lines[0].id as string;
      await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-in`), O, { roomId: w.room[o.room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: `35202${String(1000000 + ++K.k.n)}1` }] }));
      await setBd(w, o.departure); at(o.departure, '11:00');
      await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
      return r;
    };

    // 1. stays of two nights (room 24,000 before tax)
    const s1 = await stay({ plan: 'BAR', agentId: sky.id, arrival: '2026-11-03', departure: '2026-11-05', room: '101' });         // Sky's terms: 10%
    const s2 = await stay({ plan: 'BAR', agentId: moon.id, arrival: '2026-11-03', departure: '2026-11-05', room: '102' });        // Moon: 1,500 for the booking
    const s3 = await stay({ plan: 'PROMO', agentId: sky.id, arrival: '2026-11-03', departure: '2026-11-05', room: '103' });       // the rate's own 5%, paid as Sky is
    await stay({ plan: 'NET', agentId: sky.id, arrival: '2026-11-03', departure: '2026-11-05', room: '104' });                     // a rate that earns none
    await stay({ plan: 'NET', source: 'OTA_BOOKING_COM', arrival: '2026-11-03', departure: '2026-11-05', room: '105' });           // for anyone
    const s6 = await stay({ plan: 'BAR', agentId: star.id, arrival: '2026-11-03', departure: '2026-11-05', room: '106' });        // Star: 8% of room and extras (no extras here)
    const s7 = await stay({ plan: 'BAR', source: 'TRAVEL_AGENT', arrival: '2026-11-03', departure: '2026-11-05', room: '107' });  // no agent named: the source's 6%
    const s8 = await stay({ plan: 'PROMO', agentId: moon.id, arrival: '2026-11-03', departure: '2026-11-05', room: '108' });      // a fixed amount stays fixed on the rate's own %
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 6, total: '9960.00' });             // 2,400 + 1,500 + 1,200 + 1,920 + 1,440 + 1,500
    let l = await ok(call('GET', u(w, 'commission/accruals'), O));
    const row = (id: string) => l.items.find((x: any) => x.confirmationNo === id);
    expect(row(s1.confirmationNo)).toMatchObject({ earnedOn: 'STAY', kind: 'PERCENT', pct: 10, amount: '2400.00', ruleFrom: 'AGENT', settlement: 'WE_PAY', agent: { id: sky.id, name: 'Sky Travels' } });
    expect(row(s2.confirmationNo)).toMatchObject({ kind: 'PER_BOOKING', rate: '1500.00', amount: '1500.00', ruleFrom: 'AGENT', agent: { id: moon.id } });
    expect(row(s3.confirmationNo)).toMatchObject({ pct: 5, amount: '1200.00', ruleFrom: 'RATE_PLAN', settlement: 'WE_PAY', agent: { id: sky.id } });
    expect(row(s6.confirmationNo)).toMatchObject({ pct: 8, amount: '1920.00', ruleFrom: 'AGENT', settlement: 'THEY_DEDUCT' });
    expect(row(s7.confirmationNo)).toMatchObject({ pct: 6, amount: '1440.00', ruleFrom: 'SOURCE', agent: null });
    expect(row(s8.confirmationNo)).toMatchObject({ kind: 'PER_BOOKING', amount: '1500.00', ruleFrom: 'AGENT', agent: { id: moon.id } });
    expect(l.items).toHaveLength(6);
    expect(await ledger('5120')).toBe(996000n);
    // a booking that commission rests on keeps its agent
    await code(call('PATCH', u(w, `reservations/${s1.id}`), O, { agentId: null, version: (await K.detail(w, s1.id)).version }), 409, 'AGENT_LOCKED');

    // 2. fees, the day before arrival (inside the 72 hours): one night, 12,000 before tax
    await setBd(w, '2026-11-18'); at('2026-11-18', '10:00');
    const f1 = await book({ plan: 'FEE', agentId: sky.id, arrival: '2026-11-19', departure: '2026-11-21', rooms: 2 });             // Sky: fees too
    await ok(call('POST', u(w, `reservations/${f1.id}/cancel`), O, { reason: 'Guest cancelled one room', lineIds: [f1.lines[0].id] }));
    const f2 = await book({ plan: 'FEE', agentId: star.id, arrival: '2026-11-19', departure: '2026-11-21' });                     // Star: not on fees
    await ok(call('POST', u(w, `reservations/${f2.id}/cancel`), O, { reason: 'Guest cancelled' }));
    const f3 = await book({ plan: 'FEE', source: 'OTA_BOOKING_COM', arrival: '2026-11-18', departure: '2026-11-20' });            // Booking.com: fees too
    await ok(call('POST', u(w, `reservations/${f3.id}/no-show`), O, { reason: 'Guest did not come' }));
    const f4 = await book({ plan: 'FEE', agentId: sky.id, arrival: '2026-11-19', departure: '2026-11-21' });                      // waived before commission was worked out
    await ok(call('POST', u(w, `reservations/${f4.id}/cancel`), O, { reason: 'Guest cancelled' }));
    await ok(call('POST', u(w, `reservations/${f4.id}/waive-fee`), OM, { reason: 'Goodwill: flight cancelled' }));
    const f5 = await book({ plan: 'FEE', agentId: sky.id, arrival: '2026-11-19', departure: '2026-11-21' });                      // reinstated after it was worked out
    await ok(call('POST', u(w, `reservations/${f5.id}/cancel`), O, { reason: 'Guest cancelled' }));
    const f6 = await book({ plan: 'FEE', agentId: moon.id, arrival: '2026-11-19', departure: '2026-11-21' });                     // a fixed amount is for a stay, never a fee
    await ok(call('POST', u(w, `reservations/${f6.id}/cancel`), O, { reason: 'Guest cancelled' }));
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 3, total: '4200.00' });              // 1,200 (f1) + 1,800 (f3) + 1,200 (f5)
    l = await ok(call('GET', u(w, 'commission/accruals?status=ACCRUED'), O));
    expect(l.items.filter((x: any) => x.earnedOn === 'FEE').map((x: any) => [x.confirmationNo, x.base, x.pct, x.amount, x.settlement]).sort()).toEqual([
      [f1.confirmationNo, '12000.00', 10, '1200.00', 'WE_PAY'], [f3.confirmationNo, '12000.00', 15, '1800.00', 'THEY_DEDUCT'], [f5.confirmationNo, '12000.00', 10, '1200.00', 'WE_PAY']].sort());
    expect(await ledger('5120')).toBe(1416000n);
    // the second room of the booking is cancelled too: the fee grows by a night, and so does the commission
    await ok(call('POST', u(w, `reservations/${f1.id}/cancel`), O, { reason: 'Guest cancelled the other room' }));
    // f5 is reinstated: its fee comes off the bill, and its commission is called off at the next run
    await ok(call('POST', u(w, `reservations/${f5.id}/reinstate`), O, { reason: 'Guest is coming after all' }));
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 1, total: '1200.00', cancelled: 1 });
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 0 });                                // once
    l = await ok(call('GET', u(w, 'commission/accruals'), O));
    expect(l.items.filter((x: any) => x.confirmationNo === f1.confirmationNo).map((x: any) => x.amount)).toEqual(['1200.00', '1200.00']);
    const off = l.items.find((x: any) => x.confirmationNo === f5.confirmationNo);
    expect(off).toMatchObject({ status: 'CANCELLED', cancelledReason: 'The fee was taken off the bill' });
    expect(l.items.some((x: any) => [f2.confirmationNo, f4.confirmationNo, f6.confirmationNo].includes(x.confirmationNo))).toBe(false);
    expect(await ledger('5120')).toBe(1416000n);                                                                                        // + 1,200 for f1, − 1,200 for f5
    expect(l.totalOwed).toBe('14160.00');
    await code(call('POST', u(w, `commission/accruals/${off.id}/adjust`), OM, { amount: '100', reason: 'try' }), 409, 'COMMISSION_CANCELLED');
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: [off.id], how: 'PAID', method: 'BANK_TRANSFER', reference: 'INV-1' }), 409, 'COMMISSION_CANCELLED');

    // 3. per agent: the list, what is owed to each, and a statement to send to Sky
    expect((await ok(call('GET', u(w, `commission/accruals?agentId=${sky.id}`), O))).items).toHaveLength(5);                          // with the one called off
    const mine = await ok(call('GET', u(w, `commission/accruals?agentId=${sky.id}&status=ACCRUED`), O));
    expect(mine.items.map((x: any) => x.amount).sort()).toEqual(['1200.00', '1200.00', '1200.00', '2400.00']);
    expect(mine.byAgent).toEqual([{ agent: { id: sky.id, name: 'Sky Travels' }, owed: '6000.00', settled: '0.00' }]);
    expect((await ok(call('GET', u(w, 'commission/accruals'), O))).byAgent.map((x: any) => [x.agent.name, x.owed])).toEqual([['Moon Tours', '3000.00'], ['Sky Travels', '6000.00'], ['Star Holidays', '1920.00']]);
    const st = await ok(call('GET', u(w, `commission/statement?month=2026-11&agentId=${sky.id}`), O));
    expect(st.sections).toHaveLength(1);
    expect(st.sections[0]).toMatchObject({ agent: { id: sky.id, name: 'Sky Travels', iataCode: '27300001' }, label: 'Agent: Sky Travels (IATA 27300001)', stays: 4, commission: '6000.00', owed: '6000.00' });
    expect(st.sections[0].rows.filter((r: any) => r.earnedOn === 'FEE')).toHaveLength(2);
    const all = await ok(call('GET', u(w, 'commission/statement?month=2026-11'), O));
    expect(all.sections.map((s: any) => s.label).sort()).toEqual(['Agent: Moon Tours', 'Agent: Sky Travels (IATA 27300001)', 'Agent: Star Holidays', 'Booking.com', 'Travel agents']);
    expect(all.total.commission).toBe('14160.00');                                                                                      // the called-off one is left out
    const csv = await call('GET', u(w, `commission/statement/csv?month=2026-11&agentId=${sky.id}`), O); expect(csv.statusCode).toBe(200);
    const lines = csv.body.replace(/^\uFEFF/, '').trim().split('\r\n'); expect(lines[0]).toContain('Source,Booking,Guest'); expect(lines[0]).toContain(',For');
    expect(lines.filter((x: string) => x.endsWith('Cancellation or no-show fee'))).toHaveLength(2);
    const html = await call('GET', u(w, `commission/statement/print?month=2026-11&agentId=${sky.id}`), O); expect(html.statusCode).toBe(200); expect(html.body).toContain('Sky Travels (IATA 27300001)'); expect(html.body).toContain('Cancellation or no-show fee');

    // 4. reports: production and commission per agent at the branch, and across branches
    const rep = await ok(call('GET', u(w, 'insights/agent-production?from=2026-11-01&to=2026-11-30'), O));
    const skyRow = rep.rows.find((x: any) => x.what === 'Sky Travels');
    expect(skyRow).toMatchObject({ iata: '27300001', lost: 3, com: '600000', owed: '600000' });                                    // f1's two rooms and f4 were lost (f5 was reinstated)
    expect(rep.rows.find((x: any) => x.what === 'Moon Tours')).toMatchObject({ lines: 2, nights: 4, com: '300000' });
    expect(rep.rows.some((x: any) => x.what === 'Not recorded')).toBe(false);
    // the other branch books through Sky as well
    await setBd(w2, '2026-11-03'); at('2026-11-03', '12:00');
    const q2 = await ok(call('POST', u(w2, 'quotes'), O, { arrival: '2026-11-10', departure: '2026-11-11', adults: 2, channel: 'AGENT', agentId: sky.id }));
    await ok(call('POST', u(w2, 'reservations'), O, { guestId: await guest(), source: 'TRAVEL_AGENT', lines: [{ quoteToken: q2.options[0].quoteToken }] }, key()), 201);
    const ch = await ok(call('GET', '/v1/insights/portfolio/portfolio-channels?from=2026-11-01&to=2026-11-30&group=agent', O));
    expect(ch.rows.find((x: any) => x.what === 'Sky Travels')).toMatchObject({ props: 2, nights: 9 });             // three stays and the reinstated booking here, one night there
    expect(ch.columns[0].label).toBe('Travel agent');
  });
});
