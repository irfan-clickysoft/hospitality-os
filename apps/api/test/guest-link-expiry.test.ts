import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, as, createTestApp, provision, testClock } from './harness.js';
import { TenantDb } from '../src/db/tenant-db.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { guestTokenIn } from '../src/guest-portal/guest-portal.service.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, O: Record<string, string>, pid: string, plan: string;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string> = {}, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const P = (path: string) => `/v1/properties/${pid}/${path}`;
/** The hotel's day and the clock move together. */
const day = async (d: string) => { await adminDb.updateTable('property').set({ business_date: d }).where('id', '=', pid).execute(); testClock.set(zonedToUtcMs(d, '10:00', 'Asia/Karachi')); };
const page = (token: string) => call('GET', `/v1/guest/booking/${token}`);
let n = 0;
async function book(arrival: string, departure: string) {
  const q = await ok(call('POST', P('quotes'), O, { arrival, departure, adults: 2 }));
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(5100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  return (await ok(call('POST', P('reservations'), { ...O, 'idempotency-key': randomUUID() }, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }), 201)).id as string;
}
const link = async (id: string) => (await ok(call('GET', P(`reservations/${id}/guest-link`), O))).token as string;

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'glink'); O = as(T.tenantId, T.ownerUserId); pid = T.propertyIds[0];
  testClock.set(zonedToUtcMs('2026-11-01', '10:00', 'Asia/Karachi'));
  const rt = (await call('POST', P('room-types'), O, { code: 'DLX', name: 'Deluxe', maxAdults: 2, maxChildren: 1, maxOccupancy: 3, baseOccupancy: 2 })).json().id;
  await call('POST', P('rooms/bulk'), O, { roomTypeId: rt, from: 101, to: 103 });
  await ok(call('POST', P('go-live'), O, { openingBusinessDate: '2026-11-01' }));
  plan = (await call('POST', P('rate-plans'), O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT' })).json().id;
  await call('PUT', P(`rate-plans/${plan}/base-rates`), O, { items: [{ roomTypeId: rt, amount: '10000', extraAdult: '3000', extraChild: '1500' }] });
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('the guest’s booking link stops working a while after the stay', () => {
  it('works for 30 days after departure, then not; an open bill keeps it; sending it again makes a new one; staff can cut it off', async () => {
    await day('2026-11-01');
    const stay = await book('2026-11-05', '2026-11-07'); const t1 = await link(stay);
    const owing = await book('2026-11-05', '2026-11-07'); const t2 = await link(owing);
    expect((await page(t1)).statusCode).toBe(200);
    // the guest who owes: a deposit taken, so the bill stays open with the guest in credit
    await ok(call('POST', P('cashier/sessions'), O, { openingFloat: '5000' }), 201);
    await ok(call('POST', P(`reservations/${owing}/payments`), { ...O, 'idempotency-key': randomUUID() }, { method: 'CASH', kind: 'DEPOSIT', amount: '5000' }), 201);

    await day('2026-12-07');                                                                      // the 30th day after departure
    expect((await page(t1)).statusCode).toBe(200);
    await day('2026-12-08');
    const gone = await page(t1); expect(gone.statusCode).toBe(410); expect(gone.json().code).toBe('LINK_EXPIRED');
    expect((await call('GET', `/v1/guest/booking/${t1}/house-rules`)).statusCode).toBe(410);         // every route on the link, not only the page
    expect((await page(t2)).statusCode).toBe(200);                                                // money still to settle either way: the link stays

    // a message sent now carries a new link, which works; the old one stays shut
    const t3 = await link(stay); expect(t3).not.toBe(t1);
    expect((await page(t3)).statusCode).toBe(200); expect((await page(t1)).statusCode).toBe(404);
    expect(await link(stay)).toBe(t3);                                                            // and it is the same one while it works

    // a cancelled booking: 30 days from the cancellation, not from dates far ahead
    await day('2026-11-02');
    const later = await book('2027-03-01', '2027-03-03'); const t4 = await link(later);
    await ok(call('POST', P(`reservations/${later}/cancel`), O, { reason: 'Plans changed' }));
    await day('2026-12-02'); await adminDb.updateTable('reservation').set({ guest_token_issued_at: new Date('2026-10-01T00:00:00Z') } as never).where('id', '=', later).execute();
    expect((await page(t4)).statusCode).toBe(200);
    await day('2026-12-03');
    expect((await page(t4)).statusCode).toBe(410);

    // the desk cuts a link off: the old one stops at once, the new one works, and it is on record
    await day('2026-11-03');
    const fresh = await book('2026-11-10', '2026-11-12'); const t5 = await link(fresh);
    const renewed = await ok(call('POST', P(`reservations/${fresh}/guest-link/renew`), O));
    expect(renewed.token).not.toBe(t5);
    expect((await page(t5)).statusCode).toBe(404); expect((await page(renewed.token)).statusCode).toBe(200);
    expect(await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('action', '=', 'reservation.guest_link_renew').execute()).toHaveLength(1);
  });

  it('the booking page’s emails and answers carry a link that works: one that has stopped is replaced, one that works is kept', async () => {
    const tokenIn = (id: string, propertyId = pid) =>
      runWithTenant({ tenantId: T.tenantId }, () => app.get(TenantDb).tx((trx) => guestTokenIn(trx, propertyId, id, new Date(testClock.now()))));
    await day('2026-11-01');
    const stay = await book('2026-11-04', '2026-11-06'); const t1 = await link(stay);
    expect(await tokenIn(stay)).toBe(t1);                                                         // working: the same link
    await day('2026-12-07');                                                                      // 31 days after the stay ended, nothing owed
    expect((await page(t1)).statusCode).toBe(410);
    const t2 = (await tokenIn(stay))!;
    expect(t2).not.toBe(t1); expect((await page(t2)).statusCode).toBe(200); expect((await page(t1)).statusCode).toBe(404);
    expect(await tokenIn(stay)).toBe(t2);
    expect(await tokenIn(stay, randomUUID())).toBeNull();                                         // not a booking of this branch
  });
});
