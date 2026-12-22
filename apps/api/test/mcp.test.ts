import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addDays } from '@hos/domain-types';
import { addUser, adminDb, approveRate, as, assignRole, createTestApp, provision } from './harness.js';

/** The calendar date in Karachi (the branches' time zone). The branches' books open 20 days earlier and no night audit has run since:
 *  the business date stays behind the calendar, as at a branch whose audit is not closed yet. */
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const OPENED = addDays(TODAY, -20);

process.env.MCP_ENABLED = '1';
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
/** One JSON-RPC call to the MCP server, the way a voice agent sends it. */
const rpc = async (key: string | null, method: string, params: object = {}, extra: Record<string, string> = {}) => {
  const r = await app.inject({ method: 'POST', url: '/v1/mcp', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra },
    payload: { jsonrpc: '2.0', id: ++n, method, params } });
  return r;
};
const tool = async (key: string, name: string, args: object = {}) => { const r = await rpc(key, 'tools/call', { name, arguments: args }); expect(r.statusCode, r.body).toBe(200); return r.json().result; };

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'mcp'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' } as never).where('id', '=', T.ownerUserId).execute(); });     // a connection works only while the person who approved it is an active user
afterAll(async () => { await app.close(); });

async function branch(code: string, name: string) {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code, name })).json().id as string;
  const rt: Record<string, string> = {};
  for (const [c, nm] of [['STD', 'Standard Room'], ['DLX', 'Deluxe Room']] as const) rt[c] = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: c, name: nm, maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt.STD, from: 101, to: 102 });
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt.DLX, from: 201, to: 201 });
  await call('PATCH', `/v1/properties/${pid}`, O, { address: '12 Sea View Road', phone: '021-1234567' }).catch(() => undefined);
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPENED });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt.STD, amount: '12000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: rt.DLX, amount: '15000', extraAdult: '3500', extraChild: '1500' }] });
  const corp = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'CORP', name: 'Corporate secret', audience: 'CORPORATE', residency: 'RESIDENT', derive: { parentPlanId: bar, type: 'PERCENT', value: -3000, roundTo: '100' } })).json().id as string;
  return { pid, rt, bar, corp };
}

describe('the voice agent MCP server', () => {
  it('answers branches, rooms, prices, policies and common questions for a connected app, only within its branches, and takes a callback request', async () => {
    const a = await branch('VA1', 'Sunset BnB Creek'); const b = await branch('VA2', 'Sunset BnB Ramna');
    // a season approved through the rate approval shows by name in the price
    await approveRate(app, T.tenantId, a.pid, await call('POST', `/v1/properties/${a.pid}/rate-plans/${a.bar}/seasons`, O, { name: 'Ramadan', startDate: addDays(TODAY, 10), endDate: addDays(TODAY, 12), priority: 5, values: [{ roomTypeId: a.rt.STD, amount: '9000' }] }));
    await ok(call('POST', '/v1/faq', O, { questionEn: 'Is there parking?', answerEn: 'Yes, free parking for guests in front of the hotel.', tags: ['car', 'parking'] }), 201);
    await ok(call('POST', '/v1/faq', O, { propertyId: b.pid, questionEn: 'Is breakfast included?', answerEn: 'Breakfast is served 7 to 10 am at Ramna.' }), 201);

    // no key: refused with the pointer to how to log in
    const anon = await rpc(null, 'tools/list'); expect(anon.statusCode).toBe(401); expect(anon.headers['www-authenticate']).toContain('resource_metadata=');
    expect((await rpc('nonsense', 'tools/list')).statusCode).toBe(401);
    // only someone who manages integrations can connect an app; the key is shown once
    const fd = await addUser(T.tenantId, 'fd@mcp.test'); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', a.pid);
    expect((await call('POST', '/v1/integrations/keys', as(T.tenantId, fd, { mfa: true }), { name: 'Vapi', propertyIds: [a.pid] })).statusCode).toBe(403);
    const made = await ok(call('POST', '/v1/integrations/keys', OM, { name: 'Vapi receptionist', propertyIds: [a.pid] }), 201);
    const key = made.key as string; expect(key.length).toBeGreaterThan(60);
    const stored = await adminDb.selectFrom('integration_token').select(['token_hash']).where('connection_id', '=', made.id).executeTakeFirstOrThrow();
    expect(Buffer.from(stored.token_hash).toString('utf8')).not.toContain(key.split('.')[1]);                       // only a hash is kept

    const init = await rpc(key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(init.statusCode, init.body).toBe(200); expect(init.json().result.serverInfo.name).toBe('stay360-guest-info');
    const tools = (await rpc(key, 'tools/list')).json().result.tools.map((x: any) => x.name).sort();
    expect(tools).toEqual(['answer_faq', 'check_availability', 'get_branch_details', 'get_policies', 'list_branches', 'list_room_types', 'request_callback']);

    const br = await tool(key, 'list_branches'); expect(br.structuredContent.branches.map((x: any) => x.name)).toEqual(['Sunset BnB Creek']);      // Ramna was not given to this app
    expect(br.structuredContent.branches[0].today).toBe(TODAY);                                                    // the calendar date, not the business date still on OPENED
    expect((await tool(key, 'list_room_types', { branch: 'creek' })).structuredContent.roomTypes.map((x: any) => x.name).sort()).toEqual(['Deluxe Room', 'Standard Room']);
    const other = await tool(key, 'list_room_types', { branch: 'Ramna' }); expect(other.isError).toBe(true); expect(other.content[0].text).toContain("don't have a branch");
    const av = await tool(key, 'check_availability', { arrival: addDays(TODAY, 10), departure: addDays(TODAY, 12), adults: 2 });
    const std = av.structuredContent.branches[0].rooms.find((x: any) => x.roomType === 'Standard Room');
    expect(std.totalBeforeTax).toBe('PKR 18,000'); expect(std.season).toBe('Ramadan'); expect(std.perNight).toHaveLength(2);
    expect(JSON.stringify(av)).not.toContain('Corporate secret'); expect(JSON.stringify(av)).not.toContain('quoteToken');                     // public rate only, nothing to book with
    const past = await tool(key, 'check_availability', { arrival: addDays(TODAY, -30), departure: addDays(TODAY, -29), adults: 2 }); expect(past.isError).toBe(true); expect(past.content[0].text).toContain('passed');
    // yesterday is over although the books are still open on an earlier day; tonight can be priced
    const yesterday = await tool(key, 'check_availability', { arrival: addDays(TODAY, -1), departure: TODAY, adults: 2 });
    expect(yesterday.isError).toBe(true); expect(yesterday.content[0].text).toBe(`That date has passed. Today is ${TODAY}.`);
    const tonight = await tool(key, 'check_availability', { arrival: TODAY, departure: addDays(TODAY, 1), adults: 2 });
    expect(tonight.isError, tonight.content[0].text).toBeFalsy(); expect(tonight.structuredContent.branches[0].rooms.length).toBeGreaterThan(0);
    // a night audit closed before midnight has already moved the books to tomorrow: tonight cannot be priced there any more, and the agent is told so
    await adminDb.updateTable('property').set({ business_date: addDays(TODAY, 1) } as never).where('id', '=', a.pid).execute();
    const closed = await tool(key, 'check_availability', { arrival: TODAY, departure: addDays(TODAY, 1), adults: 2 });
    expect(closed.isError).toBeFalsy(); expect(closed.structuredContent.branches[0]).toMatchObject({ rooms: [], closed: expect.stringContaining('closed') });
    expect(closed.content[0].text).toContain('Bookings for that date have closed');
    expect((await tool(key, 'list_branches')).structuredContent.branches[0].today).toBe(TODAY);                    // still today's calendar date
    await adminDb.updateTable('property').set({ business_date: OPENED } as never).where('id', '=', a.pid).execute();
    const pol = (await tool(key, 'get_policies')).structuredContent;
    expect(pol.cancellation).toContain('72 hours'); expect(pol.deposit).toContain("1 night's charge"); expect(pol.extraGuests.find((x: string) => x.startsWith('Standard Room'))).toContain('extra adult PKR 3,000');
    // opening hours set on an outlet afterwards (Menu & outlets → Edit outlet) reach the agent; clearing them says so
    const kitchen = (await ok(call('POST', `/v1/properties/${a.pid}/outlets`, O, { name: 'Sunset Kitchen', kind: 'ROOM_SERVICE' }), 201)).id as string;
    expect((await tool(key, 'get_branch_details')).structuredContent.dining).toEqual([{ name: 'Sunset Kitchen', kind: 'room service', description: null, hours: null }]);
    await ok(call('PATCH', `/v1/properties/${a.pid}/outlets/${kitchen}`, O, { name: 'Sunset Kitchen', kind: 'ROOM_SERVICE', description: null, openingNote: '7 am to 11 pm, every day' }));
    expect((await tool(key, 'get_branch_details')).structuredContent.dining[0].hours).toBe('7 am to 11 pm, every day');
    await ok(call('PATCH', `/v1/properties/${a.pid}/outlets/${kitchen}`, O, { openingNote: null }));
    expect((await tool(key, 'get_branch_details')).structuredContent.dining[0].hours).toBeNull();
    expect((await tool(key, 'answer_faq', { question: 'can I park my car' })).structuredContent.answers[0].answer).toContain('free parking');
    expect((await tool(key, 'answer_faq', { question: 'is breakfast included' })).structuredContent.found).toBe(false);                     // Ramna's answer is not this app's

    // a callback request lands with the team (bell), once
    const cb = await tool(key, 'request_callback', { name: 'Ali Raza', phone: '0300-1234567', topic: 'Three rooms for a wedding, 12 to 14 March', preferredTime: 'after 5 pm' });
    expect(cb.isError).toBeFalsy(); expect(cb.structuredContent.reference).toMatch(/^[0-9A-F]{8}$/);
    expect((await tool(key, 'request_callback', { name: 'Ali Raza', phone: '03001234567', topic: 'again' })).structuredContent.duplicate).toBe(true);
    expect((await tool(key, 'request_callback', { name: 'X', phone: 'call me', topic: 'hi' })).isError).toBe(true);
    // no number said: the number the guest is calling from (Vapi's X-Customer-Number), read back by its last digits; none shown → the agent is told to ask
    const withId = await rpc(key, 'tools/call', { name: 'request_callback', arguments: { name: 'Sara Khan', topic: 'Airport pickup for Friday' } }, { 'x-customer-number': '+923211234567' });
    expect(withId.json().result.isError).toBeFalsy(); expect(withId.json().result.content[0].text).toContain('ending 4567');
    const noId = (await tool(key, 'request_callback', { name: 'Omar', topic: 'Group booking' })); expect(noId.isError).toBe(true); expect(noId.content[0].text).toContain('not shown');
    const said = await rpc(key, 'tools/call', { name: 'request_callback', arguments: { name: 'Hina', phone: '0333 7654321', topic: 'Wedding rooms' } }, { 'x-customer-number': '+923211234567' });
    expect(said.json().result.content[0].text).toContain('ending 4321');                                                                   // the number the guest says wins
    const bell = (await ok(call('GET', `/v1/properties/${a.pid}/inbox`, as(T.tenantId, fd)))).items.filter((x: any) => x.kind === 'CALLBACK_REQUEST');
    expect(bell).toHaveLength(3); expect(bell.map((x: any) => x.title).join(' ')).toContain('03001234567');
    const list = (await ok(call('GET', `/v1/properties/${a.pid}/callbacks`, as(T.tenantId, fd)))).items;
    expect(list.find((x: any) => x.name === 'Ali Raza')).toMatchObject({ status: 'NEW', preferredTime: 'after 5 pm', phoneSource: 'GIVEN' });
    expect(list.find((x: any) => x.name === 'Sara Khan')).toMatchObject({ phone: '+923211234567', phoneSource: 'CALLER_ID' });
    expect(list.find((x: any) => x.name === 'Hina')).toMatchObject({ phone: '03337654321', phoneSource: 'GIVEN' });
    for (const x of list) await ok(call('POST', `/v1/properties/${a.pid}/callbacks/${x.id}/done`, as(T.tenantId, fd), { outcome: 'Called' }));
    expect((await ok(call('GET', `/v1/properties/${a.pid}/inbox`, as(T.tenantId, fd)))).items.filter((x: any) => x.kind === 'CALLBACK_REQUEST')).toHaveLength(0);

    // usage is counted without what was asked; disconnecting stops the key at once
    const conn = (await ok(call('GET', '/v1/integrations', O))).items.find((x: any) => x.id === made.id); expect(conn.lastWeek.n).toBeGreaterThan(5);
    const logged = await adminDb.selectFrom('integration_call').select(['tool']).where('connection_id', '=', made.id).execute(); expect(logged.map((x) => x.tool)).toContain('check_availability');
    await ok(call('POST', `/v1/integrations/${made.id}/disconnect`, O));
    expect((await rpc(key, 'tools/list')).statusCode).toBe(401);
  });

  it('a read-only connection does not even see the callback tool; a browser page on another site is refused; it is off unless switched on', async () => {
    const a = await branch('VA3', 'Sunset BnB Boulevard');
    const made = await ok(call('POST', '/v1/integrations/keys', OM, { name: 'Read only', propertyIds: [a.pid], scopes: ['guest_info.read'] }), 201);
    expect((await rpc(made.key, 'tools/list')).json().result.tools.map((x: any) => x.name)).not.toContain('request_callback');
    expect((await rpc(made.key, 'tools/call', { name: 'request_callback', arguments: { name: 'A B', phone: '03001234567', topic: 'x y' } })).json().result?.isError ?? true).toBe(true);
    expect((await rpc(made.key, 'tools/list', {}, { origin: 'https://evil.example' })).statusCode).toBe(403);
    // Vapi's dashboard test panel calls from the browser: allowed only for the pages named in MCP_ALLOWED_ORIGINS
    process.env.MCP_ALLOWED_ORIGINS = 'https://dashboard.vapi.ai';
    const pre = await app.inject({ method: 'OPTIONS', url: '/v1/mcp', headers: { origin: 'https://dashboard.vapi.ai', 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' } });
    expect(pre.statusCode).toBe(204); expect(pre.headers['access-control-allow-origin']).toBe('https://dashboard.vapi.ai'); expect(String(pre.headers['access-control-allow-headers'])).toContain('authorization');
    const fromDash = await rpc(made.key, 'tools/list', {}, { origin: 'https://dashboard.vapi.ai' });
    expect(fromDash.statusCode).toBe(200); expect(fromDash.headers['access-control-allow-origin']).toBe('https://dashboard.vapi.ai'); expect(String(fromDash.headers['access-control-expose-headers'])).toContain('Mcp-Session-Id');
    expect((await app.inject({ method: 'OPTIONS', url: '/v1/mcp', headers: { origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect((await rpc(made.key, 'tools/list', {}, { origin: 'https://evil.example' })).headers['access-control-allow-origin']).toBeUndefined();
    delete process.env.MCP_ALLOWED_ORIGINS;
    process.env.MCP_ENABLED = '0'; expect((await rpc(made.key, 'tools/list')).statusCode).toBe(404); process.env.MCP_ENABLED = '1';
  });
});
