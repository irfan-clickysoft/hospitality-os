import 'reflect-metadata';
import type { IncomingMessage } from 'node:http';
import { Controller, Get } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { trustProxy } from '../src/proxy.js';
import type { Kysely } from 'kysely';
import { createDb, type DB } from '@hos/db';
import { AppModule } from '../src/app.module.js';
import { DB_ADMIN } from '../src/db/db.module.js';
import { ProvisioningService } from '../src/provisioning/provisioning.service.js';
import { CLOCK } from '../src/common/clock.js';
import { PRINCIPAL_RESOLVER, type PrincipalResolver } from '../src/tenancy/principal.js';
import { URLS } from './env.js';

/** Test clock: follows real time until `set()` freezes it at an exact instant (cancellation windows, option expiry, deposit deadlines). */
export const testClock = { fixed: null as number | null, now() { return this.fixed ?? Date.now(); }, set(ms: number) { this.fixed = ms; }, reset() { this.fixed = null; } };
/** Report dates around the real day, in the hotel's zone: cancellations, room moves and cases are stamped with the real time, which the test clock does not move. */
export const aroundNow = (tz = 'Asia/Karachi') => { const day = (ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)); return `from=${day(Date.now() - 86_400_000)}&to=${day(Date.now() + 86_400_000)}`; };

/** TEST-ONLY principal resolver: trusts headers. Production uses the identity module; this never ships. */
class HeaderPrincipalResolver implements PrincipalResolver {
  async resolve(req: IncomingMessage) {
    const t = req.headers['x-test-tenant'], u = req.headers['x-test-user'];
    if (typeof t !== 'string' || typeof u !== 'string') return null;
    // x-test-mfa: 1 simulates a session whose second factor was verified just now (for sensitive-permission tests).
    return { tenantId: t, userId: u, sessionState: 'ACTIVE' as const, mfaVerifiedAt: req.headers['x-test-mfa'] === '1' ? new Date(testClock.now()) : null };
  }
}

/** A route that forgot its permission metadata: the guard must refuse it. */
@Controller('test-unprotected')
export class UnprotectedController { @Get() get() { return { leaked: true }; } }

/** `realAuth: true` exercises the real session/cookie resolver; default uses a header-based stand-in for authorization-only tests. */
export async function createTestApp(opts: { realAuth?: boolean; trustProxy?: boolean | number | string } = {}): Promise<NestFastifyApplication> {
  let builder = Test.createTestingModule({ imports: [AppModule, DiscoveryModule], controllers: [UnprotectedController] });
  if (!opts.realAuth) builder = builder.overrideProvider(PRINCIPAL_RESOLVER).useClass(HeaderPrincipalResolver);
  const mod = await builder.overrideProvider(CLOCK).useValue(testClock).compile();
  const app = mod.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ trustProxy: opts.trustProxy ?? trustProxy() }));   // whose X-Forwarded-For to believe: as on the live system, unless a test says
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

export const adminDb: Kysely<DB> = createDb(URLS.admin, 4);
export const appDb: Kysely<DB> = createDb(URLS.app, 4);

export async function provision(app: NestFastifyApplication, slug: string) {
  const prov = app.get(ProvisioningService);
  const t = await prov.createTenant({ name: slug, slug, ownerEmail: `owner@${slug}.test`, ownerName: `${slug} owner` });
  const props = [];
  for (const code of ['P1', 'P2']) {
    props.push((await adminDb.insertInto('property').values({
      tenant_id: t.tenantId, legal_entity_id: t.legalEntityId, code, name: `${slug} ${code}`, business_date: '2026-10-20', brand_id: null,
    }).returning('id').executeTakeFirstOrThrow()).id);
  }
  return { ...t, propertyIds: props as [string, string] };
}

export async function addUser(tenantId: string, email: string) {
  return (await adminDb.insertInto('staff_user').values({ tenant_id: tenantId, email, full_name: email, password_hash: null }).returning('id').executeTakeFirstOrThrow()).id;
}

export async function assignRole(tenantId: string, userId: string, roleKey: string, scopeType: 'TENANT' | 'PROPERTY', scopeId: string | null, extra: { validTo?: Date; limits?: object } = {}) {
  const role = await adminDb.selectFrom('role').select('id').where('tenant_id', '=', tenantId).where('key', '=', roleKey).executeTakeFirstOrThrow();
  await adminDb.insertInto('role_assignment').values({
    tenant_id: tenantId, user_id: userId, role_id: role.id, scope_type: scopeType, scope_id: scopeId,
    valid_to: extra.validTo ?? null, limits: JSON.stringify(extra.limits ?? {}),
  }).execute();
}

export const as = (tenantId: string, userId: string, o: { mfa?: boolean } = {}) => ({ 'x-test-tenant': tenantId, 'x-test-user': userId, ...(o.mfa ? { 'x-test-mfa': '1' } : {}) });

const rateApprovers = new Map<string, string>();
/** Seasons, date prices and restrictions wait for a second manager. This approves the proposal in `res` as a property General Manager, so the change goes live. */
export async function approveRate(app: NestFastifyApplication, tenantId: string, propertyId: string, res: { json: () => any }, who?: string) {
  const changeId = res.json().change.id as string; const k = `${tenantId}:${propertyId}`;
  let uid = who ?? rateApprovers.get(k);
  if (!uid) { uid = await addUser(tenantId, `rate-approver-${rateApprovers.size}-${Date.now()}@test.local`); await assignRole(tenantId, uid, 'general_manager', 'PROPERTY', propertyId); rateApprovers.set(k, uid); }
  return app.inject({ method: 'POST', url: `/v1/properties/${propertyId}/rate-changes/${changeId}/decision`, headers: as(tenantId, uid), payload: { approve: true } });
}
