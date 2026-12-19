import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

// A change sends only the fields it changes. Every other field must stay as it was, even one that has a default for a new record:
// zod's `.partial()` fills those defaults back in, which reset a rate plan's channels and meal plan when only its extra-bed price was changed.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'patchonly'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); });

async function property() {
  const pid = (await ok(call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `PO${++n}`, name: `Patch only ${n}` }), 201)).id as string;
  const rt = (await ok(call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 }), 201)).id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 102 });
  await ok(call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' }));
  return pid;
}
const row = (table: string, id: string) => adminDb.selectFrom(table as never).selectAll().where('id' as never, '=', id as never).executeTakeFirstOrThrow() as Promise<Record<string, unknown>>;
/** Every column is as it was, except the ones the change was meant to touch and the bookkeeping ones. */
function unchanged(before: Record<string, unknown>, after: Record<string, unknown>, touched: string[]) {
  const skip = new Set([...touched, 'version', 'updated_at', 'updated_by']);
  for (const k of Object.keys(before)) if (!skip.has(k)) expect(after[k], k).toEqual(before[k]);
}

describe('changing one field leaves the others as they were', () => {
  it('a rate plan: changing the extra-bed price keeps its meal plan, guests, channels, stay rules and meal extras', async () => {
    const pid = await property();
    const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
    const plan = (await ok(call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BB', name: 'Bed and breakfast', mealPlan: 'BREAKFAST', residency: 'RESIDENT', channels: ['DIRECT', 'PHONE'],
      minLos: 2, minAdvanceDays: 3, extraAdultMeal: '800', extraChildMeal: '400', sortOrder: 4, ...rules }), 201)).id as string;
    const before = await row('rate_plan', plan);
    await ok(call('PATCH', `/v1/properties/${pid}/rate-plans/${plan}`, O, { extraBed: '2500', version: before.version }));
    const after = await row('rate_plan', plan);
    expect(Number(after.extra_bed_minor)).toBeGreaterThan(0);
    unchanged(before, after, ['extra_bed_minor']);
    expect(after).toMatchObject({ meal_plan: 'BREAKFAST', residency: 'RESIDENT', channels: ['DIRECT', 'PHONE'], min_los: 2 });
  });

  it('a room type: archiving it keeps its children, base occupancy and overbooking limit', async () => {
    const pid = await property();
    const rt = (await ok(call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'FAM', name: 'Family', maxAdults: 3, maxChildren: 2, maxOccupancy: 5, baseOccupancy: 3, defaultOverbookLimit: 1, sortOrder: 6 }), 201)).id as string;
    const before = await row('room_type', rt);
    await ok(call('PATCH', `/v1/properties/${pid}/room-types/${rt}`, O, { status: 'ARCHIVED', version: before.version }));
    const after = await row('room_type', rt);
    expect(after.status).toBe('ARCHIVED');
    unchanged(before, after, ['status']);
  });

  it('a company: a note does not reset its credit limit and terms, and so needs no fresh second factor', async () => {
    const co = (await ok(call('POST', '/v1/companies', OM, { name: `Patch Co ${++n}`, creditLimit: '500000', termsDays: 45 }), 201)).id as string;
    const before = await row('company', co);
    await ok(call('PATCH', `/v1/companies/${co}`, O, { notes: 'Pays on time' }));
    const after = await row('company', co);
    expect(after.notes).toBe('Pays on time');
    unchanged(before, after, ['notes']);
  });

  it('a payment account: a note keeps who owns it', async () => {
    const a = await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: `Personal account ${++n}`, bankName: 'Test Bank', last4: '1234', ownerType: 'PERSONAL', ownerName: 'Test Owner' }), 201);
    const before = await row('payment_account', a.id);
    await ok(call('PATCH', `/v1/payment-accounts/${a.id}`, OM, { note: 'For deposits', version: before.version }));
    const after = await row('payment_account', a.id);
    expect(after.note).toBe('For deposits');
    unchanged(before, after, ['note']);
  });

  it('a compliance rule: a new message keeps its conditions', async () => {
    const r = await ok(call('POST', '/v1/compliance/rules', OM, { name: `Rule ${++n}`, stages: ['BOOKING'], conditions: { nationalities: ['IN'], minNights: 2 }, action: 'WARN', message: 'Please note this guest needs extra care.' }), 201);
    const before = await row('compliance_rule', r.id);
    await ok(call('PATCH', `/v1/compliance/rules/${r.id}`, OM, { message: 'Please check the visa.', version: before.version }));
    const after = await row('compliance_rule', r.id);
    expect(after.message).toBe('Please check the visa.');
    unchanged(before, after, ['message']);
  });

  it('a contractor, a conference room, a dish on the older menu and a supplier keep their trade, buffer, order and payment terms', async () => {
    const pid = await property();
    const v = await ok(call('POST', '/v1/maintenance/vendors', O, { name: `Cool Air ${++n}`, trade: 'AC' }), 201);
    const vb = await row('maintenance_vendor', v.id);
    await ok(call('PATCH', `/v1/maintenance/vendors/${v.id}`, O, { phone: '0300 0000000' }));
    unchanged(vb, await row('maintenance_vendor', v.id), ['phone']);

    const s = await ok(call('POST', `/v1/properties/${pid}/spaces`, O, { name: 'Board room', hourly: '5000', bufferMinutes: 60 }), 201);
    const sb = await row('space', s.id);
    await ok(call('PATCH', `/v1/properties/${pid}/spaces/${s.id}`, O, { name: 'Boardroom', version: sb.version }));
    unchanged(sb, await row('space', s.id), ['name']);

    const d = await ok(call('POST', `/v1/properties/${pid}/fnb/menu`, O, { category: 'Mains', name: `Daal ${++n}`, price: '400', sortOrder: 5 }), 201);
    const db = await row('menu_item', d.id);
    await ok(call('PATCH', `/v1/properties/${pid}/fnb/menu/${d.id}`, O, { price: '450', version: db.version }));
    unchanged(db, await row('menu_item', d.id), ['price_minor']);

    const acc = await addUser(T.tenantId, `accountant${++n}@patchonly.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
    const A = as(T.tenantId, acc);
    const sup = (await ok(call('POST', '/v1/finance/suppliers', A, { name: `Hardware Mart ${++n}`, paymentTermsDays: 7 }), 201)).id as string;
    const pb = await row('supplier', sup);
    await ok(call('PUT', `/v1/finance/suppliers/${sup}`, A, { note: 'Delivers on Mondays' }));
    unchanged(pb, await row('supplier', sup), ['note']);
  });
});
