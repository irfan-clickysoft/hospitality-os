import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
async function person(role: string, scopeType: 'TENANT' | 'PROPERTY' = 'TENANT', scopeId: string | null = null) {
  const id = await addUser(T.tenantId, `${role}${++n}@fb.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', id).execute(); await assignRole(T.tenantId, id, role, scopeType, scopeId); return { id, h: as(T.tenantId, id) };
}
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'fb'); O = as(T.tenantId, T.ownerUserId); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', T.ownerUserId).execute(); });
afterAll(async () => { await app.close(); });

describe('feedback and issue reports', () => {
  it('goes from sent to acknowledged, in progress, fixed and confirmed by the person who reported it', async () => {
    const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `FB${++n}`, name: `Feedback ${n}` })).json().id as string;
    const desk = await person('front_desk_agent', 'PROPERTY', pid); const other = await person('front_desk_agent', 'PROPERTY', pid);
    const made = await ok(call('POST', '/v1/feedback', desk.h, { kind: 'BUG', title: 'Receipt will not print', details: 'On the check-out screen the receipt button does nothing', severity: 'HIGH', page: '/reservations/abc/check-out', propertyId: pid, context: { language: 'en', browser: 'Chrome' } }), 201);
    expect(made).toMatchObject({ number: expect.stringMatching(/^FB-\d{4}$/), status: 'NEW' });
    // a reporter sees their own, not other people's, and cannot see the team's list
    expect((await ok(call('GET', '/v1/feedback', desk.h))).items).toHaveLength(1);
    expect((await ok(call('GET', '/v1/feedback', other.h))).items).toHaveLength(0);
    await code(call('GET', '/v1/feedback?view=all', desk.h), 403, 'PERMISSION_DENIED');
    await code(call('GET', `/v1/feedback/${made.id}`, other.h), 404, 'NOT_FOUND');
    await code(call('POST', `/v1/feedback/${made.id}/status`, desk.h, { status: 'ACKNOWLEDGED' }), 403, 'PERMISSION_DENIED');
    // it waits for the team in their bell, most urgent first
    const bell = (await ok(call('GET', `/v1/properties/${pid}/inbox`, O))).items.filter((x: any) => x.kind === 'FEEDBACK_NEW'); expect(bell).toHaveLength(1);
    const all = await ok(call('GET', '/v1/feedback?view=open', O)); expect(all.items[0]).toMatchObject({ id: made.id, severity: 'HIGH', reporter: expect.any(String) }); expect(all.counts.NEW).toBe(1);
    // the team asks a question, with a private note the reporter never sees
    await ok(call('POST', `/v1/feedback/${made.id}/comments`, O, { body: 'Internal: looks like the printer driver', internal: true }));
    await code(call('POST', `/v1/feedback/${made.id}/comments`, desk.h, { body: 'sneaky', internal: true }), 403, 'PERMISSION_DENIED');
    await code(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'NEEDS_INFO' }), 422, 'FEEDBACK_NOTE_REQUIRED');
    let d = await ok(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'NEEDS_INFO', note: 'Which printer is it?' })); expect(d.status).toBe('NEEDS_INFO');
    expect((await ok(call('GET', `/v1/properties/${pid}/inbox`, desk.h))).items.some((x: any) => x.kind === 'FEEDBACK_NEEDS_INFO')).toBe(true);
    d = await ok(call('GET', `/v1/feedback/${made.id}`, desk.h)); expect(d.events.some((e: any) => e.internal)).toBe(false); expect(d.events.map((e: any) => e.body)).toContain('Which printer is it?'); expect(d.context).toBeUndefined();
    // answering puts it back with the team
    d = await ok(call('POST', `/v1/feedback/${made.id}/comments`, desk.h, { body: 'The Epson at the front desk' })); expect(d.status).toBe('ACKNOWLEDGED');
    // steps that make no sense are refused; fixing needs a note; closing is the reporter's confirmation
    await code(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'CLOSED' }), 409, 'FEEDBACK_STEP_NOT_ALLOWED');
    await code(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'FIXED' }), 422, 'FEEDBACK_NOTE_REQUIRED');
    d = await ok(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'IN_PROGRESS' })); expect(d.assignee).toBeTruthy();
    d = await ok(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'FIXED', note: 'Printer driver reinstalled; print again' })); expect(d).toMatchObject({ status: 'FIXED', resolution: 'Printer driver reinstalled; print again' });
    expect((await ok(call('GET', `/v1/properties/${pid}/inbox`, desk.h))).items.some((x: any) => x.kind === 'FEEDBACK_FIXED')).toBe(true);
    await code(call('POST', `/v1/feedback/${made.id}/confirm`, other.h), 404, 'NOT_FOUND');
    // it did not work: reopened, then fixed again and confirmed
    d = await ok(call('POST', `/v1/feedback/${made.id}/reopen`, desk.h, { note: 'Still not printing' })); expect(d.status).toBe('REOPENED');
    expect((await ok(call('GET', `/v1/properties/${pid}/inbox`, O))).items.some((x: any) => x.kind === 'FEEDBACK_NEW')).toBe(true);
    await ok(call('POST', `/v1/feedback/${made.id}/status`, O, { status: 'FIXED', note: 'Replaced the cable' }));
    d = await ok(call('POST', `/v1/feedback/${made.id}/confirm`, desk.h)); expect(d).toMatchObject({ status: 'CLOSED', canComment: false });
    await code(call('POST', `/v1/feedback/${made.id}/comments`, desk.h, { body: 'thanks' }), 409, 'FEEDBACK_CLOSED');
    expect(d.events.filter((e: any) => e.kind === 'STATUS').map((e: any) => e.to)).toEqual(['NEEDS_INFO', 'ACKNOWLEDGED', 'IN_PROGRESS', 'FIXED', 'REOPENED', 'FIXED', 'CLOSED']);
  });

  it('marks a repeat as a duplicate, can be assigned, and stops floods', async () => {
    const a = await ok(call('POST', '/v1/feedback', O, { kind: 'IDEA', title: 'Add a dark mode', details: 'Easier on the eyes at night' }), 201);
    const b = await ok(call('POST', '/v1/feedback', O, { kind: 'IDEA', title: 'Dark theme please', details: 'Same idea again' }), 201);
    await code(call('POST', `/v1/feedback/${b.id}/status`, O, { status: 'DUPLICATE' }), 422, 'FEEDBACK_DUPLICATE_OF');
    expect((await ok(call('POST', `/v1/feedback/${b.id}/status`, O, { status: 'DUPLICATE', duplicateOf: a.id }))).duplicateOf).toBe(a.id);
    const team = await ok(call('GET', '/v1/feedback/team', O)); expect(team.items.length).toBeGreaterThan(0);
    expect((await ok(call('POST', `/v1/feedback/${a.id}/assign`, O, { userId: team.items[0].id }))).assigneeId).toBe(team.items[0].id);
    const spam = await person('front_desk_agent'); let last = 201;
    for (let i = 0; i < 13; i++) last = (await call('POST', '/v1/feedback', spam.h, { kind: 'BUG', title: `Problem ${i}`, details: 'something odd' })).statusCode;
    expect(last).toBe(429);
  });
});
