import { Logger } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { CatalogService } from './catalog.service.js';
import type { ConnectionsService } from './connections.service.js';
import { GuestFacingError, type CallInfo, type Reach, type Scope } from './reach.js';

const log = new Logger('McpTools');
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD');
const branch = z.string().trim().max(60).optional().describe('The branch the guest asks about, e.g. "Creek". Leave out when the business has one branch.');
type Out = { say: string; data: unknown; propertyId?: string | null };

/** One definition per tool: its name, what the agent is told, the input check, and what it does. The same check describes the input to the agent and validates every call. */
interface ToolDef<S extends z.ZodRawShape> { name: string; title: string; description: string; scope: Scope; input: S; run: (reach: Reach, a: z.infer<z.ZodObject<S>>, call: CallInfo) => Promise<Out> }
const tool = <S extends z.ZodRawShape>(d: ToolDef<S>) => d;

export function toolDefs(catalog: CatalogService) {
  return [
    tool({ name: 'list_branches', title: 'Branches', scope: 'guest_info.read', input: {},
      description: "List the hotel's branches with city, address, phone, map link, check-in and check-out times, and today's date at each branch (use it to work out dates like \"next Friday\").",
      run: async (r) => { const b = await catalog.branches(r); return { say: `We have ${b.length} branch${b.length === 1 ? '' : 'es'}: ${b.map((x) => `${x.name}${x.city ? ` in ${x.city}` : ''}`).join('; ')}.`,
        data: { branches: b.map((x) => ({ name: x.name, code: x.code, city: x.city, address: x.address, phone: x.phone, mapsUrl: x.mapsUrl, checkInTime: x.checkInTime, checkOutTime: x.checkOutTime, today: x.today, timezone: x.timezone, currency: x.currency })) } }; } }),
    tool({ name: 'get_branch_details', title: 'Branch details', scope: 'guest_info.read', input: { branch },
      description: 'Address, map link, phone, check-in and check-out times, the restaurants or room service at one branch with their hours, and its common areas and features (for example a study corner, a library or a meeting room, and how many people it takes). Branches differ: ask for the branch the guest means.',
      run: async (r, a) => { const d = await catalog.branchDetails(r, a.branch); return { propertyId: d.id, say: `${d.name}${d.address ? `, ${d.address}` : ''}. Check-in from ${d.checkInTime}, check-out by ${d.checkOutTime}.${d.phone ? ` Phone ${d.phone}.` : ''}${d.commonAreas.length ? ` It has ${d.commonAreas.map((x) => `${x.name}${x.people ? ` (for ${x.people})` : ''}`).join(', ')}.` : ''}`,
        data: { name: d.name, city: d.city, address: d.address, phone: d.phone, mapsUrl: d.mapsUrl, checkInTime: d.checkInTime, checkOutTime: d.checkOutTime, dining: d.dining, commonAreas: d.commonAreas } }; } }),
    tool({ name: 'list_room_types', title: 'Room types', scope: 'guest_info.read', input: { branch },
      description: 'The kinds of room at a branch: description, beds, size, how many adults and children fit, and amenities. No prices: use check_availability for prices.',
      run: async (r, a) => { const d = await catalog.roomTypes(r, a.branch); return { say: `${d.branch} has ${d.roomTypes.map((t) => `${t.name} (up to ${t.maxGuests} guests)`).join(', ')}.`, data: d }; } }),
    tool({ name: 'check_availability', title: 'Availability and prices', scope: 'guest_info.read',
      input: { branch: branch.describe('One branch, or leave out to check every branch'), arrival: date.describe('Arrival date, YYYY-MM-DD'), departure: date.describe('Departure date, YYYY-MM-DD (the morning the guest leaves)'),
        adults: z.number().int().min(1).max(10).describe('Adults in one room'), children: z.number().int().min(0).max(10).default(0).describe('Children in that room'),
        foreignGuest: z.boolean().default(false).describe('True when the guest is not a Pakistani national (foreign guests have a different rate)') },
      description: 'Which room types are free for the dates and what the stay costs on the public rate: total for the stay, the price of each night, tax shown separately, any deposit, and the season (for example Ramadan) when one applies. Quote these numbers exactly; never estimate.',
      run: async (r, a) => {
        const d = await catalog.availability(r, a);
        const say = d.branches.map((b) => 'closed' in b ? `${b.branch}: ${b.closed}` : b.rooms.length ? `${b.branch}, ${b.nights} night${b.nights === 1 ? '' : 's'}: ${b.rooms.map((x) => `${x.roomType} ${x.totalBeforeTax} plus tax ${x.tax}${x.fewLeft ? ' (only a few left)' : ''}`).join('; ')}.` : `${b.branch}: nothing free for those dates.`).join(' ');
        return { say, data: d };
      } }),
    tool({ name: 'get_policies', title: 'Policies', scope: 'guest_info.read', input: { branch },
      description: 'Check-in and check-out times, cancellation, no-show and deposit rules, early check-in and late check-out charges, extra bed and extra guest prices, meals included, the ID guests must show, and house terms.',
      run: async (r, a) => { const d = await catalog.policies(r, a.branch); return { say: [`Check-in from ${d.checkInTime}, check-out by ${d.checkOutTime}.`, d.cancellation, d.deposit].filter(Boolean).join(' '), data: d }; } }),
    tool({ name: 'answer_faq', title: 'Common questions', scope: 'guest_info.read',
      input: { question: z.string().trim().min(2).max(300).describe("The guest's question in a few words, e.g. \"is there parking\""), branch },
      description: 'Answers written by the hotel to common questions: parking, Wi-Fi, breakfast, airport pickup, pets, smoking and similar. If nothing matches, say you are not sure and offer a call back; do not guess.',
      run: async (r, a) => { const d = await catalog.faq(r, a); return { say: d.found ? d.answers[0]!.answer : 'There is no written answer to that. Offer to have the team call the guest back.', data: d }; } }),
    tool({ name: 'request_callback', title: 'Ask the team to call back', scope: 'callback.write',
      input: { branch, name: z.string().trim().min(2).max(120).describe("The guest's name"), phone: z.string().trim().max(25).optional().describe('A number the guest says to call back on, with area or country code. Leave out to use the number the guest is calling from; before that, ask whether to call them back on this number.'),
        topic: z.string().trim().min(2).max(500).describe('What the guest wants, in one or two sentences (e.g. a booking for 3 rooms on 12 to 14 March)'),
        preferredTime: z.string().trim().max(120).optional().describe('When to call, in the guest\'s words (e.g. "after 5 pm")'),
        arrival: date.optional().describe('Arrival date if the guest is asking about a stay'), departure: date.optional().describe('Departure date if known'),
        guests: z.number().int().min(1).max(50).optional().describe('Number of guests if known'), language: z.enum(['en', 'ur', 'ar']).optional().describe('Language the guest prefers') },
      description: 'Leave a request for the hotel team to call the guest back, for bookings, groups, long stays, or anything you cannot answer. Confirm the name with the guest, and either the number they give or that they want a call back on the number they are calling from. Returns a reference and the last four digits of the number to read back.',
      run: async (r, a, call) => { const d = await catalog.callback(r, call, a); return { say: `Done. ${d.branch} will call ${a.name} back on the number ending ${d.phoneEnding}${a.preferredTime ? `, ${a.preferredTime}` : ''}. Reference ${d.reference}.`, data: d }; } }),
  ];
}

const INSTRUCTIONS = 'You answer phone questions for the hotel. Use the tools for every fact: branches, rooms, prices, availability, policies and common questions. '
  + 'Never invent a price, a policy or an answer: if a tool has nothing, say so and offer a call back with request_callback. Dates are YYYY-MM-DD; list_branches gives today\'s date. Prices are in Pakistani rupees unless stated.';

/** A fresh server for one request, limited to what this connection may do: tools outside its scopes are not even listed. */
export function buildServer(reach: Reach, catalog: CatalogService, connections: ConnectionsService, call: CallInfo = { callerNumber: null }): McpServer {
  const server = new McpServer({ name: 'stay360-guest-info', version: '1.0.0' }, { instructions: INSTRUCTIONS });
  for (const d of toolDefs(catalog)) {
    if (!reach.scopes.includes(d.scope)) continue;
    server.registerTool(d.name, { title: d.title, description: d.description, inputSchema: d.input, annotations: { title: d.title, readOnlyHint: d.scope !== 'callback.write', destructiveHint: false, idempotentHint: d.scope !== 'callback.write', openWorldHint: false } },
      (async (args: unknown) => {
        const t0 = Date.now(); let ok = false; let pid: string | null = null;
        try {
          const out = await d.run(reach, args as never, call); ok = true; pid = out.propertyId ?? null;
          return { content: [{ type: 'text' as const, text: `${out.say}\n\n${JSON.stringify(out.data)}` }], structuredContent: out.data as Record<string, unknown> };
        } catch (e) {
          if (e instanceof GuestFacingError) return { isError: true, content: [{ type: 'text' as const, text: e.message }] };
          log.error(`${d.name} failed: ${(e as Error).message}`);
          return { isError: true, content: [{ type: 'text' as const, text: 'Sorry, that could not be checked right now. Offer the guest a call back.' }] };
        } finally { void connections.logCall(reach, d.name, pid, ok, Date.now() - t0).catch(() => undefined); }
      }) as never);
  }
  server.registerResource('branches', 'stay360://branches', { title: 'Branches', description: 'Branches with address, phone and check-in and check-out times', mimeType: 'application/json' },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(await catalog.branches(reach).then((b) => b.map((x) => ({ name: x.name, city: x.city, address: x.address, phone: x.phone, mapsUrl: x.mapsUrl, checkInTime: x.checkInTime, checkOutTime: x.checkOutTime })))) }] }));
  return server;
}
