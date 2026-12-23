import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { ROLE_TEMPLATES } from '@hos/auth';
import { REGISTRY } from '../src/insights/insights.service.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

/** The desk and the till work on the guest in front of them: no reports and no companies, through the menu or otherwise. Everyone who had the reporting centre before still has it. */
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>; let pid = ''; let n = 0;
const call = (method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const u = (tail: string) => `/v1/properties/${pid}/${tail}`;
const holding = async (...roles: string[]) => { const id = await addUser(T.tenantId, `r${++n}@rights.test`); for (const r of roles) await assignRole(T.tenantId, id, r, 'PROPERTY', pid); return { id, h: as(T.tenantId, id, { mfa: true }) }; };
const reports = async (h: Record<string, string>) => { const r = await call('GET', u('insights'), h); expect(r.statusCode, r.body).toBe(200); return (r.json().items as Array<{ id: string }>).map((x) => x.id); };
const status = async (url: string, h: Record<string, string>) => (await call('GET', url, h)).statusCode;

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'rights'); O = as(T.tenantId, T.ownerUserId, { mfa: true }); pid = T.propertyIds[0]!; });
afterAll(async () => { await app.close(); });

describe('the front desk and the cashier', () => {
  it('have no reports: none listed, none opened by its address, no downloads, and no scheduled copies', async () => {
    const every = await reports(O); expect(every.length).toBeGreaterThan(50);
    for (const roles of [['front_desk_agent'], ['cashier'], ['front_desk_agent', 'cashier']]) {
      const p = await holding(...roles);
      expect(await reports(p.h), roles.join('+')).toEqual([]);
      const opened: string[] = []; for (const id of every) if ((await call('GET', u(`insights/${id}`), p.h)).statusCode !== 403) opened.push(id);
      expect(opened, roles.join('+')).toEqual([]);
      for (const url of [u('reports/in-house'), u('reports/payments'), u('budgets?year=2026'), u('night-audit/reports'), u('insights/snapshots'), u('insights/schedules'), '/v1/reports/ar-aging']) expect(await status(url, p.h), `${roles.join('+')} ${url}`).toBe(403);
      await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', p.id).execute();
      const people = (await call('GET', u(`insights/schedule-people?report=${every[0]}`), O)).json().items as Array<{ id: string; canOpen: boolean }>;
      expect(people.find((x) => x.id === p.id)!.canOpen).toBe(false);                                   // so nobody can put them on a schedule either
    }
  });

  it('see no companies: not the list, not one of them, not what they owe, not the rates proposed to them', async () => {
    const c = await call('POST', '/v1/companies', O, { name: 'Quiet Client Ltd', creditLimit: '100000' }); expect(c.statusCode, c.body).toBe(201); const id = c.json().id as string;
    const agreed = await holding('central_bookings_manager');
    for (const role of ['front_desk_agent', 'cashier']) {
      const p = await holding(role);
      for (const url of ['/v1/companies', '/v1/companies?q=quiet', `/v1/companies/${id}`, `/v1/companies/${id}/items`, `/v1/companies/${id}/statement`, '/v1/ar/aging', '/v1/ar/receipts', u('rate-proposals')]) {
        const r = await call('GET', url, p.h); expect(r.statusCode, `${role} ${url} ${r.body}`).toBe(403); expect(r.body).not.toContain('Quiet');
      }
    }
    expect(await status(`/v1/companies/${id}`, agreed.h)).toBe(200);
  });

  it('keep the work of the desk', async () => {
    const desk = await holding('front_desk_agent');
    for (const url of [u('today'), u('reservations'), u('rooms'), u('quotations'), u('spaces'), '/v1/guests/search?q=ali']) expect(await status(url, desk.h), url).toBeLessThan(400);
  });
});

describe('everyone else', () => {
  it('still has the reports they had, also a person who is at the desk and closes the day', async () => {
    const rights = (key: string) => ROLE_TEMPLATES.find((r) => r.key === key)!.permissions;
    const theirs = (keys: string[]) => REGISTRY.filter((d) => d.permissions.some((p) => keys.some((k) => rights(k).includes(p)))).map((d) => d.id);
    for (const roles of [['group_owner'], ['general_manager'], ['group_gm'], ['property_admin'], ['accountant'], ['branch_accountant'], ['branch_finance_manager'], ['read_only'], ['night_auditor'], ['central_bookings_manager'], ['reservation_agent'],
      ['housekeeping_supervisor'], ['housekeeper'], ['maintenance_technician'], ['front_desk_agent', 'night_auditor']]) {
      const got = await reports((await holding(...roles)).h); expect(got.length, roles.join('+')).toBeGreaterThan(0); expect(got, roles.join('+')).toEqual(theirs(roles));
    }
  });
});
