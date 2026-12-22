import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, U: Awaited<ReturnType<typeof provision>>, O: Record<string, string>;
let pid: string, resId: string, token: string;

const call = (method: 'GET' | 'POST' | 'PATCH', url: string, headers: Record<string, string> = {}, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'portal'); U = await provision(app, 'portal2');
  O = as(T.tenantId, T.ownerUserId); pid = T.propertyIds[0];
  // a small hotel: one room type, one room, rates, live — then a booking
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'DLX', name: 'Deluxe', maxAdults: 2, maxChildren: 1, maxOccupancy: 3, baseOccupancy: 2, description: 'Quiet garden-facing room' })).json().id;
  const fl = (await call('POST', `/v1/properties/${pid}/floors`, O, { name: 'Ground floor' })).json().id;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, floorId: fl, from: 101, to: 101 });
  const am = (await call('POST', '/v1/amenities', O, { code: 'wifi', nameEn: 'Wi-Fi', category: 'GENERAL' })).json().id;
  await call('PUT', `/v1/properties/${pid}/room-types/${rt}/amenities`, O, { amenityIds: [am] });
  expect((await call('PATCH', `/v1/properties/${pid}`, O, { city: 'Karachi', terms: 'No smoking in rooms.', version: (await call('GET', `/v1/properties/${pid}`, O)).json().version })).statusCode).toBe(200);
  expect((await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' })).statusCode).toBe(200);
  const plan = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available (local)', residency: 'RESIDENT' })).json();
  await call('PUT', `/v1/properties/${pid}/rate-plans/${plan.id}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '10000', extraAdult: '3000', extraChild: '1500' }] });
  const q = (await call('POST', `/v1/properties/${pid}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2 })).json();
  const g = (await call('POST', '/v1/guests', O, { fullName: 'Ali Raza', phone: '03001234567', nationality: 'PK' })).json().id;
  const r = await call('POST', `/v1/properties/${pid}/reservations`, { ...O, 'idempotency-key': 'portal-key-0001' }, { guestId: g, source: 'PHONE', lines: [{ quoteToken: q.options[0]?.quoteToken }] });
  expect(r.statusCode, r.body).toBe(201);
  resId = r.json().id;
  token = (await call('GET', `/v1/properties/${pid}/reservations/${resId}/guest-link`, O)).json().token;
});
afterAll(async () => { await app.close(); });

describe('the guest’s booking page', () => {
  it('gives staff a private link, the same one every time', async () => {
    expect(token).toMatch(/^[0-9a-f]{32}-[0-9a-f]{32}$/);
    expect((await call('GET', `/v1/properties/${pid}/reservations/${resId}/guest-link`, O)).json().token).toBe(token);
  });

  it('shows the booking without signing in: dates, room type, amenities, floor, terms — and no room number until one is given', async () => {
    const r = await call('GET', `/v1/guest/booking/${token}`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    const b = r.json();
    expect(b.booking).toMatchObject({ guestName: 'Ali Raza', arrival: '2026-11-05', departure: '2026-11-07', canRequest: true });
    expect(b.property).toMatchObject({ city: 'Karachi', terms: 'No smoking in rooms.', checkInTime: '14:00', checkOutTime: '12:00' });
    expect(b.rooms[0]).toMatchObject({ roomNumber: null, roomType: { name: 'Deluxe', description: 'Quiet garden-facing room' } });
    expect(b.rooms[0].amenities.map((a: any) => a.en)).toEqual(['Wi-Fi']);
    expect(JSON.stringify(b)).not.toMatch(/phone|03001234567/i);                          // no contact details
  });

  it('shows the price: the rate a night, taxes, the total, what is paid and what is still owed; a company booking says it is billed to the company', async () => {
    const OM = as(T.tenantId, T.ownerUserId, { mfa: true });
    await adminDb.updateTable('property').set({ tax_jurisdiction: 'PTL' }).where('id', '=', pid).execute();
    const acc = await addUser(T.tenantId, 'acc@portal.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
    const c = await call('POST', '/v1/tax/codes', as(T.tenantId, acc, { mfa: true }), { code: 'SST', name: 'Sindh Sales Tax', jurisdiction: 'PTL', version: { rateBp: 1300, appliesTo: ['ROOM'], effectiveFrom: '2026-01-01' } });
    expect(c.statusCode, c.body).toBe(201);
    expect((await call('POST', `/v1/tax/versions/${c.json().version.id}/approve`, OM, { advisorRef: 'T-1', legalBasis: 'Test fixture, not law' })).statusCode).toBe(200);
    const price = async () => (await call('GET', `/v1/guest/booking/${token}`)).json().pricing;
    const p0 = await price();
    expect(p0).toMatchObject({ billedTo: 'GUEST', roomTotal: { amount: '20000.00' }, taxes: [{ name: 'Sindh Sales Tax', ratePercent: 13, amount: { amount: '2600.00' } }], total: { amount: '22600.00' }, paid: { amount: '0.00' }, balance: { amount: '22600.00' }, other: null, checking: null });
    expect(p0.rooms).toEqual([{ ratePlan: 'Best Available (local)', mealPlan: 'ROOM_ONLY', periods: [{ from: '2026-11-05', to: '2026-11-07', nights: 2, rate: { amount: '10000.00', currency: 'PKR' }, amount: { amount: '20000.00', currency: 'PKR' } }], subtotal: { amount: '20000.00', currency: 'PKR' }, discount: null, total: { amount: '20000.00', currency: 'PKR' } }]);
    // an advance in cash lowers what is owed
    expect((await call('POST', `/v1/properties/${pid}/cashier/sessions`, O, { openingFloat: '0' })).statusCode).toBe(201);
    const paid = await call('POST', `/v1/properties/${pid}/reservations/${resId}/payments`, { ...O, 'idempotency-key': 'portal-pay-0001' }, { method: 'CASH', amount: '5000' });
    expect(paid.statusCode, paid.body).toBe(201);
    expect(await price()).toMatchObject({ total: { amount: '22600.00' }, paid: { amount: '5000.00' }, balance: { amount: '17600.00' }, other: null });
    // an advance still needed: only what is missing once the payment is counted; none once it is covered
    await adminDb.updateTable('reservation').set({ deposit_required_minor: '800000', at_risk: true }).where('id', '=', resId).execute();
    expect((await price()).deposit).toMatchObject({ required: { amount: '8000.00' }, outstanding: { amount: '3000.00' }, received: false });
    await adminDb.updateTable('reservation').set({ deposit_required_minor: '400000' }).where('id', '=', resId).execute();
    expect((await price()).deposit).toBeNull();
    await adminDb.updateTable('reservation').set({ deposit_required_minor: '0', at_risk: false }).where('id', '=', resId).execute();
    // a stay billed to a company shows no rates: they are the company's
    const co = (await call('POST', '/v1/companies', O, { name: 'Engro Corp' })).json().id;
    await adminDb.updateTable('reservation').set({ company_id: co }).where('id', '=', resId).execute();
    expect(await price()).toEqual({ billedTo: 'COMPANY', company: 'Engro Corp' });
    await adminDb.updateTable('reservation').set({ company_id: null }).where('id', '=', resId).execute();
  });

  it('shows the room number and floor once a room is allotted', async () => {
    const line = (await call('GET', `/v1/properties/${pid}/reservations/${resId}`, O)).json().lines[0].id;
    const room = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json();
    const id = (room.items ?? room)[0].id;
    expect((await call('PUT' as never, `/v1/properties/${pid}/reservations/${resId}/rooms/${line}/assignment`, O, { roomId: id })).statusCode).toBe(200);
    const b = (await call('GET', `/v1/guest/booking/${token}`)).json();
    expect(b.rooms[0]).toMatchObject({ roomNumber: '101', floor: 'Ground floor' });
  });

  it('refuses a made-up or another hotel’s link without saying which', async () => {
    for (const bad of ['nope', `${'a'.repeat(32)}-${'b'.repeat(32)}`, `${T.tenantId.replace(/-/g, '')}-${'0'.repeat(32)}`, `${U.tenantId.replace(/-/g, '')}-${token.slice(33)}`]) {
      const r = await call('GET', `/v1/guest/booking/${bad}`);
      expect(r.statusCode).toBe(404);
    }
  });

  it('takes airport pick-up and accessibility requests, and staff answer them', async () => {
    const need = await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'AIRPORT_PICKUP', neededOn: '2026-11-05' });
    expect(need.statusCode).toBe(400);                                                       // pick-up needs date and time
    const a = await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'AIRPORT_PICKUP', neededOn: '2026-11-05', neededTime: '09:30', flightNo: 'PK301', passengers: 2 });
    expect(a.statusCode, a.body).toBe(201);
    const b = await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'WHEELCHAIR', note: 'Father uses a wheelchair' });
    expect(b.statusCode).toBe(201);
    expect((await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'OTHER' })).statusCode).toBe(400);
    const open = (await call('GET', `/v1/properties/${pid}/guest-requests`, O)).json().items;
    expect(open.map((x: any) => x.kind).sort()).toEqual(['AIRPORT_PICKUP', 'WHEELCHAIR']);
    expect(open[0]).toMatchObject({ guestName: 'Ali Raza' });
    const box = (await call('GET', `/v1/properties/${pid}/inbox`, O)).json().items.filter((x: any) => x.kind.startsWith('GUEST_REQUEST_'));
    expect(box.map((x: any) => x.kind).sort()).toEqual(['GUEST_REQUEST_AIRPORT_PICKUP', 'GUEST_REQUEST_WHEELCHAIR']);   // a new request shows in the bell
    expect(box[0]).toMatchObject({ level: 'ACTION', guest: 'Ali Raza' });
    const done = await call('PATCH', `/v1/properties/${pid}/guest-requests/${a.json().id}`, O, { status: 'DONE', staffNote: 'Driver Asif, white Corolla' });
    expect(done.statusCode, done.body).toBe(200);
    const page = (await call('GET', `/v1/guest/booking/${token}`)).json();
    expect(page.requests.find((x: any) => x.id === a.json().id)).toMatchObject({ status: 'DONE', staffNote: 'Driver Asif, white Corolla' });
    expect((await call('GET', `/v1/properties/${pid}/inbox`, O)).json().items.filter((x: any) => x.kind.startsWith('GUEST_REQUEST_')).map((x: any) => x.kind)).toEqual(['GUEST_REQUEST_WHEELCHAIR']);   // answered, so it leaves the bell
  });

  it('a request stops asking for action when the booking is cancelled, and comes back if the booking does', async () => {
    const P = `/v1/properties/${pid}`; const bell = async () => (await call('GET', `${P}/inbox`, O)).json().items.filter((x: any) => x.kind.startsWith('GUEST_REQUEST_')).map((x: any) => x.kind).sort();
    const list = async (q = '') => (await call('GET', `${P}/guest-requests${q}`, O)).json().items;
    const pickup = await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'AIRPORT_PICKUP', neededOn: '2026-11-05', neededTime: '11:00' }); expect(pickup.statusCode, pickup.body).toBe(201);
    expect(await bell()).toEqual(['GUEST_REQUEST_AIRPORT_PICKUP', 'GUEST_REQUEST_WHEELCHAIR']); const before = (await list()).length;
    const c = await call('POST', `${P}/reservations/${resId}/cancel`, as(T.tenantId, T.ownerUserId, { mfa: true }), { reason: 'Guest changed plans', waiveFee: true }); expect(c.statusCode, c.body).toBe(200);
    expect(await bell()).toEqual([]); expect(await list()).toEqual([]);                                                  // neither the bell nor the list the desk answers from
    const all = (await list('?status=ALL')).filter((x: any) => x.status === 'NEW'); expect(all).toHaveLength(2); expect(all[0]).toMatchObject({ bookingStatus: 'CANCELLED', needed: false });     // still on record
    const rep = (await call('GET', `${P}/insights/guest-requests?from=2026-11-01&to=2027-06-30`, O)).json(); expect(rep.kpis.find((k: any) => k.key === 'wait').value).toBe(0); expect(rep.rows.filter((x: any) => x.status === 'No longer needed')).toHaveLength(2);
    const back = await call('POST', `${P}/reservations/${resId}/reinstate`, O, { reason: 'Guest is coming after all' }); expect(back.statusCode, back.body).toBe(200);
    expect(await bell()).toEqual(['GUEST_REQUEST_AIRPORT_PICKUP', 'GUEST_REQUEST_WHEELCHAIR']); expect(await list()).toHaveLength(before);
    // once the guest has arrived a pickup is over, while help with a wheelchair is not; after check-out only a drop to the airport can still be ahead
    const status = async (s: string) => { await adminDb.updateTable('reservation_room').set({ status: s } as never).where('reservation_id', '=', resId).execute(); await adminDb.updateTable('reservation').set({ status: s } as never).where('id', '=', resId).execute(); };
    const drop = await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'AIRPORT_DROP', neededOn: '2026-11-07', neededTime: '18:00' }); expect(drop.statusCode, drop.body).toBe(201);
    try {
      await status('CHECKED_IN'); expect(await bell()).toEqual(['GUEST_REQUEST_AIRPORT_DROP', 'GUEST_REQUEST_WHEELCHAIR']);
      await status('CHECKED_OUT'); expect(await bell()).toEqual(['GUEST_REQUEST_AIRPORT_DROP']);
    } finally { await status('CONFIRMED'); }
  });

  it('only staff who may modify bookings answer requests; a link never opens staff routes', async () => {
    const u = await addUser(T.tenantId, 'viewer@portal.test'); await assignRole(T.tenantId, u, 'front_desk_agent', 'PROPERTY', pid);
    expect((await call('GET', `/v1/properties/${pid}/guest-requests`)).statusCode).toBe(401);
    expect((await call('GET', `/v1/properties/${pid}/reservations/${resId}`, { 'x-token': token })).statusCode).toBe(401);
  });

  it('stops after several requests in an hour', async () => {
    let last = 201;
    for (let i = 0; i < 6; i++) last = (await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'EARLY_CHECKIN', note: 'around 10am' })).statusCode;
    expect(last).toBe(409);
  });

  it('closes requests once the booking is cancelled', async () => {
    await adminDb.updateTable('reservation').set({ status: 'CANCELLED' }).where('id', '=', resId).execute();
    const r = await call('POST', `/v1/guest/booking/${token}/requests`, {}, { kind: 'WHEELCHAIR' });
    expect(r.statusCode).toBe(409);
    expect((await call('GET', `/v1/guest/booking/${token}`)).json().booking.canRequest).toBe(false);
  });
});

describe('installing from a guest page', () => {
  it('the booking page installs this booking under the branch\'s name, never the staff app; "all your stays" installs that page', async () => {
    const r = await call('GET', `/v1/guest/booking/${token}/manifest.webmanifest`);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.headers['content-type']).toContain('application/manifest+json');
    expect(r.headers['cache-control']).toBe('no-store'); expect(r.headers['referrer-policy']).toBe('no-referrer'); expect(r.headers['x-content-type-options']).toBe('nosniff');
    const m = r.json();
    const conf = (await adminDb.selectFrom('reservation').select('confirmation_no').where('id', '=', resId).executeTakeFirstOrThrow()).confirmation_no;
    expect(m).toMatchObject({ id: `/b/${token}`, start_url: `/#/b/${token}`, scope: '/', display: 'standalone', name: 'portal P1', short_name: 'portal', description: `Your booking ${conf} at portal P1` });
    expect(m.icons.map((i: { sizes: string }) => i.sizes)).toEqual(['192x192', '512x512', '512x512', 'any']);
    expect(m.id).not.toBe('/'); expect(m.start_url).not.toBe('/');

    // "all your stays" for the business, by its company code
    const a = await call('GET', '/v1/guest-app/b/portal/manifest.webmanifest');
    expect(a.statusCode, a.body).toBe(200); expect(a.headers['content-type']).toContain('application/manifest+json');
    expect(a.json()).toMatchObject({ id: '/my/portal', start_url: '/#/my/portal', name: 'portal', short_name: 'portal', description: 'Your stays with portal' });

    // a made-up or another hotel's link, or an unknown company code: not found
    const fake = `${token.slice(0, 33)}${'0'.repeat(32)}`;
    expect((await call('GET', `/v1/guest/booking/${fake}/manifest.webmanifest`)).statusCode).toBe(404);
    expect((await call('GET', `/v1/guest/booking/${U.tenantId.replace(/-/g, '')}${token.slice(32)}/manifest.webmanifest`)).statusCode).toBe(404);
    expect((await call('GET', '/v1/guest/booking/not-a-link/manifest.webmanifest')).statusCode).toBe(404);
    expect((await call('GET', '/v1/guest-app/b/no-such-hotel/manifest.webmanifest')).statusCode).toBe(404);
  });
});
