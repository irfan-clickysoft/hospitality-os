import { createHash } from 'node:crypto';
import { parse as parseQs } from 'node:querystring';
import { Body, Controller, ForbiddenException, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Post, Query, Req, Res, type OnModuleInit } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Kysely } from 'kysely';
import { withTenant, type DB } from '@hos/db';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { Authenticated, Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { DB_APP } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { newToken, parseToken, randomUrlToken } from '../identity/tokens.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { ConnectionsService, SCOPES } from './connections.service.js';
import { mcpUrl } from './mcp.controller.js';
import type { Scope } from './reach.js';

import { baseUrl } from './base-url.js';
export { baseUrl };
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const S256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
class OAuthError extends Error { constructor(readonly error: string, readonly description: string, readonly status = 400) { super(description); } }

/** A redirect address an app may register: https, or plain http to this machine for developer tools; no fragments, no credentials. */
function redirectOk(u: string): boolean {
  try {
    const x = new URL(u);
    if (x.hash || x.username || x.password || u.length > 500) return false;
    return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(x.hostname));
  } catch { return false; }
}
const Register = z.object({
  client_name: z.string().trim().min(1).max(100).default('Voice agent'), redirect_uris: z.array(z.string().max(500)).min(1).max(5),
  grant_types: z.array(z.string()).optional(), response_types: z.array(z.string()).optional(), token_endpoint_auth_method: z.string().optional(), scope: z.string().max(200).optional(),
}).passthrough();
const Approve = z.object({ propertyIds: z.array(z.string().uuid()).min(1).max(50), scopes: z.array(z.enum(SCOPES as [string, ...string[]])).min(1) }).strict();

/**
 * Sign-in for outside apps, as the MCP authorization rules describe (OAuth 2.1): the app registers (no secret: a public client), sends a manager here,
 * the manager signs in to Stay360 and approves which branches it may read, and the app swaps a one-minute code (with its PKCE proof) for tokens.
 */
@Injectable()
export class OAuthService implements OnModuleInit {
  private readonly limiter = new RateLimiter();
  constructor(
    @Inject(DB_APP) private readonly db: Kysely<DB>, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(ConnectionsService) private readonly connections: ConnectionsService,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(AuditService) private readonly audit: AuditService, @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
  ) {}

  /** The token and revoke endpoints take form-encoded bodies (RFC 6749). */
  onModuleInit() {
    const f = this.host.httpAdapter?.getInstance?.() as FastifyInstance | undefined;
    if (f && !f.hasContentTypeParser('application/x-www-form-urlencoded')) f.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => { try { done(null, parseQs(body as string)); } catch (e) { done(e as Error, undefined); } });
  }

  protectedResource() {
    return { resource: mcpUrl(), authorization_servers: [baseUrl()], scopes_supported: SCOPES, bearer_methods_supported: ['header'], resource_name: 'Stay360 guest information' };
  }
  serverMetadata() {
    const b = baseUrl();
    return { issuer: b, authorization_endpoint: `${b}/v1/oauth/authorize`, token_endpoint: `${b}/v1/oauth/token`, registration_endpoint: `${b}/v1/oauth/register`, revocation_endpoint: `${b}/v1/oauth/revoke`,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SCOPES, service_documentation: `${b}/#/help` };
  }

  async register(body: unknown, ip: string) {
    if (!this.limiter.allow(`oauth-reg:${ip}`, 10, 3600_000)) throw new OAuthError('temporarily_unavailable', 'Too many registrations from this address', 429);
    const r = Register.safeParse(body);
    if (!r.success) throw new OAuthError('invalid_client_metadata', 'client_name and redirect_uris are required');
    const i = r.data;
    if (!i.redirect_uris.every(redirectOk)) throw new OAuthError('invalid_redirect_uri', 'Redirect addresses must be https (or http on localhost) without a fragment');
    if (i.token_endpoint_auth_method && i.token_endpoint_auth_method !== 'none') throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported');
    if (i.grant_types && i.grant_types.some((g) => !['authorization_code', 'refresh_token'].includes(g))) throw new OAuthError('invalid_client_metadata', 'Only authorization_code and refresh_token are supported');
    const client_id = `s360c_${randomUrlToken(24)}`;
    await this.db.insertInto('oauth_client').values({ client_id, client_name: i.client_name, redirect_uris: i.redirect_uris }).execute();
    return { client_id, client_name: i.client_name, redirect_uris: i.redirect_uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', client_id_issued_at: Math.floor(Date.now() / 1000) };
  }

  /** Checks the request and parks it for the manager to approve; returns where to send the browser. Errors are shown here, never redirected. */
  async authorize(q: Record<string, string | undefined>): Promise<{ redirect?: string; error?: string; back?: string }> {
    const client = q.client_id ? await this.db.selectFrom('oauth_client').selectAll().where('client_id', '=', q.client_id).executeTakeFirst() : undefined;
    if (!client) return { error: 'This app is not registered.' };
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) return { error: 'The return address does not match what the app registered.' };
    // anyone may register an app with any https address, so a request that fails here is not sent there by itself: the page says what is
    // wrong and offers the way back, for the person to follow if they meant to (an automatic redirect would let this server bounce
    // anyone to any address)
    const back = (error: string, description: string) => { const u = new URL(q.redirect_uri!); u.searchParams.set('error', error); u.searchParams.set('error_description', description); if (q.state) u.searchParams.set('state', q.state); u.searchParams.set('iss', baseUrl()); return { error: description, back: u.toString() }; };
    if (q.response_type !== 'code') return back('unsupported_response_type', 'Only response_type=code');
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? '')) return back('invalid_request', 'PKCE with S256 is required');
    if (q.resource && q.resource.replace(/\/$/, '') !== mcpUrl()) return back('invalid_target', 'This server only issues tokens for its MCP address');
    const asked = (q.scope ?? SCOPES.join(' ')).split(/\s+/).filter(Boolean);
    if (asked.some((s) => !SCOPES.includes(s as Scope))) return back('invalid_scope', `Scopes: ${SCOPES.join(' ')}`);
    if (q.state && q.state.length > 500) return back('invalid_request', 'state is too long');
    const id = randomUrlToken(32);
    await this.db.deleteFrom('oauth_request').where('expires_at', '<', sql<Date>`now() - interval '1 day'`).execute();
    await this.db.insertInto('oauth_request').values({ id, client_id: client.client_id, redirect_uri: q.redirect_uri, state: q.state ?? null, code_challenge: q.code_challenge!, scopes: asked, resource: q.resource ?? null, expires_at: sql`now() + interval '10 minutes'` as never }).execute();
    return { redirect: `${baseUrl()}/#/connect?request=${id}` };
  }

  private async pending(id: string) {
    const r = await this.db.selectFrom('oauth_request as r').innerJoin('oauth_client as c', 'c.client_id', 'r.client_id').select(['r.id', 'r.client_id', 'r.redirect_uri', 'r.state', 'r.code_challenge', 'r.scopes', 'r.expires_at', 'r.used_at', 'c.client_name'])
      .where('r.id', '=', id).executeTakeFirst();
    if (!r || r.used_at || new Date(r.expires_at).getTime() <= Date.now()) throw new NotFoundException({ code: 'REQUEST_EXPIRED', message: 'This connection request has expired or was already answered. Start again from the app.' });
    return r;
  }
  /** What the consent screen shows: which app, where it will send you back, what it asks for. */
  async describe(id: string) {
    const r = await this.pending(id);
    return { clientName: r.client_name, redirectHost: new URL(r.redirect_uri).host, scopes: r.scopes, expiresAt: r.expires_at };
  }

  async approve(userId: string, id: string, i: z.infer<typeof Approve>) {
    const r = await this.pending(id);
    if (i.scopes.some((s) => !r.scopes.includes(s))) throw new ForbiddenException({ code: 'SCOPE_NOT_ASKED', message: 'The app did not ask for that' });
    await this.connections.checkApprover(userId, i.propertyIds);
    await this.res.requireFreshMfa();
    const claimed = await this.db.updateTable('oauth_request').set({ used_at: sql`now()` as never }).where('id', '=', id).where('used_at', 'is', null).returning('id').executeTakeFirst();
    if (!claimed) throw new NotFoundException({ code: 'REQUEST_EXPIRED', message: 'This connection request was already answered.' });
    const code = await this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId;
      const c = await trx.insertInto('integration_connection').values({ tenant_id: t, name: (r.client_name.trim().length >= 2 ? r.client_name.trim() : `App ${r.client_name.trim()}`).slice(0, 80), kind: 'OAUTH', client_id: r.client_id, property_ids: [...new Set(i.propertyIds)], scopes: [...new Set(i.scopes)], approved_by: userId }).returning('id').executeTakeFirstOrThrow();
      const k = newToken(t);
      await trx.insertInto('oauth_code').values({ tenant_id: t, code_hash: k.hash, connection_id: c.id, client_id: r.client_id, redirect_uri: r.redirect_uri, code_challenge: r.code_challenge, expires_at: sql`now() + interval '60 seconds'` as never }).execute();
      await this.audit.record(trx, { action: 'integration.connect', resourceType: 'integration_connection', resourceId: c.id, after: { name: r.client_name, kind: 'OAUTH', branches: i.propertyIds.length, scopes: i.scopes, redirectHost: new URL(r.redirect_uri).host } });
      return k.token;
    });
    const u = new URL(r.redirect_uri); u.searchParams.set('code', code); if (r.state) u.searchParams.set('state', r.state); u.searchParams.set('iss', baseUrl());
    return { redirect: u.toString() };
  }
  async deny(id: string) {
    const r = await this.pending(id);
    await this.db.updateTable('oauth_request').set({ used_at: sql`now()` as never }).where('id', '=', id).execute();
    const u = new URL(r.redirect_uri); u.searchParams.set('error', 'access_denied'); if (r.state) u.searchParams.set('state', r.state); u.searchParams.set('iss', baseUrl());
    return { redirect: u.toString() };
  }

  revoke(token: string | undefined) { return this.connections.revokeToken(token); }

  async token(body: Record<string, unknown>, ip: string) {
    if (!this.limiter.allow(`oauth-token:${ip}`, 60, 60_000)) throw new OAuthError('temporarily_unavailable', 'Too many requests', 429);
    const s = (k: string) => (typeof body[k] === 'string' ? (body[k] as string) : undefined);
    const clientId = s('client_id');
    if (!clientId) throw new OAuthError('invalid_client', 'client_id is required', 401);
    if (s('grant_type') === 'refresh_token') {
      const out = await this.connections.refresh(s('refresh_token') ?? '', clientId);
      if (!out) throw new OAuthError('invalid_grant', 'The refresh token is not valid');
      return out;
    }
    if (s('grant_type') !== 'authorization_code') throw new OAuthError('unsupported_grant_type', 'authorization_code or refresh_token');
    const parsed = parseToken(s('code'));
    const verifier = s('code_verifier');
    if (!parsed || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new OAuthError('invalid_grant', 'code and code_verifier are required');
    if (s('resource') && s('resource')!.replace(/\/$/, '') !== mcpUrl()) throw new OAuthError('invalid_target', 'Tokens are only for the MCP address');
    const out = await withTenant(this.db, parsed.tenantId, async (trx) => {
      const c = await trx.selectFrom('oauth_code').selectAll().where('code_hash', '=', parsed.hash).forUpdate().executeTakeFirst();
      if (!c) throw new OAuthError('invalid_grant', 'Unknown code');
      if (c.used_at) {       // a code used twice: whoever holds it should not have it; cut the connection's tokens
        await trx.updateTable('integration_token').set({ revoked_at: sql`now()` as never }).where('connection_id', '=', c.connection_id).where('revoked_at', 'is', null).execute();
        await runWithTenant({ tenantId: parsed.tenantId }, () => this.audit.record(trx, { action: 'integration.code_reuse', resourceType: 'integration_connection', resourceId: c.connection_id, reasonCode: 'TOKEN_REUSE' }));
        return 'REUSED' as const;      // refused below, once the tokens are cut: refusing in here would roll the cut back
      }
      if (new Date(c.expires_at).getTime() <= Date.now()) throw new OAuthError('invalid_grant', 'The code has expired');
      if (c.client_id !== clientId || c.redirect_uri !== s('redirect_uri')) throw new OAuthError('invalid_grant', 'The code was issued to another app or return address');
      if (S256(verifier) !== c.code_challenge) throw new OAuthError('invalid_grant', 'PKCE check failed');
      await trx.updateTable('oauth_code').set({ used_at: sql`now()` as never }).where('id', '=', c.id).execute();
      const scopes = (await trx.selectFrom('integration_connection').select('scopes').where('id', '=', c.connection_id).executeTakeFirstOrThrow()).scopes;
      await this.db.updateTable('oauth_client').set({ last_used_at: sql`now()` as never }).where('client_id', '=', clientId).execute();
      return { ...(await this.connections.issueTokens(trx, parsed.tenantId, c.connection_id)), scope: scopes.join(' ') };
    });
    if (out === 'REUSED') throw new OAuthError('invalid_grant', 'The code was already used');
    return out;
  }
}

const send = (reply: FastifyReply, fn: () => Promise<unknown>, okStatus = 200) => fn()
  .then((b) => reply.code(okStatus).header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send(b))
  .catch((e) => { if (e instanceof OAuthError) return reply.code(e.status).header('Cache-Control', 'no-store').send({ error: e.error, error_description: e.description }); throw e; });

/** Discovery documents, at the standard addresses (the routing must send /.well-known/oauth-* to the API). */
@Controller('.well-known')
export class WellKnownController {
  constructor(@Inject(OAuthService) private readonly svc: OAuthService) {}
  @Public() @Get('oauth-protected-resource/v1/mcp') pr1() { return this.svc.protectedResource(); }
  @Public() @Get('oauth-protected-resource') pr2() { return this.svc.protectedResource(); }
  @Public() @Get('oauth-authorization-server') as1() { return this.svc.serverMetadata(); }
}

@Controller('v1/oauth')
export class OAuthController {
  constructor(@Inject(OAuthService) private readonly svc: OAuthService) {}
  /** The same documents under /v1, for installations whose routing sends only /v1 to the API. */
  @Public() @Get('.well-known/oauth-authorization-server') meta() { return this.svc.serverMetadata(); }
  @Public() @Get('.well-known/openid-configuration') meta2() { return this.svc.serverMetadata(); }

  @Public() @Post('register')
  register(@Req() req: FastifyRequest, @Res() reply: FastifyReply) { return send(reply, () => this.svc.register(req.body, req.ip), 201); }

  @Public() @Get('authorize')
  async authorize(@Query() q: Record<string, string>, @Res() reply: FastifyReply) {
    const r = await this.svc.authorize(q);
    if (r.redirect) return reply.redirect(r.redirect, 302);
    return reply.code(400).header('content-type', 'text/html; charset=utf-8').header('Cache-Control', 'no-store')
      .send(`<!doctype html><meta charset="utf-8"><title>Stay360</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>This connection cannot continue</h1><p>${esc(r.error ?? '')}</p>${
        r.back ? `<p>If you were connecting an app, you can tell it so: <a href="${esc(r.back)}" rel="noreferrer">go back to ${esc(new URL(r.back).host)}</a>.</p>` : '<p>Start again from the app you were connecting.</p>'}</body>`);
  }

  @Public() @Post('token')
  token(@Req() req: FastifyRequest, @Res() reply: FastifyReply) { return send(reply, () => this.svc.token((req.body ?? {}) as Record<string, unknown>, req.ip)); }

  @Public() @Post('revoke') @HttpCode(200)
  async revoke(@Req() req: FastifyRequest) { const b = (req.body ?? {}) as Record<string, unknown>; await this.svc.revoke(typeof b.token === 'string' ? b.token : undefined); return {}; }

  /** The consent screen (Stay360 staff app) reads and answers a parked request. */
  @Get('requests/:id') @Authenticated()
  describe(@Param('id') id: string) { return this.svc.describe(String(id).slice(0, 80)); }
  @Post('requests/:id/approve') @RequirePermission('integration.manage', { anyScope: true }) @HttpCode(200)
  approve(@Param('id') id: string, @Body() b: unknown) { return this.svc.approve(currentTenant().actorId!, String(id).slice(0, 80), parse(Approve, b)); }
  @Post('requests/:id/deny') @Authenticated() @HttpCode(200)
  deny(@Param('id') id: string) { return this.svc.deny(String(id).slice(0, 80)); }
}
