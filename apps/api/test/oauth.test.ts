import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

process.env.MCP_ENABLED = '1'; process.env.PUBLIC_BASE_URL = 'https://stay360.example';
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const post = (url: string, body: Record<string, string>) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: form(body) });
const mcp = (token: string, method = 'tools/list', params: object = {}) => app.inject({ method: 'POST', url: '/v1/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, payload: { jsonrpc: '2.0', id: 1, method, params } });
const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'oauth'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' } as never).where('id', '=', T.ownerUserId).execute();
  await adminDb.updateTable('property').set({ status: 'LIVE' } as never).where('id', 'in', T.propertyIds).execute(); });
afterAll(async () => { await app.close(); });

describe('connecting an app by login (MCP authorization)', () => {
  it('discovery, registration, a manager approves, the code becomes tokens that open the MCP server, refresh rotates, a copied refresh token cuts the family off', async () => {
    // the 401 points to the discovery documents, which point to the endpoints
    const anon = await app.inject({ method: 'POST', url: '/v1/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(anon.headers['www-authenticate']).toContain('https://stay360.example/.well-known/oauth-protected-resource/v1/mcp');
    const pr = (await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/v1/mcp' })).json();
    expect(pr).toMatchObject({ resource: 'https://stay360.example/v1/mcp', authorization_servers: ['https://stay360.example'] });
    const meta = (await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).json();
    expect(meta).toMatchObject({ issuer: 'https://stay360.example', code_challenge_methods_supported: ['S256'], token_endpoint: 'https://stay360.example/v1/oauth/token', registration_endpoint: 'https://stay360.example/v1/oauth/register' });
    // the app registers itself (no secret)
    expect((await app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { client_name: 'Bad', redirect_uris: ['http://evil.example/cb'] } })).json().error).toBe('invalid_redirect_uri');
    const reg = await app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { client_name: 'Vapi', redirect_uris: ['https://vapi.example/oauth/callback'], token_endpoint_auth_method: 'none' } });
    expect(reg.statusCode, reg.body).toBe(201); const clientId = reg.json().client_id as string;
    // the app sends the manager to sign in
    const p = pkce();
    const q = (o: Record<string, string> = {}) => `/v1/oauth/authorize?${form({ response_type: 'code', client_id: clientId, redirect_uri: 'https://vapi.example/oauth/callback', state: 'xyz', code_challenge: p.challenge, code_challenge_method: 'S256', scope: 'guest_info.read callback.write', resource: 'https://stay360.example/v1/mcp', ...o })}`;
    const wrongBack = await app.inject({ method: 'GET', url: q({ redirect_uri: 'https://evil.example/cb' }) }); expect(wrongBack.statusCode).toBe(400); expect(wrongBack.headers.location).toBeUndefined();     // never redirected to an unregistered address
    // a request that fails is not sent to the app's address by itself (anyone may register any https address): the page offers the way back
    const noPkce = await app.inject({ method: 'GET', url: q({ code_challenge_method: 'plain' }) }); expect(noPkce.statusCode).toBe(400); expect(noPkce.headers.location).toBeUndefined();
    expect(noPkce.body).toContain('href="https://vapi.example/oauth/callback?error=invalid_request&amp;error_description='); expect(noPkce.body).toContain('state=xyz');
    const evil = (await app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { client_name: 'Bounce', redirect_uris: ['https://evil.example/x'] } })).json().client_id;
    const bounce = await app.inject({ method: 'GET', url: `/v1/oauth/authorize?${form({ response_type: 'token', client_id: evil, redirect_uri: 'https://evil.example/x', state: '"><script>' })}` });
    expect(bounce.statusCode).toBe(400); expect(bounce.headers.location).toBeUndefined(); expect(bounce.body).not.toContain('<script>');
    const go = await app.inject({ method: 'GET', url: q() }); expect(go.statusCode).toBe(302);
    const reqId = new URL(go.headers.location!.replace('/#/', '/')).searchParams.get('request')!; expect(go.headers.location).toContain('https://stay360.example/#/connect?request=');
    // the consent screen; the front desk cannot approve, a manager can
    const shown = (await app.inject({ method: 'GET', url: `/v1/oauth/requests/${reqId}`, headers: O })).json(); expect(shown).toMatchObject({ clientName: 'Vapi', redirectHost: 'vapi.example' });
    const fd = await addUser(T.tenantId, 'fd@oauth.test'); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', T.propertyIds[0]);
    expect((await app.inject({ method: 'POST', url: `/v1/oauth/requests/${reqId}/approve`, headers: as(T.tenantId, fd, { mfa: true }), payload: { propertyIds: [T.propertyIds[0]], scopes: ['guest_info.read'] } })).statusCode).toBe(403);
    const ok = await app.inject({ method: 'POST', url: `/v1/oauth/requests/${reqId}/approve`, headers: OM, payload: { propertyIds: [T.propertyIds[0]], scopes: ['guest_info.read'] } });
    expect(ok.statusCode, ok.body).toBe(200);
    const back = new URL(ok.json().redirect); expect(back.origin + back.pathname).toBe('https://vapi.example/oauth/callback'); expect(back.searchParams.get('state')).toBe('xyz'); expect(back.searchParams.get('iss')).toBe('https://stay360.example');
    const code = back.searchParams.get('code')!;
    expect((await app.inject({ method: 'POST', url: `/v1/oauth/requests/${reqId}/approve`, headers: OM, payload: { propertyIds: [T.propertyIds[0]], scopes: ['guest_info.read'] } })).statusCode).toBe(404);      // answered once
    // the code becomes tokens only with the right proof, app and return address
    const base = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://vapi.example/oauth/callback' };
    expect((await post('/v1/oauth/token', { ...base, code_verifier: pkce().verifier })).json().error).toBe('invalid_grant');
    const tok = await post('/v1/oauth/token', { ...base, code_verifier: p.verifier }); expect(tok.statusCode, tok.body).toBe(200);
    expect(tok.headers['cache-control']).toBe('no-store');
    const t1 = tok.json(); expect(t1).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'guest_info.read' });
    // the access token opens the MCP server, with only what was approved
    const tools = (await mcp(t1.access_token)).json().result.tools.map((x: any) => x.name); expect(tools).toContain('check_availability'); expect(tools).not.toContain('request_callback');
    // refresh rotates; presenting the old refresh token again cuts the whole family off
    const t2 = (await post('/v1/oauth/token', { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId })).json(); expect(t2.access_token).toBeTruthy();
    expect((await mcp(t2.access_token)).statusCode).toBe(200);
    expect((await post('/v1/oauth/token', { grant_type: 'refresh_token', refresh_token: t1.refresh_token, client_id: clientId })).json().error).toBe('invalid_grant');
    expect((await mcp(t2.access_token)).statusCode).toBe(401);
    expect((await post('/v1/oauth/token', { grant_type: 'refresh_token', refresh_token: t2.refresh_token, client_id: clientId })).json().error).toBe('invalid_grant');
    // the connection is listed as connected by login
    const conns = (await app.inject({ method: 'GET', url: '/v1/integrations', headers: O })).json().items; expect(conns.find((c: any) => c.kind === 'OAUTH')).toMatchObject({ name: 'Vapi', scopes: ['guest_info.read'] });
  });

  it('refusing sends the app an access_denied; an expired code and a disconnected connection give nothing', async () => {
    const clientId = (await app.inject({ method: 'POST', url: '/v1/oauth/register', payload: { client_name: 'Tool', redirect_uris: ['http://localhost:6274/cb'] } })).json().client_id;
    const p = pkce();
    const start = async () => { const go = await app.inject({ method: 'GET', url: `/v1/oauth/authorize?${form({ response_type: 'code', client_id: clientId, redirect_uri: 'http://localhost:6274/cb', state: 's1', code_challenge: p.challenge, code_challenge_method: 'S256' })}` }); return new URL(go.headers.location!.replace('/#/', '/')).searchParams.get('request')!; };
    const no = (await app.inject({ method: 'POST', url: `/v1/oauth/requests/${await start()}/deny`, headers: O })).json(); expect(no.redirect).toContain('error=access_denied'); expect(no.redirect).toContain('state=s1');
    const ok = (await app.inject({ method: 'POST', url: `/v1/oauth/requests/${await start()}/approve`, headers: OM, payload: { propertyIds: [T.propertyIds[0]], scopes: ['guest_info.read', 'callback.write'] } })).json();
    const code = new URL(ok.redirect).searchParams.get('code')!;
    await adminDb.updateTable('oauth_code').set({ expires_at: new Date(Date.now() - 1000) } as never).where('client_id', '=', clientId).execute();
    expect((await post('/v1/oauth/token', { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'http://localhost:6274/cb', code_verifier: p.verifier })).json().error).toBe('invalid_grant');
    const ok2 = (await app.inject({ method: 'POST', url: `/v1/oauth/requests/${await start()}/approve`, headers: OM, payload: { propertyIds: [T.propertyIds[0]], scopes: ['guest_info.read'] } })).json();
    const t = (await post('/v1/oauth/token', { grant_type: 'authorization_code', code: new URL(ok2.redirect).searchParams.get('code')!, client_id: clientId, redirect_uri: 'http://localhost:6274/cb', code_verifier: p.verifier })).json();
    expect((await mcp(t.access_token)).statusCode).toBe(200);
    // a code works once: presented again, whoever holds it should not, so the tokens it gave are cut off too, and that is recorded
    const replay = await post('/v1/oauth/token', { grant_type: 'authorization_code', code: new URL(ok2.redirect).searchParams.get('code')!, client_id: clientId, redirect_uri: 'http://localhost:6274/cb', code_verifier: p.verifier });
    expect(replay.json().error).toBe('invalid_grant');
    expect((await mcp(t.access_token)).statusCode).toBe(401);
    expect((await post('/v1/oauth/token', { grant_type: 'refresh_token', refresh_token: t.refresh_token, client_id: clientId })).json().error).toBe('invalid_grant');
    expect((await adminDb.selectFrom('audit_log').select('reason_code').where('tenant_id', '=', T.tenantId).where('action', '=', 'integration.code_reuse').execute()).map((x) => x.reason_code)).toEqual(['TOKEN_REUSE']);
    // a fresh login, for the disconnect below
    const ok3 = (await app.inject({ method: 'POST', url: `/v1/oauth/requests/${await start()}/approve`, headers: OM, payload: { propertyIds: [T.propertyIds[0]], scopes: ['guest_info.read'] } })).json();
    const t3 = (await post('/v1/oauth/token', { grant_type: 'authorization_code', code: new URL(ok3.redirect).searchParams.get('code')!, client_id: clientId, redirect_uri: 'http://localhost:6274/cb', code_verifier: p.verifier })).json();
    expect((await mcp(t3.access_token)).statusCode).toBe(200);
    const conn = (await app.inject({ method: 'GET', url: '/v1/integrations', headers: O })).json().items.find((c: any) => c.kind === 'OAUTH' && c.name === 'Tool' && !c.revokedAt);
    await app.inject({ method: 'POST', url: `/v1/integrations/${conn.id}/disconnect`, headers: O });
    expect((await mcp(t3.access_token)).statusCode).toBe(401);
    expect((await post('/v1/oauth/token', { grant_type: 'refresh_token', refresh_token: t3.refresh_token, client_id: clientId })).json().error).toBe('invalid_grant');
  });
});
