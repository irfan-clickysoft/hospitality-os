import { ForbiddenException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { withTenant, type DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { DB_APP } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { newToken, parseToken } from '../identity/tokens.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import type { Reach, Scope } from './reach.js';

const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
export const SCOPES: Scope[] = ['guest_info.read', 'callback.write'];

/**
 * Outside apps connected to the business. A connection is approved by a person who may manage integrations at every branch it covers;
 * it reads only what its scopes allow at those branches. Keys and tokens are kept only as hashes and shown once.
 */
@Injectable()
export class ConnectionsService {
  constructor(
    @Inject(DB_APP) private readonly db: Kysely<DB>, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditService) private readonly audit: AuditService, @Inject(ReservationsService) private readonly res: ReservationsService,
  ) {}

  /** A bearer key or access token → what it may reach; null when unknown, expired, revoked, or its connection was disconnected. Also counts the call. */
  async resolve(token: string | undefined): Promise<Reach | null> {
    const parsed = parseToken(token);
    if (!parsed) return null;
    return withTenant(this.db, parsed.tenantId, async (trx) => {
      const row = await trx.selectFrom('integration_token as t').innerJoin('integration_connection as c', (j) => j.onRef('c.tenant_id', '=', 't.tenant_id').onRef('c.id', '=', 't.connection_id'))
        .select(['c.id', 'c.approved_by', 'c.property_ids', 'c.scopes', 't.kind', 't.expires_at']).where('t.token_hash', '=', parsed.hash).where('t.revoked_at', 'is', null).where('c.revoked_at', 'is', null)
        .where('t.kind', 'in', ['KEY', 'ACCESS']).executeTakeFirst();
      if (!row || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) return null;
      // the person who approved it must still be active; a connection does not outlive its approver's access
      const u = await trx.selectFrom('staff_user').select('status').where('id', '=', row.approved_by).executeTakeFirst();
      if (u?.status !== 'ACTIVE') return null;
      await trx.updateTable('integration_connection').set({ last_used_at: sql`now()` as never, calls: sql`calls + 1` as never }).where('id', '=', row.id).execute();
      return { tenantId: parsed.tenantId, connectionId: row.id, approverId: row.approved_by, propertyIds: row.property_ids, scopes: row.scopes };
    });
  }

  /** The approver must hold integration.manage at every branch the connection covers. */
  async checkApprover(userId: string, propertyIds: string[]) {
    for (const pid of propertyIds) {
      const d = await this.authz.check(userId, { permission: 'integration.manage', scope: { propertyId: pid } });
      if (d.effect !== 'ALLOW') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'You may not connect apps for one of these branches' });
    }
  }

  /** A connection key for an app that sends a fixed header (Authorization: Bearer <key>). Shown once. */
  async createKey(userId: string, i: { name: string; propertyIds: string[]; scopes: Scope[] }) {
    await this.checkApprover(userId, i.propertyIds);
    await this.res.requireFreshMfa();
    return this.tdb.tx(async (trx) => {
      const live = await trx.selectFrom('property').select('id').where('id', 'in', i.propertyIds).execute();
      if (live.length !== new Set(i.propertyIds).size) throw fail(422, 'REFERENCE_INVALID', 'One of the branches was not found');
      const c = await trx.insertInto('integration_connection').values({ tenant_id: currentTenant().tenantId, name: i.name.trim(), kind: 'KEY', property_ids: [...new Set(i.propertyIds)], scopes: [...new Set(i.scopes)], approved_by: userId }).returning(['id']).executeTakeFirstOrThrow();
      const { token, hash } = newToken(currentTenant().tenantId);
      await trx.insertInto('integration_token').values({ tenant_id: currentTenant().tenantId, connection_id: c.id, kind: 'KEY', token_hash: hash }).execute();
      await this.audit.record(trx, { action: 'integration.connect', resourceType: 'integration_connection', resourceId: c.id, after: { name: i.name, kind: 'KEY', branches: i.propertyIds.length, scopes: i.scopes } });
      return { id: c.id, key: token };
    });
  }

  async list() {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('integration_connection as c').leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'c.approved_by').onRef('u.tenant_id', '=', 'c.tenant_id'))
        .select(['c.id', 'c.name', 'c.kind', 'c.property_ids', 'c.scopes', 'c.created_at', 'c.revoked_at', 'c.last_used_at', 'c.calls', 'u.full_name as approvedBy']).orderBy('c.created_at', 'desc').execute();
      const week = await sql<{ connection_id: string; n: number; failed: number }>`SELECT connection_id, count(*)::int AS n, count(*) FILTER (WHERE NOT ok)::int AS failed FROM integration_call
        WHERE tenant_id = ${currentTenant().tenantId} AND at > now() - interval '7 days' GROUP BY connection_id`.execute(trx);
      return { items: rows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, propertyIds: r.property_ids, scopes: r.scopes, approvedBy: r.approvedBy, createdAt: r.created_at, revokedAt: r.revoked_at, lastUsedAt: r.last_used_at, calls: r.calls,
        lastWeek: week.rows.find((w) => w.connection_id === r.id) ?? { n: 0, failed: 0 } })) };
    });
  }

  async revoke(userId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('integration_connection').select(['id', 'name', 'property_ids', 'revoked_at']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!c) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Connection not found' });
      await this.checkApprover(userId, c.property_ids);
      if (!c.revoked_at) {
        await trx.updateTable('integration_connection').set({ revoked_at: sql`now()` as never, revoked_by: userId }).where('id', '=', id).execute();
        await trx.updateTable('integration_token').set({ revoked_at: sql`now()` as never }).where('connection_id', '=', id).where('revoked_at', 'is', null).execute();
        await this.audit.record(trx, { action: 'integration.disconnect', resourceType: 'integration_connection', resourceId: id, after: { name: c.name } });
      }
      return { disconnected: true };
    });
  }

  /** An access token (1 hour) and a refresh token (30 days) for a connection made by login. A refresh token is used once; the next pair keeps the same family. */
  async issueTokens(trx: Transaction<DB>, tenantId: string, connectionId: string, family: string = randomUUID()) {
    const access = newToken(tenantId), refresh = newToken(tenantId);
    await trx.insertInto('integration_token').values([
      { tenant_id: tenantId, connection_id: connectionId, kind: 'ACCESS', token_hash: access.hash, family, expires_at: sql`now() + interval '1 hour'` as never },
      { tenant_id: tenantId, connection_id: connectionId, kind: 'REFRESH', token_hash: refresh.hash, family, expires_at: sql`now() + interval '30 days'` as never },
    ]).execute();
    return { access_token: access.token, token_type: 'Bearer' as const, expires_in: 3600, refresh_token: refresh.token };
  }

  /** Swap a refresh token for a new pair. A refresh token presented twice means it was copied: the whole family is cut off. */
  async refresh(token: string, clientId: string) {
    const parsed = parseToken(token);
    if (!parsed) return null;
    return withTenant(this.db, parsed.tenantId, async (trx) => {
      const row = await trx.selectFrom('integration_token as t').innerJoin('integration_connection as c', (j) => j.onRef('c.tenant_id', '=', 't.tenant_id').onRef('c.id', '=', 't.connection_id'))
        .select(['t.id', 't.family', 't.used_at', 't.revoked_at', 't.expires_at', 'c.id as connectionId', 'c.client_id', 'c.revoked_at as connRevoked', 'c.scopes']).where('t.token_hash', '=', parsed.hash).where('t.kind', '=', 'REFRESH').forUpdate().executeTakeFirst();
      if (!row || row.client_id !== clientId) return null;
      if (row.used_at || row.revoked_at) {
        await trx.updateTable('integration_token').set({ revoked_at: sql`now()` as never }).where('family', '=', row.family).where('revoked_at', 'is', null).execute();
        await runWithTenant({ tenantId: parsed.tenantId }, () => this.audit.record(trx, { action: 'integration.refresh_reuse', resourceType: 'integration_connection', resourceId: row.connectionId, reasonCode: 'TOKEN_REUSE' }));
        return null;
      }
      if (row.connRevoked || (row.expires_at && new Date(row.expires_at).getTime() <= Date.now())) return null;
      await trx.updateTable('integration_token').set({ used_at: sql`now()` as never }).where('id', '=', row.id).execute();
      return { ...(await this.issueTokens(trx, parsed.tenantId, row.connectionId, row.family ?? undefined)), scope: row.scopes.join(' ') };
    });
  }

  /** RFC 7009: revoke a token the app holds (a refresh token takes its family with it). Unknown tokens are not an error. */
  async revokeToken(token: string | undefined) {
    const parsed = parseToken(token);
    if (!parsed) return;
    await withTenant(this.db, parsed.tenantId, async (trx) => {
      const row = await trx.selectFrom('integration_token').select(['id', 'family', 'kind']).where('token_hash', '=', parsed.hash).executeTakeFirst();
      if (!row || row.kind === 'KEY') return;
      let q = trx.updateTable('integration_token').set({ revoked_at: sql`now()` as never }).where('revoked_at', 'is', null);
      q = row.kind === 'REFRESH' && row.family ? q.where('family', '=', row.family) : q.where('id', '=', row.id);
      await q.execute();
    });
  }

  /** One row per tool call: which app, which tool, which branch, whether it worked and how long it took. Never what was asked. */
  async logCall(reach: Reach, tool: string, propertyId: string | null, ok: boolean, ms: number) {
    await this.tdb.tx((trx) => trx.insertInto('integration_call').values({ tenant_id: reach.tenantId, connection_id: reach.connectionId, tool, property_id: propertyId, ok, ms: Math.min(ms, 600_000) }).execute());
  }
}
