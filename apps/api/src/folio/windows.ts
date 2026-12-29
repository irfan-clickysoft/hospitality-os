import { Body, Controller, Get, Headers, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, RouteKey } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { businessDate, uuid as uuidS } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FolioService, fmt, routeKey } from './folio.service.js';
import { MANUAL_CODES } from './txn-codes.js';

/**
 * Phase 1, work package A5 (docs/opera-gap-analysis/01-phase-1-plan.md): a stay's bill in windows, each with its own payer (15.02); charges of a kind routed to a window as
 * they are posted (15.03, 15.27); a charge moved by hand to another window or another stay, with a reason (15.08); cash paid out for the guest (15.21); charges posted every
 * night by the night audit (09.15); and a credit limit per stay, with a warning on the booking and on Today (15.28).
 * Window 1 is the stay's own guest bill, as before: everything that reads "the guest's bill" keeps working, and the windows only take what is routed or moved to them.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const money = z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 2500 or 2500.50');
const reason = z.string().trim().min(3).max(300);
export const ROUTE_KEYS = ['ROOM', 'FNB', 'LAUNDRY', 'MINIBAR', 'TRANSPORT', 'PAID_OUT', 'OTHER'] as const satisfies readonly RouteKey[];

/** Opens the next free window (2 to 8) of a stay, paid by whoever the fields name. The caller holds the stay's row lock and has opened its own bill. */
export async function openWindowIn(trx: Trx, folios: FolioService, propertyId: string, r: { id: string; currency: string }, label: string | null,
  payer: { guest_id: string | null; company_id: string | null; payer_name: string | null }) {
  const taken = new Set((await folios.stayFolios(trx, r.id)).map((b) => b.window_no ?? 1));
  const no = [2, 3, 4, 5, 6, 7, 8].find((n) => !taken.has(n));
  if (!no) throw fail(422, 'WINDOWS_FULL', 'A stay has at most 8 windows');
  const p = await folios.property(trx, propertyId);
  const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, 'folio', 1)
    ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
  const w = await trx.insertInto('folio').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, folio_no: `${p.code}-F${seq.padStart(6, '0')}`, folio_type: 'WINDOW', window_no: no,
    reservation_id: r.id, currency: r.currency, label, ...payer } as never).returning(['id', 'folio_no']).executeTakeFirstOrThrow();
  return { id: w.id, no, folioNo: w.folio_no };
}

const Payer = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('GUEST') }),
  z.object({ kind: z.literal('COMPANY'), companyId: uuidS }),
  z.object({ kind: z.literal('OTHER'), name: z.string().trim().min(2).max(120) }),
]);
export const NewWindow = z.object({ label: z.string().trim().min(1).max(60).optional(), payer: Payer }).strict();
export const EditWindow = z.object({ label: z.string().trim().min(1).max(60).nullable().optional(), payer: Payer.optional() }).strict();
export const Routes = z.object({ routes: z.array(z.object({ key: z.enum(ROUTE_KEYS), folioId: uuidS.nullable() })).max(ROUTE_KEYS.length) }).strict();
export const MoveCharge = z.object({ toFolioId: uuidS.optional(), toReservationId: uuidS.optional(), reason }).strict()
  .refine((x) => !!x.toFolioId !== !!x.toReservationId, { message: 'Give the window or the stay to move it to', path: ['toFolioId'] });
export const PaidOut = z.object({ amount: money, payee: z.string().trim().min(2).max(120), reason, receiptRef: z.string().trim().max(60).optional(), folioId: uuidS.optional() }).strict();
export const NewFixedCharge = z.object({
  lineId: uuidS, txnCode: z.enum(MANUAL_CODES), description: z.string().trim().min(2).max(120), amount: money, quantity: z.number().int().min(1).max(20).default(1),
  frequency: z.enum(['NIGHTLY', 'ONCE']), startDate: businessDate, endDate: businessDate.optional(),
}).strict().refine((x) => !x.endDate || (x.frequency === 'NIGHTLY' && x.endDate >= x.startDate), { message: 'An end date is for a nightly charge, on or after its start', path: ['endDate'] });
export const CreditLimit = z.object({ amount: money.nullable() }).strict();

@Injectable()
export class BillWindowsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  private async stay(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').leftJoin('company as c', 'c.id', 'r.company_id')
      .select(['r.id', 'r.confirmation_no', 'r.currency', 'r.guest_id', 'r.company_id', 'r.credit_limit_minor', 'r.credit_limit_set_at', 'g.full_name', 'c.name as company'])
      .where('r.id', '=', id).where('r.property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
    return r;
  }
  /**
   * Who pays a window. A company payer can be billed on account from that window, so choosing one is for people who may see companies, as on a
   * booking: the desk may name the company the booking already has, or keep the one the window has, but not choose another.
   */
  private async payerFields(trx: Trx, p: z.infer<typeof Payer>, r: { guest_id: string; company_id: string | null }, current: string | null = null) {
    if (p.kind === 'COMPANY') {
      if (p.companyId !== r.company_id && p.companyId !== current) await this.authz.requireCompanyChoice(me());
      const c = await trx.selectFrom('company').select(['id', 'status']).where('id', '=', p.companyId).executeTakeFirst();
      if (!c || c.status === 'ARCHIVED') throw fail(422, 'COMPANY_UNKNOWN', 'Choose a company that is in use', { field: 'payer' });
      return { guest_id: null, company_id: c.id, payer_name: null };
    }
    if (p.kind === 'OTHER') return { guest_id: null, company_id: null, payer_name: p.name };
    return { guest_id: r.guest_id, company_id: null, payer_name: null };
  }

  /** The stay's windows, with what each holds and who pays it, the routing, the fixed charges, the paid-outs and the credit limit. */
  async view(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.stay(trx, propertyId, id);
      await this.folios.ensureGuestFolio(trx, propertyId, id);
      const bills = await this.folios.stayFolios(trx, id);
      const ids = bills.map((b) => b.id);
      const postings = await trx.selectFrom('folio_posting').selectAll().where('folio_id', 'in', ids).orderBy('seq').execute();
      const reversed = new Set(postings.filter((x) => x.reverses_posting_id).map((x) => x.reverses_posting_id));
      const nightly = new Set((await this.folios.nightPostings(trx, ids)).filter((x) => x.origin === 'ROOM_NIGHT').map((x) => x.id));     // moves as a whole night
      const coIds = [...new Set(bills.filter((b) => b.folio_type === 'WINDOW').map((b) => b.company_id).filter((x): x is string => !!x))];
      const companies = new Map((coIds.length ? await trx.selectFrom('company').select(['id', 'name']).where('id', 'in', coIds).execute() : []).map((c) => [c.id, c.name]));
      const routes = await trx.selectFrom('folio_route').select(['route_key', 'folio_id']).where('reservation_id', '=', id).execute();
      const fixed = await trx.selectFrom('fixed_charge as f').innerJoin('reservation_room as l', 'l.id', 'f.reservation_room_id').select(['f.id', 'f.reservation_room_id', 'l.line_no', 'f.txn_code', 'f.description', 'f.amount_minor', 'f.quantity', 'f.frequency', 'f.start_date', 'f.end_date', 'f.stopped_at', 'f.stay_extra_id'])
        .where('f.reservation_id', '=', id).orderBy('f.created_at').execute();
      const paidOuts = await trx.selectFrom('paid_out').select(['id', 'folio_id', 'posting_id', 'amount_minor', 'payee', 'reason', 'receipt_ref', 'created_at']).where('folio_id', 'in', ids).orderBy('created_at').execute();
      const total = bills.reduce((a, b) => a + BigInt(b.balance_minor), 0n);
      const limit = r.credit_limit_minor === null ? null : BigInt(r.credit_limit_minor);
      const cur = r.currency;
      // a guest sharing the room (D4) pays their own window: it is in their name, not the booker's
      const gIds = [...new Set(bills.filter((b) => b.folio_type === 'WINDOW' && b.guest_id && b.guest_id !== r.guest_id).map((b) => b.guest_id!))];
      const others = new Map((gIds.length ? await trx.selectFrom('guest').select(['id', 'full_name']).where('id', 'in', gIds).execute() : []).map((g) => [g.id, g.full_name]));
      const payerOf = (b: (typeof bills)[number]) => b.company_id ? { kind: 'COMPANY', name: companies.get(b.company_id) ?? '', companyId: b.company_id } : b.payer_name ? { kind: 'OTHER', name: b.payer_name }
        : b.guest_id && others.has(b.guest_id) ? { kind: 'GUEST', name: others.get(b.guest_id)!, guestId: b.guest_id } : { kind: 'GUEST', name: r.full_name };
      return {
        reservationId: id, confirmationNo: r.confirmation_no, currency: cur,
        windows: bills.map((b) => ({
          id: b.id, no: b.window_no ?? 1, folioNo: b.folio_no, label: b.label, status: b.status, payer: b.folio_type === 'GUEST' ? { kind: 'GUEST', name: r.full_name } : payerOf(b), balance: fmt(b.balance_minor, cur),
          charges: postings.filter((x) => x.folio_id === b.id && x.posting_type === 'CHARGE' && !x.reverses_posting_id).map((x) => {
            const net = postings.filter((k) => k.parent_posting_id === x.id && !reversed.has(k.id)).reduce((a, k) => a + BigInt(k.amount_minor), BigInt(x.amount_minor));
            return { id: x.id, txnCode: x.txn_code, description: x.description, businessDate: x.business_date, amount: fmt(x.amount_minor, cur), withTaxAndDiscounts: fmt(net, cur), reversed: reversed.has(x.id), routeKey: routeKey(x.txn_code), movedFrom: x.source_type === 'WINDOW_MOVE', roomNight: nightly.has(x.id) };
          }),
        })),
        routes: routes.map((x) => ({ key: x.route_key, folioId: x.folio_id })),
        fixedCharges: fixed.map((f) => ({ id: f.id, lineId: f.reservation_room_id, lineNo: f.line_no, txnCode: f.txn_code, description: f.description, amount: fmt(f.amount_minor, cur), quantity: f.quantity, frequency: f.frequency, startDate: f.start_date, endDate: f.end_date, stopped: !!f.stopped_at, extraId: f.stay_extra_id })),
        paidOuts: paidOuts.map((x) => ({ id: x.id, folioId: x.folio_id, postingId: x.posting_id, amount: fmt(x.amount_minor, cur), payee: x.payee, reason: x.reason, receiptRef: x.receipt_ref, at: x.created_at })),
        total: fmt(total, cur),
        companyBilling: r.company_id ? await (async () => {
          const c = await trx.selectFrom('company').select(['id', 'name', 'billing_pays', 'billing_note']).where('id', '=', r.company_id!).executeTakeFirst();
          return c && (c.billing_pays.length || c.billing_note) ? { companyId: c.id, company: c.name, pays: c.billing_pays, note: c.billing_note, applied: bills.some((b) => b.folio_type === 'WINDOW' && b.company_id === c.id && b.status !== 'VOID') } : null;
        })() : null,
        credit: { limit: limit === null ? null : fmt(limit, cur), over: limit !== null && total > limit, by: limit !== null && total > limit ? fmt(total - limit, cur) : null },
      };
    });
  }

  async addWindow(propertyId: string, id: string, body: unknown) {
    const i = parse(NewWindow, body);
    return this.tdb.tx(async (trx) => {
      const r = await this.stay(trx, propertyId, id);
      const main = await this.folios.ensureGuestFolio(trx, propertyId, id);
      if (main.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The stay\'s bill is closed');
      await trx.selectFrom('reservation').select('id').where('id', '=', id).forUpdate().executeTakeFirst();      // one new window at a time per stay
      const w = await openWindowIn(trx, this.folios, propertyId, { id, currency: r.currency }, i.label ?? null, await this.payerFields(trx, i.payer, r));
      await this.audit.record(trx, { action: 'folio.window_added', resourceType: 'reservation', resourceId: id, propertyId, after: { window: w.no, folioNo: w.folioNo, payer: i.payer.kind, label: i.label ?? null } });
      return w;
    });
  }

  async editWindow(propertyId: string, id: string, folioId: string, body: unknown) {
    const i = parse(EditWindow, body);
    return this.tdb.tx(async (trx) => {
      const r = await this.stay(trx, propertyId, id);
      const w = await this.window(trx, id, folioId);
      const set = { ...(i.label !== undefined ? { label: i.label } : {}), ...(i.payer ? await this.payerFields(trx, i.payer, r, w.company_id) : {}) };
      if (Object.keys(set).length) await trx.updateTable('folio').set(set as never).where('id', '=', w.id).execute();
      await this.audit.record(trx, { action: 'folio.window_changed', resourceType: 'reservation', resourceId: id, propertyId, before: { label: w.label, companyId: w.company_id, payerName: w.payer_name }, after: set });
      return { id: w.id };
    });
  }
  private async window(trx: Trx, reservationId: string, folioId: string) {
    const w = await trx.selectFrom('folio').selectAll().where('id', '=', folioId).where('reservation_id', '=', reservationId).where('folio_type', '=', 'WINDOW').where('status', '<>', 'VOID').executeTakeFirst();
    if (!w) throw fail(422, 'WINDOW_UNKNOWN', 'That is not one of this stay\'s windows');
    return w;
  }

  /** Routing: from now on the charges of each kind named here land on its window. A kind sent to window 1 (null) goes back to the stay's own bill. */
  async setRoutes(propertyId: string, id: string, body: unknown) {
    const i = parse(Routes, body);
    return this.tdb.tx(async (trx) => {
      await this.stay(trx, propertyId, id);
      const before = await trx.selectFrom('folio_route').select(['route_key', 'folio_id']).where('reservation_id', '=', id).execute();
      for (const x of i.routes) {
        await trx.deleteFrom('folio_route').where('reservation_id', '=', id).where('route_key', '=', x.key).execute();
        if (!x.folioId) continue;
        const w = await this.window(trx, id, x.folioId);
        if (w.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', `Window ${w.window_no} is closed`);
        await trx.insertInto('folio_route').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: id, route_key: x.key, folio_id: w.id, created_by: me() }).execute();
      }
      const after = await trx.selectFrom('folio_route').select(['route_key', 'folio_id']).where('reservation_id', '=', id).execute();
      await this.audit.record(trx, { action: 'folio.routing_changed', resourceType: 'reservation', resourceId: id, propertyId, before: { routes: before }, after: { routes: after } });
      return { routes: after.map((x) => ({ key: x.route_key, folioId: x.folio_id })) };
    });
  }

  /**
   * Moves a charge (with its tax and discounts) to another window of the stay or to another stay in the house: the charge is reversed where it is and posted again
   * where it goes, today, with the reason on both. The ledger keeps both.
   */
  async move(propertyId: string, id: string, postingId: string, body: unknown) {
    const i = parse(MoveCharge, body);
    return this.tdb.tx(async (trx) => {
      await this.stay(trx, propertyId, id);
      const bills = await this.folios.stayFolios(trx, id);
      const orig = await trx.selectFrom('folio_posting').selectAll().where('id', '=', postingId).executeTakeFirst();
      const from = orig && bills.find((b) => b.id === orig.folio_id);
      if (!orig || !from) throw new NotFoundException({ code: 'NOT_FOUND', message: 'That charge is not on this stay\'s bill' });
      if (orig.posting_type !== 'CHARGE' || orig.reverses_posting_id) throw fail(422, 'NOT_A_CHARGE', 'Only a charge can be moved; its tax and discounts go with it');
      // the bill is locked before anything is checked: a correction asked for in the same moment either lands first and stops the move, or finds the charge moved
      if ((await this.folios.folioRow(trx, propertyId, from.id, true)).status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'That window is closed');
      if (await trx.selectFrom('folio_posting').select('id').where('reverses_posting_id', '=', orig.id).executeTakeFirst()) throw fail(409, 'ALREADY_REVERSED', 'That charge was reversed');
      let to: { id: string; currency: string; status: string; reservation_id: string | null; window_no: number | null };
      if (i.toFolioId) {
        const t = bills.find((b) => b.id === i.toFolioId);
        if (!t) throw fail(422, 'WINDOW_UNKNOWN', 'That is not one of this stay\'s windows');
        to = t;
      } else {
        if (i.toReservationId === id) throw fail(422, 'SAME_STAY', 'Choose a window to move it within this stay');
        const other = await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', i.toReservationId!).where('status', 'in', ['CHECKED_IN', 'CONFIRMED']).executeTakeFirst();
        const ok = other && await trx.selectFrom('reservation').select('id').where('id', '=', i.toReservationId!).where('property_id', '=', propertyId).executeTakeFirst();
        if (!ok) throw fail(422, 'STAY_NOT_OPEN', 'A charge can be moved only to a stay in the house or still to come, at this branch');
        to = await this.folios.ensureGuestFolio(trx, propertyId, i.toReservationId!);
      }
      if (to.id === from.id) throw fail(422, 'SAME_WINDOW', 'It is already on that window');
      if (to.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The bill it would go to is closed');
      if (to.currency !== from.currency) throw fail(422, 'CURRENCY_MISMATCH', 'The two bills are in different currencies');
      if (await trx.selectFrom('folio_posting').select('id').where('reverses_posting_id', '=', orig.id).executeTakeFirst()) throw fail(409, 'ALREADY_REVERSED', 'That charge was reversed');
      // what moves: the charge with the discounts given on it. A room night moves whole, as routing sends it: its room, the packages carved out of it, its extras and the
      // discount it was booked with (posted beside the room, not under it), so that neither window is left with part of a night
      const night = (await this.folios.nightPostings(trx, [from.id])).filter((x) => x.origin === 'ROOM_NIGHT');
      const key = night.find((x) => x.id === orig.id)?.ref;
      const together = key ? night.filter((x) => x.ref === key).map((x) => x.id) : [orig.id];
      const rows = await trx.selectFrom('folio_posting').selectAll().where('id', 'in', together).orderBy('seq').execute();
      const charges = rows.filter((x) => x.posting_type === 'CHARGE');
      const booked = rows.filter((x) => x.posting_type === 'DISCOUNT' && (!x.parent_posting_id || !together.includes(x.parent_posting_id)));
      // the desk asked for one of these to be corrected: moving it would take the request off the list with the wrong amount still on a bill
      const under = charges.length ? (await trx.selectFrom('folio_posting').select('id').where('parent_posting_id', 'in', charges.map((c) => c.id)).where('posting_type', '=', 'DISCOUNT').execute()).map((x) => x.id) : [];
      const asked = await trx.selectFrom('bill_correction').select('id').where('posting_id', 'in', [...together, ...under]).where('status', '=', 'REQUESTED').executeTakeFirst();
      if (asked) throw fail(409, 'CORRECTION_WAITING', 'A correction of this charge is waiting for a decision. Approve or refuse it first, then move the charge.');
      const where = i.toFolioId ? `window ${to.window_no ?? 1}` : 'another stay';
      const p = await this.folios.property(trx, propertyId);
      const sameStay = !!i.toFolioId;
      const base = { folioId: to.id, propertyId, currency: to.currency, businessDate: p.business_date, sourceType: 'WINDOW_MOVE', note: i.reason, userId: me(), noRoute: true } as const;
      const newIds = new Map<string, string>();
      for (const c of charges) {
        const kids = await trx.selectFrom('folio_posting').selectAll().where('parent_posting_id', '=', c.id).where('posting_type', '=', 'DISCOUNT').execute();
        const undone = new Set((kids.length ? await trx.selectFrom('folio_posting').select('reverses_posting_id').where('reverses_posting_id', 'in', kids.map((k) => k.id)).execute() : []).map((x) => x.reverses_posting_id));
        const disc = kids.filter((k) => !undone.has(k.id)).reduce((a, k) => a + BigInt(k.amount_minor), 0n);
        const lineId = sameStay ? c.reservation_room_id ?? undefined : undefined;
        await this.folios.reversePostingIn(trx, propertyId, c.id, me(), `Moved to ${where}: ${i.reason}`, 'MOVED');
        const newId = await this.folios.post(trx, { ...base, type: 'CHARGE', txnCode: c.txn_code, amount: BigInt(c.amount_minor), quantity: Number(c.quantity), unitPrice: c.unit_price_minor ? BigInt(c.unit_price_minor) : undefined,
          sourceRef: c.id, description: c.description ?? undefined, lineId });
        newIds.set(c.id, newId);
        if (disc < 0n) await this.folios.post(trx, { ...base, type: 'DISCOUNT', txnCode: kids[0]!.txn_code, taxAs: c.txn_code, amount: disc, parentId: newId, description: kids[0]!.description ?? 'Discount', lineId });
      }
      const room = charges.find((c) => c.txn_code === 'ROOM') ?? charges[0];
      for (const d of booked) {
        await this.folios.reversePostingIn(trx, propertyId, d.id, me(), `Moved to ${where}: ${i.reason}`, 'MOVED');
        await this.folios.post(trx, { ...base, type: 'DISCOUNT', txnCode: d.txn_code, amount: BigInt(d.amount_minor), sourceRef: d.id, parentId: room ? newIds.get(room.id) : undefined, description: d.description ?? undefined,
          lineId: sameStay ? d.reservation_room_id ?? undefined : undefined });
      }
      const newId = newIds.get(orig.id)!;
      await this.audit.record(trx, { action: 'folio.charge_moved', resourceType: 'folio_posting', resourceId: orig.id, propertyId, before: { folioId: from.id, window: from.window_no ?? 1, reservationId: id },
        after: { folioId: to.id, window: to.window_no ?? 1, reservationId: to.reservation_id, postingId: newId, amount: orig.amount_minor, ...(key ? { night: key, withIt: rows.filter((x) => x.id !== orig.id).map((x) => x.id) } : {}) }, reasonCode: 'MOVED', note: i.reason });
      return { postingId: newId, folioId: to.id };
    });
  }

  /** Cash paid out of the drawer for the guest (a taxi, a purchase), charged to the stay's bill (or the window it is routed to, or the one given). */
  async paidOut(propertyId: string, id: string, key: string | undefined, body: unknown) {
    if (!key) throw fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8–200 characters) with every paid-out, so that one sent twice pays out once');
    const i = parse(PaidOut, body);
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/reservations/${id}/paid-outs`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.paidOutIn(trx, propertyId, id, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  private async paidOutIn(trx: Trx, propertyId: string, id: string, i: z.infer<typeof PaidOut>) {
    const r = await this.stay(trx, propertyId, id);
    // held while the cash is paid out of it, as for a payment: a close waits, or this finds no open drawer (D-111)
    const session = await trx.selectFrom('cashier_session').select(['id']).where('property_id', '=', propertyId).where('user_id', '=', me()).where('status', '=', 'OPEN').forShare().executeTakeFirst();
    if (!session) throw fail(409, 'NO_OPEN_SESSION', 'Open your cashier session before paying cash out');
    const live = await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', id).where('status', '=', 'CHECKED_IN').executeTakeFirst();
    if (!live) throw fail(409, 'NOT_IN_HOUSE', 'Cash is paid out only for a guest in the house');
    const target = i.folioId ? await this.window(trx, id, i.folioId) : await this.folios.ensureGuestFolio(trx, propertyId, id);
    if (target.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'That bill is closed');
    const amount = Money.parse(i.amount, r.currency).minor;
    if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
    const p = await this.folios.property(trx, propertyId);
    const postingId = await this.folios.post(trx, { folioId: target.id, propertyId, currency: r.currency, type: 'CHARGE', txnCode: 'PAID_OUT', amount, businessDate: p.business_date, sourceType: 'PAID_OUT',
      description: `Paid out: ${i.payee}`, note: i.reason, sessionId: session.id, lineId: live.id, userId: me(), noRoute: !!i.folioId });
    const posted = await trx.selectFrom('folio_posting').select('folio_id').where('id', '=', postingId).executeTakeFirstOrThrow();
    const row = await trx.insertInto('paid_out').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, folio_id: posted.folio_id, posting_id: postingId, cashier_session_id: session.id, amount_minor: amount.toString(),
      payee: i.payee, reason: i.reason, receipt_ref: i.receiptRef ?? null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
    await this.audit.record(trx, { action: 'folio.paid_out', resourceType: 'reservation', resourceId: id, propertyId, after: { amount: amount.toString(), payee: i.payee, postingId, session: session.id }, note: i.reason });
    return { id: row.id, postingId, folioId: posted.folio_id, amount: fmt(amount, r.currency) };
  }

  async addFixed(propertyId: string, id: string, body: unknown) {
    const i = parse(NewFixedCharge, body);
    return this.tdb.tx(async (trx) => {
      const r = await this.stay(trx, propertyId, id);
      const line = await trx.selectFrom('reservation_room').select(['id', 'arrival', 'departure', 'status']).where('id', '=', i.lineId).where('reservation_id', '=', id).executeTakeFirst();
      if (!line) throw fail(422, 'LINE_UNKNOWN', 'That room is not on this booking');
      if (!['CONFIRMED', 'OPTION', 'CHECKED_IN'].includes(line.status)) throw fail(409, 'STAY_NOT_OPEN', 'This room\'s stay is over');
      const p = await this.folios.property(trx, propertyId);
      if (i.startDate < line.arrival || i.startDate >= line.departure) throw fail(422, 'DATE_OUTSIDE_STAY', `Choose a night of the stay (${line.arrival} to the night before ${line.departure})`, { field: 'startDate' });
      if (i.startDate < p.business_date) throw fail(422, 'DATE_PAST', 'A charge starts tonight or later; post a missed night as a charge on the bill', { field: 'startDate' });
      const amount = Money.parse(i.amount, r.currency).minor;
      if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      const row = await trx.insertInto('fixed_charge').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: id, reservation_room_id: line.id, txn_code: i.txnCode, description: i.description,
        amount_minor: amount.toString(), quantity: i.quantity, frequency: i.frequency, start_date: i.startDate, end_date: i.endDate ?? null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'folio.fixed_charge_added', resourceType: 'reservation', resourceId: id, propertyId, after: { ...i, amount: amount.toString() } });
      return { id: row.id };
    });
  }
  async stopFixed(propertyId: string, id: string, fcId: string) {
    return this.tdb.tx(async (trx) => {
      await this.stay(trx, propertyId, id);
      const fc = await trx.selectFrom('fixed_charge').select(['id', 'stopped_at', 'stay_extra_id']).where('id', '=', fcId).where('reservation_id', '=', id).executeTakeFirst();
      if (!fc) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Charge not found' });
      if (fc.stay_extra_id && !fc.stopped_at) throw fail(409, 'EXTRA_CHARGE', 'This charge is an extra booked with the stay: cancel the extra under Extras');
      if (fc.stopped_at) return { id: fc.id, stopped: true };
      await trx.updateTable('fixed_charge').set({ stopped_at: new Date(), stopped_by: me() }).where('id', '=', fc.id).execute();
      await this.audit.record(trx, { action: 'folio.fixed_charge_stopped', resourceType: 'reservation', resourceId: id, propertyId, after: { fixedChargeId: fc.id } });
      return { id: fc.id, stopped: true };
    });
  }

  async setCreditLimit(propertyId: string, id: string, body: unknown) {
    const i = parse(CreditLimit, body);
    return this.tdb.tx(async (trx) => {
      const r = await this.stay(trx, propertyId, id);
      const amount = i.amount === null ? null : Money.parse(i.amount, r.currency).minor;
      await trx.updateTable('reservation').set({ credit_limit_minor: amount === null ? null : amount.toString(), credit_limit_set_by: amount === null ? null : me(), credit_limit_set_at: amount === null ? null : new Date() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'reservation.credit_limit', resourceType: 'reservation', resourceId: id, propertyId, before: { limit: r.credit_limit_minor }, after: { limit: amount?.toString() ?? null } });
      return { limit: amount === null ? null : fmt(amount, r.currency) };
    });
  }

  /** Stays in the house whose bills (all windows) have run past their credit limit: on Today for the desk. */
  async creditWatch(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await sql<{ id: string; confirmation_no: string; guest: string; currency: string; limit: string; owed: string; rooms: string | null }>`
        SELECT r.id, r.confirmation_no, g.full_name AS guest, r.currency, r.credit_limit_minor::text AS limit,
          (SELECT coalesce(sum(f.balance_minor), 0) FROM folio f WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND f.folio_type IN ('GUEST','WINDOW') AND f.status <> 'VOID')::text AS owed,
          (SELECT string_agg(rm.number, ', ' ORDER BY rm.number) FROM reservation_room l JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status = 'IN_HOUSE' JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id) AS rooms
        FROM reservation r JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.credit_limit_minor IS NOT NULL
          AND EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status = 'CHECKED_IN')`.execute(trx);
      const over = rows.rows.filter((x) => BigInt(x.owed) > BigInt(x.limit));
      return { items: over.map((x) => ({ reservationId: x.id, confirmationNo: x.confirmation_no, guest: x.guest, rooms: x.rooms, limit: fmt(x.limit, x.currency), owed: fmt(x.owed, x.currency), by: fmt(BigInt(x.owed) - BigInt(x.limit), x.currency) })) };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class BillWindowsController {
  constructor(@Inject(BillWindowsService) private readonly s: BillWindowsService) {}
  @Get('reservations/:id/windows') @RequirePermission('folio.view', P)
  view(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.s.view(pid, id); }
  @Post('reservations/:id/windows') @RequirePermission('folio.post', P)
  add(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.s.addWindow(pid, id, b); }
  @Patch('reservations/:id/windows/:folioId') @RequirePermission('folio.post', P)
  edit(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('folioId', uuid()) fid: string, @Body() b: unknown) { return this.s.editWindow(pid, id, fid, b); }
  @Put('reservations/:id/routes') @RequirePermission('folio.post', P)
  routes(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.s.setRoutes(pid, id, b); }
  @Post('reservations/:id/postings/:postingId/move') @RequirePermission('folio.adjust', P) @HttpCode(200)
  move(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('postingId', uuid()) post: string, @Body() b: unknown) { return this.s.move(pid, id, post, b); }
  @Post('reservations/:id/paid-outs') @RequirePermission('folio.paid_out', P)
  paidOut(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() b: unknown) { return this.s.paidOut(pid, id, key, b); }
  @Post('reservations/:id/fixed-charges') @RequirePermission('folio.post', P)
  addFixed(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.s.addFixed(pid, id, b); }
  @Post('reservations/:id/fixed-charges/:fcId/stop') @RequirePermission('folio.post', P) @HttpCode(200)
  stopFixed(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('fcId', uuid()) fc: string) { return this.s.stopFixed(pid, id, fc); }
  @Put('reservations/:id/credit-limit') @RequirePermission('folio.credit_limit', P)
  credit(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.s.setCreditLimit(pid, id, b); }
  @Get('credit-watch') @RequirePermission('folio.view', P)
  watch(@Param('propertyId', uuid()) pid: string) { return this.s.creditWatch(pid); }
}
