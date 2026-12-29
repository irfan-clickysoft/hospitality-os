import { PmsPostingService } from '../finance/pms-posting.js';
import { ConflictException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { DB, RouteKey } from '@hos/db';
import { Money, addDays, diffDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { taxAs } from '../tax/engine.js';
import { ChargeReviewService } from '../charge-review/charge-review.service.js';
import { TaxService } from '../tax/tax.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import type * as S from './schemas.js';
import { SYSTEM_CODES } from './txn-codes.js';
import { loadRefundRequests } from './refund-request-view.js';
import { correctionNo, loadBillCorrections } from './bill-correction-view.js';
import { openRejections } from './open-rejections.js';
import { chargedUntil, leavingChoices, leavingDates } from './leaving-date.js';
import { nightParts, nightTaxLines, readSnap } from '../rates/package-split.js';
import { chargeDays } from '../rates/extras-plan.js';

export type Trx = Transaction<DB>;
export const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);

export interface PostArgs {
  folioId: string; propertyId: string; currency: string; type: 'CHARGE' | 'TAX' | 'DISCOUNT' | 'PAYMENT' | 'DEPOSIT_RECEIVED' | 'REFUND' | 'ADJUSTMENT' | 'REVERSAL';
  txnCode: string; amount: bigint; businessDate: string; sourceType: string; description?: string; quantity?: number; unitPrice?: bigint; sourceRef?: string;
  parentId?: string; reversesId?: string; paymentId?: string; sessionId?: string | null; lineId?: string; reasonCode?: string; note?: string; idempotencyKey?: string; userId?: string;
  /** The night the charge is for, when it is posted on a later day (a night caught up at check-out). A guest's tax exemption certificate is judged on it (D1 slice 4). */
  serviceDate?: string;
  /** The code the posting is taxed as, when it differs from its own (a manual discount is taxed as the charge it reduces). */
  taxAs?: string;
  /** Put it on this folio as given, even where the stay routes charges of its kind to another window (a charge moved by hand). */
  noRoute?: boolean;
  /** The kind of charge it is routed as, when it differs from its own: a package part included in the room rate goes where the room goes (D1). */
  routeAs?: string;
  /** Set only on the reversal of a tax line, so tax reports net out. */
  tax?: { code: string; versionId: string | null; rateBp: number | null; taxableMinor: bigint | null };
}

/** The kind of charge a routing instruction moves (15.27): room (with its extras and discounts), food, laundry, minibar, transport, paid-outs, or anything else. */
export function routeKey(txnCode: string): RouteKey {
  if (txnCode === 'ROOM' || txnCode === 'ROOM_EXTRAS' || txnCode === 'ROOM_DISCOUNT') return 'ROOM';
  if (txnCode === 'FNB' || txnCode === 'FNB_DIGITAL') return 'FNB';
  if (txnCode === 'LAUNDRY' || txnCode === 'MINIBAR' || txnCode === 'PAID_OUT') return txnCode;
  if (txnCode.startsWith('TRANSPORT')) return 'TRANSPORT';
  return 'OTHER';
}

@Injectable()
export class FolioService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(TaxService) private readonly tax: TaxService,
    @Inject(ChargeReviewService) private readonly reviews: ChargeReviewService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(PmsPostingService) private readonly pms: PmsPostingService,
  ) {}

  /**
   * What the guest still has to pay on a booking: what is on the bill now, plus the nights still to be charged with their taxes. A booking that has not arrived has an empty bill,
   * so the nights are counted from the booking itself. (Used by the payment messages and by the receipts.)
   */
  async bookingOwedIn(trx: Trx, propertyId: string, reservationId: string, residency: 'RESIDENT' | 'NON_RESIDENT'): Promise<bigint> {
    const bills = await this.stayFolios(trx, reservationId);                    // the stay's own bill and its other windows: what the booking owes is all of them
    const owed = bills.reduce((a, f) => a + BigInt(f.balance_minor), 0n);
    const lines = await trx.selectFrom('reservation_room').select(['id', 'adults', 'children', 'arrival', 'departure', 'package_parts']).where('reservation_id', '=', reservationId).where('status', 'in', ['CONFIRMED', 'OPTION', 'CHECKED_IN']).execute();
    if (!lines.length) return owed;
    const nights = await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', 'in', lines.map((l) => l.id)).execute();
    const posted = new Set(bills.length ? (await trx.selectFrom('folio_posting').select('source_ref').where('folio_id', 'in', bills.map((f) => f.id)).where('source_type', '=', 'ROOM_NIGHT').execute()).map((x) => x.source_ref) : []);
    let total = owed;
    for (const n of nights) {
      if (posted.has(`${n.reservation_room_id}:${n.business_date}`)) continue;
      const net = BigInt(n.room_minor) + BigInt(n.extras_minor) - BigInt(n.discount_minor);
      const l = lines.find((x) => x.id === n.reservation_room_id)!; const nt = { roomMinor: BigInt(n.room_minor), extrasMinor: BigInt(n.extras_minor), discountMinor: BigInt(n.discount_minor) };
      const tax = await this.tax.previewIn(trx, propertyId, { date: n.business_date, residency, reservationId, lines: nightTaxLines(nightParts(readSnap(l.package_parts), l, { date: n.business_date, ...nt }), nt) });
      total += net + tax.taxMinor;
    }
    // extras booked with the stay and other fixed charges (D1 slice 2): what they will still charge, with its tax, is owed already
    for (const c of await this.fixedPlan(trx, lines)) {
      if (c.posted) continue;
      const tax = await this.tax.previewIn(trx, propertyId, { date: c.date, residency, reservationId, lines: [{ txnCode: c.txnCode, netMinor: c.amountMinor }] });
      total += c.amountMinor + tax.taxMinor;
    }
    return total;
  }
  /**
   * Every charge the fixed charges of these stay lines make, night by night, posted or still to come: an extra booked with the stay, a package added to it,
   * parking each night. A stopped charge keeps only what it posted.
   */
  async fixedPlan(trx: Trx, lines: ReadonlyArray<{ id: string; departure: string }>) {
    if (!lines.length) return [];
    const fcs = await trx.selectFrom('fixed_charge').selectAll().where('reservation_room_id', 'in', lines.map((l) => l.id)).execute();
    if (!fcs.length) return [];
    const nights = await trx.selectFrom('stay_night').select(['reservation_room_id', 'business_date']).where('reservation_room_id', 'in', [...new Set(fcs.map((f) => f.reservation_room_id))]).orderBy('business_date').execute();
    const days = fcs.flatMap((fc) => {
      const l = lines.find((x) => x.id === fc.reservation_room_id)!;
      const ns = nights.filter((n) => n.reservation_room_id === fc.reservation_room_id).map((n) => String(n.business_date));
      return chargeDays(fc, ns, addDays(l.departure, -1)).map((date) => ({ fc, date, ref: `${fc.id}:${date}` }));
    });
    const posted = new Set(days.length ? (await trx.selectFrom('folio_posting').select('source_ref').where('source_type', '=', 'FIXED_CHARGE').where('source_ref', 'in', days.map((d) => d.ref)).execute()).map((x) => x.source_ref) : []);
    return days.filter((d) => !d.fc.stopped_at || posted.has(d.ref)).map((d) => ({ fixedChargeId: d.fc.id, extraId: d.fc.stay_extra_id, lineId: d.fc.reservation_room_id, date: d.date, txnCode: d.fc.txn_code,
      amountMinor: BigInt(d.fc.amount_minor) * BigInt(d.fc.quantity), posted: posted.has(d.ref) }));
  }
  /** The signed effect of a payment on what the guest owes: a payment or deposit lowers it, a refund raises it. */
  private payEffect(p: { kind: string; amount_minor: string }): bigint { return p.kind === 'REFUND' ? BigInt(p.amount_minor) : -BigInt(p.amount_minor); }
  /**
   * What the booking still owed once this payment counted. Stored when the payment was counted; for older payments it is worked out from today's figure by taking back
   * what came after it (later payments and refunds), so a first receipt never shows a later payment's effect.
   */
  async balanceAfterPayment(trx: Trx, propertyId: string, pay: { id: string; kind: string; status: string; amount_minor: string; created_at: unknown; balance_after_minor?: string | null; folio_id: string }): Promise<bigint | null> {
    if (pay.balance_after_minor != null) return BigInt(pay.balance_after_minor);
    const f = await trx.selectFrom('folio').select(['reservation_id']).where('id', '=', pay.folio_id).executeTakeFirst();
    if (!f?.reservation_id) return null;
    const r = await trx.selectFrom('reservation').select(['residency']).where('id', '=', f.reservation_id).executeTakeFirst(); if (!r) return null;
    let bal = await this.bookingOwedIn(trx, propertyId, f.reservation_id, r.residency);
    const others = await sql<{ kind: string; amount_minor: string; created_at: Date }>`SELECT p.kind, p.amount_minor::text, p.created_at FROM payment p JOIN folio fo ON fo.tenant_id = p.tenant_id AND fo.id = p.folio_id WHERE fo.reservation_id = ${f.reservation_id} AND p.status = 'CAPTURED' AND p.id <> ${pay.id}`.execute(trx);
    const mine = new Date(pay.created_at as never).getTime();
    for (const o of others.rows) if (new Date(o.created_at).getTime() > mine) bal -= this.payEffect(o);        // take back what came after this payment
    if (pay.status !== 'CAPTURED') bal += this.payEffect(pay);                                                  // not counted yet: show it as if it were
    return bal;
  }

  async property(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['id', 'code', 'currency', 'business_date']).where('id', '=', id).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }
  async folioRow(trx: Trx, propertyId: string, folioId: string, lock = false) {
    let q = trx.selectFrom('folio').selectAll().where('id', '=', folioId).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const f = await q.executeTakeFirst();
    if (!f) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Folio not found' });
    return f;
  }

  /** The one guest folio of a reservation, created on first need (deposit, check-in, penalty). */
  async ensureGuestFolio(trx: Trx, propertyId: string, reservationId: string) {
    const existing = await trx.selectFrom('folio').selectAll().where('reservation_id', '=', reservationId).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst();
    if (existing) return existing;
    const r = await trx.selectFrom('reservation').select(['guest_id', 'currency', 'company_id']).where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
    const p = await this.property(trx, propertyId);
    const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, 'folio', 1)
      ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
    try {
      return await trx.insertInto('folio').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, folio_no: `${p.code}-F${seq.padStart(6, '0')}`, folio_type: 'GUEST',
        reservation_id: reservationId, guest_id: r.guest_id, company_id: r.company_id, currency: r.currency } as never).returningAll().executeTakeFirstOrThrow();
    } catch (e) {
      if ((e as { code?: string }).code === '23505') return trx.selectFrom('folio').selectAll().where('reservation_id', '=', reservationId).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirstOrThrow();
      throw e;
    }
  }

  /** The only way money moves. Appends to the immutable ledger; the folio balance moves with it inside the database. */
  async post(trx: Trx, a: PostArgs): Promise<string> {
    const to = await this.routeOf(trx, a);
    if (to) a = { ...a, folioId: to };
    const row = await trx.insertInto('folio_posting').values({
      tenant_id: currentTenant().tenantId, property_id: a.propertyId, folio_id: a.folioId, posting_type: a.type, txn_code: a.txnCode, description: a.description ?? null,
      amount_minor: a.amount.toString(), currency: a.currency, quantity: String(a.quantity ?? 1), unit_price_minor: a.unitPrice?.toString() ?? null, business_date: a.businessDate,
      source_type: a.sourceType, source_ref: a.sourceRef ?? null, parent_posting_id: a.parentId ?? null, reverses_posting_id: a.reversesId ?? null, payment_id: a.paymentId ?? null,
      cashier_session_id: a.sessionId ?? null, reservation_room_id: a.lineId ?? null, reason_code: a.reasonCode ?? null, note: a.note ?? null, idempotency_key: a.idempotencyKey ?? null,
      created_by: a.userId ?? currentTenant().actorId ?? null,
      tax_code: a.tax?.code ?? null, tax_version_id: a.tax?.versionId ?? null, tax_rate_bp: a.tax?.rateBp ?? null, taxable_minor: a.tax?.taxableMinor?.toString() ?? null,
    } as never).returning('id').executeTakeFirstOrThrow();
    await this.pms.onFolioPosting(trx, row.id);
    if (a.type === 'CHARGE') await this.reviews.openFor(trx, { postingId: row.id, folioId: a.folioId, propertyId: a.propertyId, txnCode: a.txnCode, amount: a.amount, currency: a.currency, description: a.description });
    if (a.type === 'CHARGE' || a.type === 'DISCOUNT') await this.tax.applyToPosting(trx, { id: row.id, folioId: a.folioId, propertyId: a.propertyId, txnCode: a.taxAs ?? taxAs(a.txnCode), amount: a.amount, date: a.businessDate, serviceDate: a.serviceDate, lineId: a.lineId, currency: a.currency, userId: a.userId });
    return row.id;
  }

  /**
   * Bill windows (15.02, 15.27): a charge or discount posted to a stay's own bill goes to the window the stay routes its kind to, if that window is open.
   * A discount or tax on a charge always follows the charge.
   */
  private async routeOf(trx: Trx, a: PostArgs): Promise<string | null> {
    if (a.noRoute || (a.type !== 'CHARGE' && a.type !== 'DISCOUNT')) return null;
    if (a.parentId) {
      const parent = await trx.selectFrom('folio_posting').select('folio_id').where('id', '=', a.parentId).executeTakeFirst();
      return parent && parent.folio_id !== a.folioId ? parent.folio_id : null;
    }
    const r = await sql<{ folio_id: string }>`SELECT r.folio_id FROM folio f
      JOIN folio_route r ON r.tenant_id = f.tenant_id AND r.reservation_id = f.reservation_id AND r.route_key = ${routeKey(a.routeAs ?? a.txnCode)}
      JOIN folio w ON w.tenant_id = r.tenant_id AND w.id = r.folio_id AND w.status = 'OPEN'
      WHERE f.tenant_id = ${currentTenant().tenantId} AND f.id = ${a.folioId} AND f.folio_type = 'GUEST'`.execute(trx);
    return r.rows[0]?.folio_id ?? null;
  }
  /** Every bill of a stay that is not void: its own bill (window 1) and its other windows. */
  async stayFolios(trx: Trx, reservationId: string) {
    return trx.selectFrom('folio').selectAll().where('reservation_id', '=', reservationId).where('folio_type', 'in', ['GUEST', 'WINDOW']).where('status', '<>', 'VOID').orderBy(sql`coalesce(window_no, 1)`).execute();
  }

  // ───────────── room nights ─────────────
  /**
   * Posts the room charges of a stay line for every night up to and including `upTo` that is not on the folio yet. Safe to repeat (the ledger has one
   * room charge per night per code). The nightly audit will call this for each in-house line; check-out calls it to catch up anything missed.
   */
  async postRoomNights(trx: Trx, propertyId: string, line: { id: string; reservation_id: string }, upTo: string, userId?: string): Promise<{ posted: number; total: bigint }> {
    const p = await this.property(trx, propertyId);
    const folio = await this.ensureGuestFolio(trx, propertyId, line.reservation_id);
    await this.folioRow(trx, propertyId, folio.id, true);
    const nights = await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', '=', line.id).where('business_date', '<=', upTo).orderBy('business_date').execute();
    if (!nights.length) return { posted: 0, total: 0n };
    const stay = await trx.selectFrom('reservation_room').select(['adults', 'children', 'arrival', 'departure', 'package_parts', 'day_use_from']).where('id', '=', line.id).executeTakeFirstOrThrow();
    const snap = readSnap(stay.package_parts);
    const done = new Set((await trx.selectFrom('folio_posting').select('source_ref').where('source_type', '=', 'ROOM_NIGHT')   // on any of the stay's windows: the room may be routed to another
      .where('source_ref', 'in', nights.map((n) => `${line.id}:${n.business_date}`)).execute()).map((x) => x.source_ref));
    // D4 slice 3: a guest sharing the room pays their share of each night (room, the packages the rate includes, the extra-person charge and the room
    // discount) on a bill of their own, a window of the stay; the rest stays where the room is routed. A share ended, or a bill no longer open, takes no more.
    const sharers = await trx.selectFrom('room_share as s').innerJoin('folio as f', (j) => j.onRef('f.id', '=', 's.folio_id').onRef('f.tenant_id', '=', 's.tenant_id'))
      .select(['s.id', 's.folio_id', 's.share_bp']).where('s.reservation_room_id', '=', line.id).where('s.ended_at', 'is', null).where('s.share_bp', '>', 0)
      .where('f.status', '=', 'OPEN').where('f.currency', '=', folio.currency).orderBy('s.created_at').execute();
    for (const x of sharers) await this.folioRow(trx, propertyId, x.folio_id, true);
    let posted = 0, total = 0n;
    for (const n of nights) {
      const ref = `${line.id}:${n.business_date}`;
      if (done.has(ref)) continue;
      const date = p.business_date;                                                             // always the open day: a night that was never audited never lands on a closed date, nor one the audit has not reached on a date still to come
      const base = { folioId: folio.id, propertyId, currency: folio.currency, businessDate: date, serviceDate: n.business_date, sourceType: 'ROOM_NIGHT', sourceRef: ref, lineId: line.id, userId, note: n.business_date !== p.business_date ? `Night of ${n.business_date}` : undefined };
      const room = BigInt(n.room_minor), extras = BigInt(n.extras_minor), disc = BigInt(n.discount_minor);
      // the packages the rate includes (D1) are carved out of the room: each part to its own charge code, routed with the room, so the night costs the same
      const parts = nightParts(snap, stay, { date: n.business_date, roomMinor: room, discountMinor: disc });
      const roomLeft = room - parts.reduce((a, x) => a + x.amount, 0n);
      // the booking's own part keeps the night's reference, so a night always shows as charged; the sharers' parts are ROOM_SHARE postings of their share.
      // If the sharers take all of it, the first of them carries the reference instead.
      const split = async (x: Omit<PostArgs, keyof typeof base>) => {
        const neg = x.amount < 0n, abs = neg ? -x.amount : x.amount, sign = (v: bigint) => (neg ? -v : v);
        let left = abs;
        const parts: Array<{ sh: (typeof sharers)[number]; amount: bigint }> = [];
        for (const sh of sharers) {
          let part = (abs * BigInt(sh.share_bp) + 5000n) / 10000n;
          if (part > left) part = left;                                       // rounding never makes the parts more than the whole
          if (part === 0n) continue;
          left -= part; parts.push({ sh, amount: part });
        }
        if (left > 0n) await this.post(trx, { ...base, ...x, amount: sign(left) });
        let refTaken = left > 0n;
        for (const { sh, amount } of parts) {
          await this.post(trx, { ...base, ...x, folioId: sh.folio_id, noRoute: true, amount: sign(amount), description: `${x.description} (shared room, ${sh.share_bp / 100}%)`,
            ...(refTaken ? { sourceType: 'ROOM_SHARE', sourceRef: `${sh.id}:${n.business_date}` } : {}) });
          refTaken = true;
        }
      };
      if (roomLeft > 0n) await split({ type: 'CHARGE', txnCode: 'ROOM', amount: roomLeft, description: `Room ${n.business_date}` });
      for (const x of parts) await split({ type: 'CHARGE', txnCode: x.txnCode, routeAs: 'ROOM', amount: x.amount, description: `${x.names.join(', ')} ${n.business_date}` });
      if (extras > 0n) await split({ type: 'CHARGE', txnCode: 'ROOM_EXTRAS', amount: extras, description: `Room extras ${n.business_date}` });
      if (disc > 0n) await split({ type: 'DISCOUNT', txnCode: 'ROOM_DISCOUNT', amount: -disc, description: n.source === 'SHORT_STAY' ? `Short stay: part of the night ${n.business_date}` : stay.day_use_from ? `Day use: part of the night ${n.business_date}` : `Room discount ${n.business_date}` });
      posted++; total += room + extras - disc;
    }
    await this.postFixedCharges(trx, propertyId, folio, line.id, nights.map((n) => n.business_date), addDays(stay.departure, -1), p.business_date, userId);
    return { posted, total };
  }
  /**
   * Fixed charges (09.15): each night of the stay up to the one being charged gets every running charge of the room, or the one-off charge on its day.
   * Keyed by charge and night, so the night audit and check-out can both call it. An extra booked with the stay (D1 slice 2) is a fixed charge too: its bill line
   * carries the day of the service, which for a drop-off on the day the guest leaves is the day after the night it is charged with.
   */
  private async postFixedCharges(trx: Trx, propertyId: string, folio: { id: string; currency: string }, lineId: string, nights: string[], lastNight: string, businessDate: string, userId?: string) {
    if (!nights.length) return;
    const fcs = await trx.selectFrom('fixed_charge as f').leftJoin('stay_extra as x', 'x.id', 'f.stay_extra_id').selectAll('f').select(['x.service_date', 'x.kind as extra_kind'])
      .where('f.reservation_room_id', '=', lineId).orderBy('f.created_at').orderBy('f.description').orderBy('f.id').execute();   // oldest first; a package's parts, made together, by name
    if (!fcs.length) return;
    for (const fc of fcs) {
      if (fc.stopped_at) continue;                                               // a stopped charge keeps what it already charged and charges nothing more, tonight included
      const days = chargeDays(fc, nights, lastNight);
      for (const d of days) {
        const ref = `${fc.id}:${d}`;
        if (await trx.selectFrom('folio_posting').select('id').where('source_type', '=', 'FIXED_CHARGE').where('source_ref', '=', ref).executeTakeFirst()) continue;
        const amount = BigInt(fc.amount_minor) * BigInt(fc.quantity);
        await this.post(trx, { folioId: folio.id, propertyId, currency: folio.currency, businessDate, type: 'CHARGE', txnCode: fc.txn_code, amount, quantity: fc.quantity, unitPrice: BigInt(fc.amount_minor),
          description: `${fc.description} (${fc.service_date && fc.extra_kind !== 'PACKAGE' ? String(fc.service_date) : d})`, sourceType: 'FIXED_CHARGE', sourceRef: ref, serviceDate: d, lineId, userId, note: d !== businessDate ? `Night of ${d}` : undefined });
      }
    }
  }

  // ───────────── read ─────────────
  async forReservation(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const res = await trx.selectFrom('reservation').select(['id', 'confirmation_no', 'currency']).where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
      const folio = await trx.selectFrom('folio').selectAll().where('reservation_id', '=', reservationId).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst();
      const cur = res.currency;
      const lines = await trx.selectFrom('reservation_room').select(['id', 'status', 'arrival', 'departure', 'total_minor']).where('reservation_id', '=', reservationId).execute();
      const live = lines.filter((l) => l.status === 'CHECKED_IN');
      const postings = folio ? await trx.selectFrom('folio_posting').selectAll().where('folio_id', '=', folio.id).orderBy('seq').execute() : [];
      // a line moved here from another bill window is a copy: what it began as (a charge staff typed in, a fee) decides what may be done with it
      const moved = postings.filter((x) => x.source_type === 'WINDOW_MOVE').map((x) => x.id);
      const originOf = new Map(moved.length ? (await sql<{ id: string; source_type: string }>`WITH RECURSIVE c AS (
          SELECT p.id AS start, p.source_type, p.source_ref, 0 AS depth FROM folio_posting p WHERE p.tenant_id = ${currentTenant().tenantId} AND p.id = ANY(${moved}::uuid[])
          UNION ALL
          SELECT c.start, o.source_type, o.source_ref, c.depth + 1 FROM c JOIN folio_posting o ON o.tenant_id = ${currentTenant().tenantId} AND o.id = (CASE WHEN c.source_type = 'WINDOW_MOVE' THEN c.source_ref::uuid END)
           WHERE c.depth < 20)
        SELECT start AS id, source_type FROM c WHERE source_type <> 'WINDOW_MOVE'`.execute(trx)).rows.map((x) => [x.id, x.source_type] as const) : []);
      const payments = folio ? await trx.selectFrom('payment').selectAll().where('folio_id', '=', folio.id).orderBy('created_at').execute() : [];
      // the hotel account each transfer or card payment went into, so whoever reads the bill sees it without opening the slip
      const accIds = [...new Set(payments.map((x) => x.payment_account_id).filter((x): x is string => !!x))];
      const accts = new Map((accIds.length ? await trx.selectFrom('payment_account').select(['id', 'name', 'bank_name', sql<string | null>`coalesce(last4, right(account_number, 4), right(iban, 4))`.as('last4')]).where('id', 'in', accIds).execute() : []).map((x) => [x.id, x]));
      // the rejected payments somebody still has to act on, by the same rule as the bell
      const rejOpen = new Set(folio && payments.some((x) => x.status === 'REJECTED') ? (await openRejections(trx, this, propertyId, sql`p.folio_id = ${folio.id}`)).map((x) => x.id) : []);
      // who cancelled a payment entered by mistake, by name: the bill keeps showing it
      const voiders = [...new Set(payments.map((x) => x.voided_by).filter((x): x is string => !!x))];
      const online = new Set((payments.length ? await trx.selectFrom('online_payment_request').select('payment_id').where('payment_id', 'in', payments.map((x) => x.id)).execute() : []).map((x) => x.payment_id));      // paid by the guest through a gateway: refunded, never cancelled
      const voiderName = new Map((voiders.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', voiders).execute() : []).map((x) => [x.id, x.full_name]));
      const posted = new Set(live.length ? (await trx.selectFrom('folio_posting').select('source_ref').where('source_type', '=', 'ROOM_NIGHT').where('reservation_room_id', 'in', live.map((l) => l.id)).execute()).map((x) => x.source_ref) : []);   // on any window
      const nights = live.length ? await trx.selectFrom('stay_night').select(['reservation_room_id', 'business_date', 'total_minor']).where('reservation_room_id', 'in', live.map((l) => l.id)).orderBy('business_date').execute() : [];
      // room charges routed to another window (15.27) are owed there, not on this bill: its figures leave them out and say where they go
      const roomTo = folio ? (await sql<{ no: number }>`SELECT w.window_no AS no FROM folio_route r JOIN folio w ON w.tenant_id = r.tenant_id AND w.id = r.folio_id AND w.status = 'OPEN'
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.reservation_id = ${reservationId} AND r.route_key = 'ROOM'`.execute(trx)).rows[0]?.no ?? null : null;
      const unposted = roomTo ? [] : nights.filter((n) => !posted.has(`${n.reservation_room_id}:${n.business_date}`));
      const due = unposted.filter((n) => n.business_date <= p.business_date);
      // what check-out today would charge: a guest leaving before the booked date pays only the nights before today (the night of the day they leave is not stayed), and never less than one night.
      // "Today" is the day the guest leaves, not the business date: with the night audit still to be run, last night is charged all the same
      const leaves = await leavingDates(trx, propertyId, live.map((l) => l.id), this.clock.now());
      const before = (l: { id: string; arrival: string; departure: string }, date: string) => unposted.filter((n) => n.reservation_room_id === l.id && n.business_date < chargedUntil(date, l));
      const leavingToday = live.flatMap((l) => before(l, leaves.get(l.id)!));
      const sum = (xs: Array<{ total_minor: string }>) => xs.reduce((a, x) => a + BigInt(x.total_minor), 0n);
      const reversed = new Set(postings.filter((x) => x.reverses_posting_id).map((x) => x.reverses_posting_id));
      const balance = BigInt(folio?.balance_minor ?? '0');
      // each room still in the house, by itself: one room may leave while the others stay, and then only its own nights are added to the bill
      const lineOf = new Map(postings.map((x) => [x.id, x.reservation_room_id]));                     // a reversal or a tax belongs to the room of the entry it is about
      const roomOf = (x: { reservation_room_id: string | null; reverses_posting_id: string | null; parent_posting_id: string | null }) => x.reservation_room_id ?? lineOf.get(x.reverses_posting_id ?? '') ?? lineOf.get(x.parent_posting_id ?? '') ?? null;
      const charged = (lineId: string) => postings.filter((x) => x.posting_type !== 'PAYMENT' && !x.payment_id && roomOf(x) === lineId).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
      const of = (xs: typeof nights, lineId: string) => fmt(sum(xs.filter((n) => n.reservation_room_id === lineId)), cur);
      return {
        reservationId, confirmationNo: res.confirmation_no,
        folio: folio ? { id: folio.id, folioNo: folio.folio_no, status: folio.status, closedAt: folio.closed_at, currency: cur, balance: fmt(balance, cur), version: folio.version } : null,
        roomChargesToWindow: roomTo,
        projection: { unpostedDue: fmt(sum(due), cur), unpostedRemainingStay: fmt(sum(unposted), cur), balanceAfterDue: fmt(balance + sum(due), cur), balanceAtEndOfStay: fmt(balance + sum(unposted), cur), unpostedNights: unposted.length,
          leavingTodayDue: fmt(sum(leavingToday), cur), balanceLeavingToday: fmt(balance + sum(leavingToday), cur),
          rooms: live.map((l) => ({ lineId: l.id, charged: fmt(charged(l.id), cur), unpostedRemainingStay: of(unposted, l.id), leavingTodayDue: of(leavingToday, l.id),
            leavesOn: leaves.get(l.id)!, leaveChoices: leavingChoices(leaves.get(l.id)!, p.business_date, l).map((d) => ({ date: d, nights: diffDays(d, l.arrival), due: fmt(sum(before(l, d)), cur) })) })) },
        // refunds and voids asked for on this bill: open ones first is the order they were asked in, newest first
        requests: folio ? await loadRefundRequests(trx, sql`AND q.folio_id = ${folio.id}`, currentTenant().actorId ?? null, 50) : [],
        // lines the desk says are wrong, newest first
        corrections: folio ? await loadBillCorrections(trx, sql`AND q.folio_id = ${folio.id}`, currentTenant().actorId ?? null, 50) : [],
        postings: postings.map((x) => ({ id: x.id, lineId: roomOf(x), type: x.posting_type, txnCode: x.txn_code, description: x.description, amount: fmt(x.amount_minor, cur), quantity: Number(x.quantity), businessDate: x.business_date, postedAt: x.posted_at,
          sourceType: x.source_type, origin: originOf.get(x.id) ?? x.source_type, parentId: x.parent_posting_id, reversesId: x.reverses_posting_id, reversed: reversed.has(x.id), paymentId: x.payment_id, reason: x.note, createdBy: x.created_by })),
        payments: payments.map((x) => { const a = x.payment_account_id ? accts.get(x.payment_account_id) : undefined; return { ...this.paymentView(x, cur), needsAction: rejOpen.has(x.id), online: online.has(x.id), voidedByName: x.voided_by ? voiderName.get(x.voided_by) ?? null : null, account: a ? { name: a.name, bankName: a.bank_name, last4: a.last4 } : null }; }),
      };
    });
  }
  paymentView(x: { receipt_no?: string | null; id: string; kind: string; method: string; status: string; amount_minor: string; reference: string | null; card_last4: string | null; approval_code: string | null; counterparty: string | null; note: string | null; business_date: string; created_by: string; created_at: Date; verified_by: string | null; refund_of_payment_id: string | null; void_reason: string | null; cashier_session_id: string | null; tendered_currency?: string | null; tendered_minor?: string | null; fx_rate?: string | null; change_minor?: string | null }, cur: string) {
    return { id: x.id, receiptNo: x.receipt_no ?? null, kind: x.kind, method: x.method, status: x.status, amount: fmt(x.amount_minor, cur), reference: x.reference, cardLast4: x.card_last4, approvalCode: x.approval_code, counterparty: x.counterparty,
      note: x.note, businessDate: x.business_date, createdBy: x.created_by, createdAt: x.created_at, verifiedBy: x.verified_by, refundOf: x.refund_of_payment_id, voidReason: x.void_reason, cashierSessionId: x.cashier_session_id,
      // paid in foreign cash (D6): what was handed over, the rate it was taken at, and the change given back in the bill's currency
      foreign: x.tendered_currency ? { currency: x.tendered_currency, amount: fmt(x.tendered_minor!, x.tendered_currency), rate: x.fx_rate!.includes('.') ? x.fx_rate!.replace(/0+$/, '').replace(/\.$/, '') : x.fx_rate!, change: fmt(x.change_minor ?? '0', cur) } : null };
  }

  // ───────────── manual charges, discounts, reversals ─────────────
  /** With a `key`, the same request sent twice (the connection dropped before the answer came) is one charge: the second gets the first one's answer. */
  async charge(propertyId: string, folioId: string, userId: string, i: z.infer<typeof S.ManualCharge>, key?: string) {
    const idempotencyKey = key ? `chg:${folioId}:${key}` : undefined;
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const f = await this.folioRow(trx, propertyId, folioId, true);
      const unit = Money.parse(i.amount, f.currency).minor;
      const qtyMilli = BigInt(Math.round(i.quantity * 1000));
      const total = (unit * qtyMilli + 500n) / 1000n;
      if (idempotencyKey) {
        const prior = await trx.selectFrom('folio_posting').select(['id', 'amount_minor', 'txn_code', 'unit_price_minor', 'quantity', 'created_by']).where('idempotency_key', '=', idempotencyKey).executeTakeFirst();
        // the same request sent again gets the first answer; another charge under the same key, or someone else's, is a mistake in the caller and is not taken as done
        if (prior && (prior.txn_code !== i.txnCode || BigInt(prior.amount_minor) !== total || BigInt(prior.unit_price_minor ?? -1) !== unit || BigInt(Math.round(Number(prior.quantity) * 1000)) !== qtyMilli || prior.created_by !== userId))
          throw fail(422, 'IDEMPOTENCY_KEY_REUSED', 'This request key was already used for another charge. Send the new charge with a new key.');
        if (prior) return { postingId: prior.id, total: fmt(prior.amount_minor, f.currency), balance: fmt(f.balance_minor, f.currency), replayed: true };
      }
      if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
      if (total <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The charge must be more than zero');
      const d = await this.authz.check(userId, { permission: 'folio.post', scope: { propertyId }, amountMinor: total });
      if (d.effect !== 'ALLOW') throw fail(403, 'APPROVAL_REQUIRED', 'This charge is above your posting limit and needs a manager');
      const id = await this.post(trx, { folioId, propertyId, currency: f.currency, type: 'CHARGE', txnCode: i.txnCode, amount: total, quantity: i.quantity, unitPrice: unit, businessDate: p.business_date,
        sourceType: 'MANUAL', description: i.description, note: i.note ?? undefined, userId, idempotencyKey });
      await this.audit.record(trx, { action: 'folio.charge', resourceType: 'folio', resourceId: folioId, propertyId, after: { postingId: id, txnCode: i.txnCode, total: total.toString() } });
      await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: folioId, eventType: 'FolioPosted', propertyId, businessDate: p.business_date, payload: { folioId, postingId: id, txnCode: i.txnCode, amountMinor: total.toString(), currency: f.currency } });
      return { postingId: id, total: fmt(total, f.currency), balance: fmt((await this.folioRow(trx, propertyId, folioId)).balance_minor, f.currency) };
    });
  }

  async discount(propertyId: string, folioId: string, postingId: string, userId: string, i: z.infer<typeof S.DiscountPosting>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const f = await this.folioRow(trx, propertyId, folioId, true);
      if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
      const orig = await trx.selectFrom('folio_posting').selectAll().where('id', '=', postingId).where('folio_id', '=', folioId).executeTakeFirst();
      if (!orig) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Posting not found' });
      if (orig.posting_type !== 'CHARGE') throw fail(422, 'NOT_DISCOUNTABLE', 'Only charges can be discounted');
      if (await trx.selectFrom('folio_posting').select('id').where('reverses_posting_id', '=', postingId).executeTakeFirst()) throw fail(409, 'ALREADY_REVERSED', 'This charge was reversed');
      const bp = BigInt(Math.round(i.pct * 100));
      const prior = await this.discountsOn(trx, [postingId]);
      const amount = (BigInt(orig.amount_minor) * bp) / 10000n;
      if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'That discount rounds to nothing');
      // the limit is on everything taken off, so that a second discount on the same charge, or on a room already booked at a discount, is no way round it
      const all = await this.cutWith(trx, orig, amount, prior);
      const d = await this.authz.check(userId, { permission: 'folio.post', scope: { propertyId }, discountPct: Math.max(i.pct, all) });
      if (d.effect !== 'ALLOW') throw fail(403, 'APPROVAL_REQUIRED', all > i.pct ? `With what was already taken off, this comes to ${all}%. That is above your limit and needs a manager.` : 'This discount is above your limit and needs a manager', { discountPct: Math.max(i.pct, all) });
      if (prior + amount > BigInt(orig.amount_minor)) throw fail(422, 'DISCOUNT_TOO_LARGE', 'Discounts on this charge would exceed the charge');
      const id = await this.post(trx, { folioId, propertyId, currency: f.currency, type: 'DISCOUNT', txnCode: 'DISCOUNT', amount: -amount, businessDate: p.business_date, sourceType: 'MANUAL', parentId: postingId,
        description: `Discount ${i.pct}% on ${orig.description ?? orig.txn_code}`, reasonCode: i.code ?? 'DISCOUNT', note: i.reason, userId, taxAs: taxAs(orig.txn_code) });
      await this.audit.record(trx, { action: 'folio.discount', resourceType: 'folio', resourceId: folioId, propertyId, after: { postingId: id, parent: postingId, pct: i.pct, amount: amount.toString() }, reasonCode: 'DISCOUNT', note: i.reason });
      return { postingId: id, discount: fmt(amount, f.currency), balance: fmt((await this.folioRow(trx, propertyId, folioId)).balance_minor, f.currency) };
    });
  }

  /** What the discounts given on these charges come to, leaving out those taken back. */
  private async discountsOn(trx: Trx, postingIds: string[]): Promise<bigint> {
    const r = await sql<{ s: string }>`SELECT coalesce(-sum(d.amount_minor), 0)::text AS s FROM folio_posting d WHERE d.parent_posting_id = ANY(${postingIds}::uuid[]) AND d.posting_type = 'DISCOUNT'
      AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.reverses_posting_id = d.id)`.execute(trx);
    return BigInt(r.rows[0]!.s);
  }
  /** Everything taken off a charge once `amount` more is, in percent. A room night counts as one: its room, its extras and the discount it was booked with. What a short stay was not charged for is no discount. */
  private async cutWith(trx: Trx, orig: Selectable<DB['folio_posting']>, amount: bigint, prior: bigint): Promise<number> {
    let base = BigInt(orig.amount_minor), off = prior + amount;
    if (orig.source_type === 'ROOM_NIGHT' && orig.source_ref) {
      const night = await trx.selectFrom('folio_posting as p').select(['p.id', 'p.posting_type', 'p.amount_minor']).where('p.folio_id', '=', orig.folio_id).where('p.source_type', '=', 'ROOM_NIGHT').where('p.source_ref', '=', orig.source_ref)
        .where('p.posting_type', 'in', ['CHARGE', 'DISCOUNT']).where((eb) => eb.not(eb.exists(eb.selectFrom('folio_posting as x').select('x.id').whereRef('x.reverses_posting_id', '=', 'p.id')))).execute();
      const booked = night.filter((x) => x.posting_type === 'DISCOUNT').reduce((a, x) => a - BigInt(x.amount_minor), 0n); const charges = night.filter((x) => x.posting_type === 'CHARGE');
      const [lineId, date] = orig.source_ref.split(':');
      const short = booked > 0n && !!(await trx.selectFrom('stay_night').select('source').where('reservation_room_id', '=', lineId!).where('business_date', '=', date!).where('source', '=', 'SHORT_STAY').executeTakeFirst());
      base = charges.reduce((a, x) => a + BigInt(x.amount_minor), 0n) - (short ? booked : 0n);
      off = (await this.discountsOn(trx, charges.map((x) => x.id))) + amount + (short ? 0n : booked);
    }
    return base > 0n ? Number((off * 10000n) / base) / 100 : 100;
  }

  /**
   * Corrections never edit: a reversal posting cancels the original (and anything hanging off it), and the original stays visible.
   * With the right amount, a line for it is added in the same step.
   */
  async reverse(propertyId: string, folioId: string, postingId: string, userId: string, reason: string, rightAmount?: string) {
    return this.tdb.tx((trx) => this.correctIn(trx, { propertyId, folioId, postingId, userId, reason, rightAmount }));
  }
  /** Whether this line may be corrected, and what the right amount comes to. Said when the desk asks, and again when the correction is made. */
  async wrongLineIn(trx: Trx, propertyId: string, folioId: string, postingId: string, rightAmount?: string | null) {
    // the stay's rows before its bill, in the order check-out takes them: the lines a correction posts point at the stay's rooms, and taking those after
    // the bill would leave a check-out of the same stay and this correction each waiting for the other
    const head = await trx.selectFrom('folio').select('reservation_id').where('id', '=', folioId).where('property_id', '=', propertyId).executeTakeFirst();
    if (head?.reservation_id) {
      await trx.selectFrom('reservation').select('id').where('id', '=', head.reservation_id).forKeyShare().execute();
      await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', head.reservation_id).orderBy('id').forKeyShare().execute();
    }
    const f = await this.folioRow(trx, propertyId, folioId, true);
    if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
    const orig = await trx.selectFrom('folio_posting').selectAll().where('id', '=', postingId).where('folio_id', '=', folioId).executeTakeFirst();
    if (!orig) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Posting not found' });
    if (['PAYMENT', 'DEPOSIT_RECEIVED', 'REFUND', 'REVERSAL'].includes(orig.posting_type)) throw fail(422, 'USE_PAYMENT_FLOW', 'Payments are cancelled by voiding or refunding the payment, not by reversing the posting');
    // the other half is on the other bill: taking off one half would make money appear or vanish
    if (orig.source_type === 'GROUP_TRANSFER') throw fail(422, 'USE_GROUP_BILL', 'This line moved an amount between a guest’s bill and the group’s. Take it back on the group bill, so that both change.');
    if (orig.source_type === 'BRANCH_MOVE') throw fail(422, 'USE_BRANCH_MOVE', 'This is the deposit that moved between branches with the booking. The other half is on the other branch’s bill, so it cannot be taken off here.');
    if (await trx.selectFrom('folio_posting').select('id').where('reverses_posting_id', '=', postingId).executeTakeFirst()) throw fail(409, 'ALREADY_REVERSED', 'This posting was already reversed');
    let right: bigint | null = null;
    if (rightAmount !== undefined && rightAmount !== null) {
      // a typed charge moved to another window is still a typed charge: the copy there points back at it
      if (orig.posting_type !== 'CHARGE' || (await this.originOf(trx, orig)).source_type !== 'MANUAL') throw fail(422, 'RIGHT_AMOUNT_NOT_ALLOWED', 'Only a charge that staff typed in can be given another amount. Take this line off instead.');
      right = Money.parse(rightAmount, f.currency).minor;
      if (right <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The right amount must be more than zero. To remove the line, take it off the bill.', { field: 'rightAmount' });
      if (right === BigInt(orig.amount_minor)) throw fail(422, 'SAME_AMOUNT', 'That is the amount already on the bill', { field: 'rightAmount' });
      // a correction takes money off a bill and is approved by whoever approves refunds; charging more is adding a charge, which needs the right to post one
      if (right > BigInt(orig.amount_minor)) throw fail(422, 'RAISE_NOT_ALLOWED', `A correction can only lower a charge. To charge more, add a charge for the difference (${fmt(right - BigInt(orig.amount_minor), f.currency).amount}).`, { field: 'rightAmount' });
    }
    const unit = await this.nightWithIn(trx, propertyId, f, orig);
    const lines = await this.treesOf(trx, unit.map((x) => x.line.id));
    // a line moved onto the group bill is the group's to pay: taken off here, the group would still owe it and the guest would get it back as credit
    const grouped = await sql<{ n: number }>`SELECT count(*)::int AS n FROM group_transfer_line l JOIN group_transfer t ON t.tenant_id = l.tenant_id AND t.id = l.transfer_id
      WHERE l.tenant_id = ${currentTenant().tenantId} AND l.posting_id = ANY(${lines.map((x) => x.id)}::uuid[]) AND t.reversed_at IS NULL`.execute(trx);
    if (grouped.rows[0]!.n > 0) throw fail(422, 'USE_GROUP_BILL', 'This charge was moved onto the group bill. Take it back from the group bill first, then correct it here.');
    // a line on a tax invoice stays as invoiced until the invoice is credited: corrected now, the invoice would keep the wrong amount and the next one would bill the right one again
    const inv = await sql<{ number: string }>`SELECT i.number FROM invoice_posting ip JOIN invoice i ON i.tenant_id = ip.tenant_id AND i.id = ip.invoice_id
      WHERE ip.tenant_id = ${currentTenant().tenantId} AND ip.posting_id = ANY(${lines.map((x) => x.id)}::uuid[]) AND i.doc_type = 'TAX_INVOICE'
        AND NOT EXISTS (SELECT 1 FROM invoice c WHERE c.tenant_id = i.tenant_id AND c.credits_invoice_id = i.id) LIMIT 1`.execute(trx);
    if (inv.rows[0]) throw fail(409, 'LINE_INVOICED', `This line is on tax invoice ${inv.rows[0].number}. Issue a credit note for that invoice first, then correct the line.`, { invoice: inv.rows[0].number });
    // what the bill would come to: a company, the group or a booking site pays part of it, and that money must not come back to the guest as credit
    const back = right === null ? 0n : (lines.filter((x) => x.id === orig.id || x.parent_posting_id === orig.id).reduce((a, x) => a + BigInt(x.amount_minor), 0n) * right) / BigInt(orig.amount_minor);
    for (const b of new Map(unit.map((x) => [x.bill.id, x.bill])).values()) {                      // each bill the night is on, as it would come out
      const off = lines.filter((x) => x.folio_id === b.id).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
      await this.noCreditFromOthersIn(trx, b, BigInt(b.balance_minor) - off + (b.id === f.id ? back : 0n));
    }
    return { f, orig, right, unit };
  }
  /** Where a line began: a line moved between bill windows is a copy that points back at the line it replaced, perhaps through several moves. */
  async originOf(trx: Trx, p: Selectable<DB['folio_posting']>): Promise<Selectable<DB['folio_posting']>> {
    let x = p;
    for (let k = 0; k < 20 && x.source_type === 'WINDOW_MOVE' && x.source_ref; k++) {
      const up = await trx.selectFrom('folio_posting').selectAll().where('id', '=', x.source_ref).executeTakeFirst();
      if (!up) break;
      x = up;
    }
    return x;
  }
  /** The lines of these postings' trees (each with what hangs off it, however deep) that are not reversed yet: what would come off the bill. */
  private async treesOf(trx: Trx, ids: string[]): Promise<Array<{ id: string; folio_id: string; amount_minor: string; parent_posting_id: string | null }>> {
    const r = await sql<{ id: string; folio_id: string; amount_minor: string; parent_posting_id: string | null }>`WITH RECURSIVE t AS (
        SELECT p.id, p.folio_id, p.amount_minor, p.parent_posting_id FROM folio_posting p WHERE p.tenant_id = ${currentTenant().tenantId} AND p.id = ANY(${ids}::uuid[])
        UNION ALL
        SELECT k.id, k.folio_id, k.amount_minor, k.parent_posting_id FROM folio_posting k JOIN t ON k.parent_posting_id = t.id WHERE k.tenant_id = ${currentTenant().tenantId})
      SELECT DISTINCT t.id, t.folio_id, t.amount_minor::text AS amount_minor, t.parent_posting_id FROM t
       WHERE NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = ${currentTenant().tenantId} AND x.reverses_posting_id = t.id)`.execute(trx);
    return r.rows;
  }
  /**
   * A correction may leave the guest in credit only by what the guest paid on this bill (payments less refunds, a security deposit put towards it, and a deposit that came
   * with the booking from another branch). Credit beyond that is money a company, the group or a booking site was billed for: it is taken back from there first.
   */
  private async noCreditFromOthersIn(trx: Trx, f: { id: string; currency: string }, balanceAfter: bigint) {
    if (balanceAfter >= 0n) return;
    const r = await sql<{ paid: string }>`SELECT (coalesce((SELECT sum(CASE WHEN kind = 'REFUND' THEN -amount_minor ELSE amount_minor END) FROM payment WHERE tenant_id = ${currentTenant().tenantId} AND folio_id = ${f.id} AND status = 'CAPTURED'), 0)
        - coalesce((SELECT sum(p.amount_minor) FROM folio_posting p WHERE p.tenant_id = ${currentTenant().tenantId} AND p.folio_id = ${f.id} AND p.source_type IN ('BRANCH_MOVE','SECURITY_DEPOSIT')
            AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.reverses_posting_id = p.id)), 0))::text AS paid`.execute(trx);
    const paid = BigInt(r.rows[0]!.paid);
    if (-balanceAfter > paid) throw fail(409, 'BILLED_ELSEWHERE', `Part of this bill is paid by a company, the group bill or a booking site. Taking this line off would leave the guest ${fmt(-balanceAfter, f.currency).amount} in credit, more than they paid (${fmt(paid > 0n ? paid : 0n, f.currency).amount}). Take the amount back from there first.`);
  }
  async correctIn(trx: Trx, i: { propertyId: string; folioId: string; postingId: string; userId: string; reason: string; rightAmount?: string | null; requestId?: string }) {
    const p = await this.property(trx, i.propertyId);
    const { f, orig, right, unit } = await this.wrongLineIn(trx, i.propertyId, i.folioId, i.postingId, i.rightAmount);
    // a manager who puts another amount on the line answers the desk's request for another amount: it is done, with the new line, as an approver may settle on another
    // amount too (the approval answers its own). Taken off with no amount, it is turned down below.
    const asked = i.requestId || right === null ? undefined
      : await trx.selectFrom('bill_correction').select(['id', 'seq']).where('posting_id', '=', orig.id).where('status', '=', 'REQUESTED').where('right_minor', 'is not', null).executeTakeFirst();
    const keep = i.requestId ?? asked?.id;
    const ids: string[] = [];
    for (const x of unit) ids.push(...await this.reverseTreeIn(trx, p.business_date, x.bill, x.line, i.userId, i.reason, 'REVERSAL', keep));
    const newId = right === null ? null : await this.post(trx, { folioId: f.id, propertyId: i.propertyId, currency: f.currency, type: 'CHARGE', txnCode: orig.txn_code, amount: right, unitPrice: right, businessDate: p.business_date,
      sourceType: 'MANUAL', description: orig.description ?? undefined, reasonCode: 'CORRECTION', note: i.reason, userId: i.userId, lineId: orig.reservation_room_id ?? undefined, noRoute: true });   // on the bill the wrong line was on, even if charges of its kind now go to another window
    for (const id of new Set(unit.map((x) => x.bill.id))) { const b = await this.folioRow(trx, i.propertyId, id); await this.noCreditFromOthersIn(trx, b, BigInt(b.balance_minor)); }   // as it came out, tax included
    if (asked) {
      await trx.updateTable('bill_correction').set({ status: 'DONE', decided_by: i.userId, decided_at: new Date(this.clock.now()), new_posting_id: newId }).where('id', '=', asked.id).execute();
      await this.audit.record(trx, { action: 'folio.correction_done_by_reversal', resourceType: 'folio', resourceId: f.id, propertyId: i.propertyId, after: { request: correctionNo(asked.seq), postingId: orig.id, newPostingId: newId } });
    }
    await this.audit.record(trx, { action: 'folio.reverse', resourceType: 'folio', resourceId: f.id, propertyId: i.propertyId, before: { postingId: orig.id, txnCode: orig.txn_code, amount: orig.amount_minor }, after: { reversals: ids, ...(newId ? { postingId: newId, amount: right!.toString() } : {}) }, reasonCode: 'REVERSAL', note: i.reason });
    await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: f.id, eventType: 'FolioPostingReversed', propertyId: i.propertyId, businessDate: p.business_date, payload: { folioId: f.id, postingId: orig.id, reversals: ids, reason: i.reason } });
    if (newId) await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: f.id, eventType: 'FolioPosted', propertyId: i.propertyId, businessDate: p.business_date, payload: { folioId: f.id, postingId: newId, txnCode: orig.txn_code, amountMinor: right!.toString(), currency: f.currency } });
    return { reversals: ids, postingId: newId, balance: fmt((await this.folioRow(trx, i.propertyId, f.id)).balance_minor, f.currency) };
  }

  /**
   * What comes off the bill with this line. The room charge of a night the audit posted takes the whole night with it: the packages carved out of the room,
   * its extras and its discount, wherever on the stay's windows they are, so that no discount is left behind as a credit and no breakfast stays charged
   * for a night that was not. Any other line, a package part or the discount alone included, comes off on its own.
   */
  private async nightWithIn(trx: Trx, propertyId: string, f: Selectable<DB['folio']>, orig: Selectable<DB['folio_posting']>): Promise<Array<{ bill: Selectable<DB['folio']>; line: Selectable<DB['folio_posting']> }>> {
    const alone = [{ bill: f, line: orig }];
    if (orig.txn_code !== 'ROOM' || orig.posting_type !== 'CHARGE' || !f.reservation_id || !['ROOM_NIGHT', 'WINDOW_MOVE'].includes(orig.source_type ?? '')) return alone;
    const bills = await this.stayFolios(trx, f.reservation_id);
    const night = await this.nightPostings(trx, bills.map((b) => b.id));
    const mine = night.find((x) => x.id === orig.id);
    if (!mine || mine.origin !== 'ROOM_NIGHT') return alone;
    // the sharers' parts of the night (D4) are on their own windows of the stay, under their share's reference: the same room line and night
    const ids = night.filter((x) => (x.origin === 'ROOM_NIGHT' && x.ref === mine.ref) || (x.origin === 'ROOM_SHARE' && x.lineId === mine.lineId && x.night === mine.night)).map((x) => x.id);
    const found = await trx.selectFrom('folio_posting').selectAll().where('id', 'in', ids).orderBy('seq').execute();
    const set = new Set(ids);
    const out: Array<{ bill: Selectable<DB['folio']>; line: Selectable<DB['folio_posting']> }> = [];
    for (const x of [orig, ...found.filter((y) => y.id !== orig.id && (!y.parent_posting_id || !set.has(y.parent_posting_id)))]) {
      const b = x.folio_id === f.id ? f : await this.folioRow(trx, propertyId, x.folio_id, true);
      if (b.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', `Part of this night is on window ${b.window_no ?? 1}, which is closed. Reopen it first, so that the whole night comes off together.`);
      out.push({ bill: b, line: x });
    }
    return out;
  }

  /** Reverses a posting and everything that hangs off it, however deep (a discount's own tax hangs off the discount, which hangs off the charge). Parts already reversed are skipped. */
  private async reverseTreeIn(trx: Trx, businessDate: string, f: { id: string; property_id: string; currency: string }, orig: Selectable<DB['folio_posting']>, userId: string, reason: string, reasonCode: string, keep?: string): Promise<string[]> {
    const all = [orig]; const parentOf = new Map<string, string | null>([[orig.id, null]]);
    for (let k = 0; k < all.length; k++) {
      const kids = await trx.selectFrom('folio_posting').selectAll().where('parent_posting_id', '=', all[k]!.id).execute();
      for (const kid of kids) { all.push(kid); parentOf.set(kid.id, all[k]!.id); }
    }
    const already = await trx.selectFrom('folio_posting').select('reverses_posting_id').where('reverses_posting_id', 'in', all.map((x) => x.id)).execute();
    const doneIds = new Set(already.map((x) => x.reverses_posting_id));
    if (doneIds.has(orig.id)) throw fail(409, 'ALREADY_REVERSED', 'This posting was already reversed');
    const ids: string[] = []; const reversalOf = new Map<string, string>();
    for (const x of all) {
      if (doneIds.has(x.id)) continue;
      const parentReversal = parentOf.get(x.id) ? reversalOf.get(parentOf.get(x.id)!) : undefined;
      const rid = await this.post(trx, { folioId: f.id, propertyId: f.property_id, currency: f.currency, type: 'REVERSAL', txnCode: x.txn_code, amount: -BigInt(x.amount_minor), businessDate, sourceType: 'REVERSAL',
        reversesId: x.id, parentId: parentReversal, description: `Reversal: ${x.description ?? x.txn_code}`, reasonCode, note: reason, userId, lineId: x.reservation_room_id ?? undefined,
        ...(x.tax_code ? { tax: { code: x.tax_code, versionId: x.tax_version_id, rateBp: x.tax_rate_bp, taxableMinor: x.taxable_minor === null ? null : -BigInt(x.taxable_minor) } } : {}) });
      ids.push(rid); reversalOf.set(x.id, rid);
    }
    await this.answerAskedIn(trx, f.property_id, all.map((x) => x.id), userId, keep);
    return ids;
  }
  /**
   * A line the desk had asked to have corrected is off the bill now, whichever way it went, so the request is answered. It is done if it asked for the line to come off;
   * a request for another amount was not done (no line for that amount went on) and is turned down, saying so. `keep` is the request the caller answers itself.
   */
  private async answerAskedIn(trx: Trx, propertyId: string, postingIds: string[], userId: string, keep?: string) {
    const open = await trx.selectFrom('bill_correction').select(['id', 'seq', 'folio_id', 'posting_id', 'right_minor']).where('posting_id', 'in', postingIds).where('status', '=', 'REQUESTED')
      .$if(!!keep, (q) => q.where('id', '<>', keep!)).execute();
    for (const r of open) {
      const done = r.right_minor === null;
      const note = done ? null : 'The line was taken off the bill without the amount asked for. Ask again for the right amount if it is still owed.';
      await trx.updateTable('bill_correction').set({ status: done ? 'DONE' : 'REJECTED', decided_by: userId, decided_at: new Date(this.clock.now()), decision_note: note }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: done ? 'folio.correction_done_by_reversal' : 'folio.correction_closed_by_reversal', resourceType: 'folio', resourceId: r.folio_id, propertyId,
        after: { request: correctionNo(r.seq), postingId: r.posting_id }, ...(note ? { note } : {}) });
    }
  }

  /** Reverses one posting (and what hangs off it) inside the caller's transaction, dated today. Used when a closed day is reopened. */
  async reversePostingIn(trx: Trx, propertyId: string, postingId: string, userId: string, reason: string, reasonCode: string): Promise<string[]> {
    const orig = await trx.selectFrom('folio_posting').selectAll().where('id', '=', postingId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!orig) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Posting not found' });
    const p = await this.property(trx, propertyId);
    const f = await this.folioRow(trx, propertyId, orig.folio_id, true);
    if (f.status === 'CLOSED') await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null }).where('id', '=', f.id).execute();
    return this.reverseTreeIn(trx, p.business_date, f, orig, userId, reason, reasonCode);
  }

  /**
   * The charges and discounts on these bills, not reversed, that are for one night of a room: posted for the night by the night audit (ROOM_NIGHT), a sharer's part of
   * it (ROOM_SHARE, D4), a fixed charge of that night (FIXED_CHARGE), or one of those moved to another window (WINDOW_MOVE, followed back to where it began). Each with
   * where it began, its room and its night.
   */
  async nightPostings(trx: Trx, folioIds: string[]): Promise<Array<{ id: string; origin: 'ROOM_NIGHT' | 'ROOM_SHARE' | 'FIXED_CHARGE'; ref: string; lineId: string | null; night: string }>> {
    if (!folioIds.length) return [];
    const t = currentTenant().tenantId;
    const r = await sql<{ id: string; origin: 'ROOM_NIGHT' | 'ROOM_SHARE' | 'FIXED_CHARGE'; ref: string; line_id: string | null }>`WITH RECURSIVE chain AS (
        SELECT p.id AS start, p.source_type, p.source_ref, p.reservation_room_id, 0 AS depth FROM folio_posting p
         WHERE p.tenant_id = ${t} AND p.folio_id = ANY(${folioIds}::uuid[]) AND p.posting_type IN ('CHARGE','DISCOUNT') AND p.source_type IN ('ROOM_NIGHT','ROOM_SHARE','FIXED_CHARGE','WINDOW_MOVE')
           AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.reverses_posting_id = p.id)
        UNION ALL
        SELECT c.start, o.source_type, o.source_ref, o.reservation_room_id, c.depth + 1 FROM chain c
          JOIN folio_posting o ON o.tenant_id = ${t} AND o.id = (CASE WHEN c.source_type = 'WINDOW_MOVE' THEN c.source_ref::uuid END)
         WHERE c.depth < 20)
      SELECT start AS id, source_type AS origin, source_ref AS ref, reservation_room_id AS line_id FROM chain WHERE source_type IN ('ROOM_NIGHT','ROOM_SHARE','FIXED_CHARGE') AND source_ref IS NOT NULL`.execute(trx);
    return r.rows.map((x) => ({ id: x.id, origin: x.origin, ref: x.ref, lineId: x.line_id, night: x.ref.slice(x.ref.indexOf(':') + 1) }));
  }

  /** What the room nights of a stay line before `before` stand charged at on the stay's windows, before tax: the nights the audit kept the room for a guest who had not come. */
  async nightsChargedBefore(trx: Trx, reservationId: string, lineId: string, before: string): Promise<bigint> {
    const bills = await this.stayFolios(trx, reservationId);
    // a sharer's part of a night (D4) is part of what the night was charged at
    const ids = (await this.nightPostings(trx, bills.map((b) => b.id))).filter((x) => (x.origin === 'ROOM_NIGHT' || x.origin === 'ROOM_SHARE') && x.lineId === lineId && x.night < before).map((x) => x.id);
    if (!ids.length) return 0n;
    return (await trx.selectFrom('folio_posting').select('amount_minor').where('id', 'in', ids).execute()).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
  }

  /**
   * Takes off the bill the room charges (with their discounts and tax) for nights of a stay line from `from` onwards, with the fixed charges of those nights, wherever
   * on the stay's windows they are now. Normally there are none: the night audit charges a night only once it is over. They exist when a closed day was reopened and
   * the guest then left early or the check-in was undone, and when the audit charged a night it held for a late arrival who then cancelled or did not come.
   */
  async reverseNightsFromIn(trx: Trx, propertyId: string, reservationId: string, lineId: string, from: string, userId: string, reason: string): Promise<{ nights: string[]; total: bigint }> {
    const bills = await this.stayFolios(trx, reservationId);                    // a night routed or moved to another window is taken off there
    const f = bills.find((b) => b.folio_type === 'GUEST');
    if (!f) return { nights: [], total: 0n };
    // a night's part on a sharer's bill (D4) is one of them, and comes off with it
    const nightOf = new Map((await this.nightPostings(trx, bills.map((b) => b.id))).filter((x) => x.lineId === lineId && x.night >= from).map((x) => [x.id, x.night]));
    if (!nightOf.size) return { nights: [], total: 0n };
    const found = await trx.selectFrom('folio_posting').selectAll().where('id', 'in', [...nightOf.keys()]).orderBy('seq').execute();
    const late = found.filter((x) => !x.parent_posting_id || !nightOf.has(x.parent_posting_id));        // a discount given on one of them goes with it
    const done = new Set<string | null>();
    const p = await this.property(trx, propertyId);
    for (const b of bills.filter((b) => late.some((x) => x.folio_id === b.id))) {
      await this.folioRow(trx, propertyId, b.id, true);
      if (b.status === 'CLOSED') await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null }).where('id', '=', b.id).execute();
    }
    const nights = new Set<string>(); let total = 0n;
    for (const x of late) {
      if (done.has(x.id)) continue;
      await this.reverseTreeIn(trx, p.business_date, bills.find((b) => b.id === x.folio_id)!, x, userId, reason, 'NIGHT_NOT_STAYED');
      nights.add(nightOf.get(x.id)!); total += BigInt(x.amount_minor);
    }
    if (nights.size) await this.audit.record(trx, { action: 'folio.nights_not_stayed', resourceType: 'folio', resourceId: f.id, propertyId, after: { lineId, nights: [...nights].sort(), total: total.toString() }, reasonCode: 'NIGHT_NOT_STAYED', note: reason });
    return { nights: [...nights].sort(), total };
  }

  // ───────────── close / reopen ─────────────
  async closeIn(trx: Trx, propertyId: string, folioId: string, _userId: string | null) {
    const f = await this.folioRow(trx, propertyId, folioId, true);
    if (f.status === 'CLOSED') return f;
    if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio cannot be closed');
    if (BigInt(f.balance_minor) !== 0n) throw fail(409, 'BALANCE_DUE', `The folio balance is ${fmt(f.balance_minor, f.currency).amount}. Settle it before closing.`, { balance: fmt(f.balance_minor, f.currency) });
    if (f.reservation_id) {
      const open = await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', f.reservation_id).where('status', 'in', ['CHECKED_IN', 'CONFIRMED', 'OPTION']).executeTakeFirst();
      if (open) throw fail(409, 'STAY_NOT_FINISHED', 'Some rooms on this reservation are still to arrive or in the house');
    }
    await trx.updateTable('folio').set({ status: 'CLOSED', closed_at: new Date(this.clock.now()), version: sql`version + 1` as never }).where('id', '=', folioId).execute();
    await this.audit.record(trx, { action: 'folio.close', resourceType: 'folio', resourceId: folioId, propertyId });
    await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: folioId, eventType: 'FolioClosed', propertyId, payload: { folioId, reservationId: f.reservation_id } });
    return { ...f, status: 'CLOSED' as const };
  }
  async close(propertyId: string, folioId: string, userId: string) {
    return this.tdb.tx(async (trx) => { const f = await this.closeIn(trx, propertyId, folioId, userId); return { id: folioId, status: f.status }; });
  }
  async reopen(propertyId: string, folioId: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const f = await this.folioRow(trx, propertyId, folioId, true);
      if (f.status !== 'CLOSED') throw fail(409, 'FOLIO_NOT_CLOSED', 'Only a closed folio can be reopened');
      await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null, version: sql`version + 1` as never }).where('id', '=', folioId).execute();
      await this.audit.record(trx, { action: 'folio.reopen', resourceType: 'folio', resourceId: folioId, propertyId, note: reason });
      return { id: folioId, status: 'OPEN' };
    });
  }

  // ───────────── penalties (called by reservations) ─────────────
  async postPenalty(trx: Trx, propertyId: string, reservationId: string, kind: 'CANCEL_FEE' | 'NOSHOW_FEE', amount: bigint, cumulative: bigint, userId: string | null) {
    if (amount <= 0n) return;
    const p = await this.property(trx, propertyId);
    const f = await this.ensureGuestFolio(trx, propertyId, reservationId);
    await this.folioRow(trx, propertyId, f.id, true);
    if (f.status === 'CLOSED') await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null }).where('id', '=', f.id).execute();      // a late fee can follow a settled booking
    // a fee charged again after an earlier one was taken back (reinstated, or the day reopened) is a new charge, not a retry of the old one
    const undone = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM folio_posting x WHERE x.tenant_id = ${currentTenant().tenantId} AND x.folio_id = ${f.id} AND x.source_type = 'PENALTY' AND x.txn_code = ${kind}
      AND EXISTS (SELECT 1 FROM folio_posting r WHERE r.tenant_id = x.tenant_id AND r.reverses_posting_id = x.id)`.execute(trx)).rows[0]!.n;
    await this.post(trx, { folioId: f.id, propertyId, currency: f.currency, type: 'CHARGE', txnCode: kind, amount, businessDate: p.business_date, sourceType: 'PENALTY',
      idempotencyKey: `penalty:${reservationId}:${kind}:${cumulative}${undone ? `:after${undone}` : ''}`, description: SYSTEM_CODES[kind], userId: userId ?? undefined });
  }
  /** Takes the booking's cancellation and no-show fees off the bill (or only one of the two), each with its tax and any discount given on it. Those already taken off are skipped. Answers what the fees taken off came to, without tax. */
  async reversePenalties(trx: Trx, propertyId: string, reservationId: string, userId: string, reason: string, reasonCode: 'REINSTATED' | 'FEE_WAIVED' = 'REINSTATED', only?: 'CANCEL_FEE' | 'NOSHOW_FEE'): Promise<bigint> {
    const f = await trx.selectFrom('folio').selectAll().where('reservation_id', '=', reservationId).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst();
    if (!f) return 0n;
    const pen = (await trx.selectFrom('folio_posting').selectAll().where('folio_id', '=', f.id).where('source_type', '=', 'PENALTY').where('posting_type', '=', 'CHARGE').execute()).filter((x) => !only || x.txn_code === only);
    if (!pen.length) return 0n;
    const done = new Set((await trx.selectFrom('folio_posting').select('reverses_posting_id').where('reverses_posting_id', 'in', pen.map((x) => x.id)).execute()).map((x) => x.reverses_posting_id));
    const p = await this.property(trx, propertyId);
    await this.folioRow(trx, propertyId, f.id, true);
    if (f.status === 'CLOSED') await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null }).where('id', '=', f.id).execute();
    let off = 0n;
    for (const x of pen) {
      if (done.has(x.id)) continue;
      await this.reverseTreeIn(trx, p.business_date, f, x, userId, reason, reasonCode); off += BigInt(x.amount_minor);
    }
    return off;
  }
  /** What the booking's cancellation and no-show fees still come to on its bill, with their tax and less any discount given on them. Zero once they were waived or taken off. */
  async penaltyOnBill(trx: Trx, reservationId: string): Promise<bigint> {
    const r = await sql<{ v: string }>`WITH RECURSIVE live AS (
        SELECT p.id, p.amount_minor FROM folio_posting p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
          WHERE p.tenant_id = ${currentTenant().tenantId} AND f.reservation_id = ${reservationId} AND f.folio_type = 'GUEST' AND f.status <> 'VOID' AND p.source_type = 'PENALTY' AND p.posting_type = 'CHARGE'
            AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.reverses_posting_id = p.id)
        UNION ALL
        SELECT k.id, k.amount_minor FROM folio_posting k JOIN live ON k.parent_posting_id = live.id
          WHERE k.tenant_id = ${currentTenant().tenantId} AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = k.tenant_id AND x.reverses_posting_id = k.id))
      SELECT coalesce(sum(amount_minor), 0)::text AS v FROM live`.execute(trx);
    return BigInt(r.rows[0]!.v);
  }
  /**
   * A manager waives the fees after they were charged: they come off the bill, which opens again if it was closed. What the guest already paid of them becomes credit.
   * Not while the fee is somebody else's to pay: once it was moved to a company, a group bill or a booking site, taking it off here would leave the guest with credit for money they never paid.
   */
  async waivePenalties(trx: Trx, propertyId: string, reservationId: string, userId: string, reason: string) {
    const g = await trx.selectFrom('folio').select('id').where('reservation_id', '=', reservationId).where('property_id', '=', propertyId).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst();
    const f = g && await this.folioRow(trx, propertyId, g.id, true);
    const off = f ? await this.penaltyOnBill(trx, reservationId) : 0n;
    if (!f || off <= 0n) throw fail(409, 'NO_FEE_TO_WAIVE', 'There is no cancellation or no-show charge on this bill');
    const own = await sql<{ paid: string; moved: boolean }>`SELECT coalesce((SELECT sum(CASE WHEN kind = 'REFUND' THEN -amount_minor ELSE amount_minor END) FROM payment WHERE tenant_id = ${currentTenant().tenantId} AND folio_id = ${f.id} AND status = 'CAPTURED'), 0)::text AS paid,
      EXISTS (SELECT 1 FROM group_transfer_line l JOIN group_transfer t ON t.tenant_id = l.tenant_id AND t.id = l.transfer_id JOIN folio_posting p ON p.tenant_id = l.tenant_id AND p.id = l.posting_id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND p.folio_id = ${f.id} AND p.source_type = 'PENALTY' AND t.reversed_at IS NULL) AS moved`.execute(trx);
    // a claim to a booking site for this very fee: whatever else the guest paid, the fee is the site's to pay
    const claimed = await trx.selectFrom('ota_receivable').select('id').where('folio_id', '=', f.id).where('kind', 'in', ['NO_SHOW', 'LATE_CANCELLATION']).where('status', '<>', 'VOID').executeTakeFirst();
    // money moved off the bill by amount (a company, a claim for something else) pays the other charges first: the guest gets back no more than they paid
    const credit = off - BigInt(f.balance_minor);
    if (own.rows[0]!.moved || claimed || (credit > 0n && credit > BigInt(own.rows[0]!.paid))) throw fail(409, 'FEE_MOVED', 'This charge was moved to a company, a group bill or a booking site. Take it back from there first.');
    await this.reversePenalties(trx, propertyId, reservationId, userId, reason, 'FEE_WAIVED');
    return { folioId: f.id, off, balance: BigInt((await this.folioRow(trx, propertyId, f.id)).balance_minor), currency: f.currency };
  }

  // ───────────── invariants ─────────────
  /** The ledger must agree with itself. Reports problems; never repairs. */
  async checkInvariants(propertyId: string): Promise<Array<{ kind: string; detail: string }>> {
    return this.tdb.tx(async (trx) => {
      await this.property(trx, propertyId);
      const t = currentTenant().tenantId;
      const out: Array<{ kind: string; detail: string }> = [];
      const bal = await sql<{ folio_no: string; cached: string; actual: string }>`SELECT f.folio_no, f.balance_minor::text AS cached, coalesce(sum(p.amount_minor),0)::text AS actual FROM folio f
        LEFT JOIN folio_posting p ON p.tenant_id = f.tenant_id AND p.folio_id = f.id WHERE f.tenant_id = ${t} AND f.property_id = ${propertyId} GROUP BY f.tenant_id, f.id HAVING f.balance_minor <> coalesce(sum(p.amount_minor),0)`.execute(trx);
      for (const r of bal.rows) out.push({ kind: 'BALANCE_MISMATCH', detail: `${r.folio_no}: cached ${r.cached}, postings ${r.actual}` });
      const pay = await sql<{ id: string; amount: string; posted: string; kind: string }>`SELECT p.id, p.amount_minor::text AS amount, p.kind, coalesce(sum(abs(fp.amount_minor)) FILTER (WHERE fp.posting_type <> 'REVERSAL'),0)::text AS posted
        FROM payment p LEFT JOIN folio_posting fp ON fp.tenant_id = p.tenant_id AND fp.payment_id = p.id WHERE p.tenant_id = ${t} AND p.property_id = ${propertyId} AND p.status IN ('CAPTURED','VOIDED')
        GROUP BY p.tenant_id, p.id HAVING p.amount_minor <> coalesce(sum(abs(fp.amount_minor)) FILTER (WHERE fp.posting_type <> 'REVERSAL'),0)`.execute(trx);
      for (const r of pay.rows) out.push({ kind: 'PAYMENT_POSTING_MISMATCH', detail: `payment ${r.id}: amount ${r.amount}, posted ${r.posted}` });
      const unposted = await sql<{ id: string }>`SELECT p.id FROM payment p WHERE p.tenant_id = ${t} AND p.property_id = ${propertyId} AND p.status = 'VOIDED'
        AND NOT EXISTS (SELECT 1 FROM folio_posting fp WHERE fp.tenant_id = p.tenant_id AND fp.payment_id = p.id AND fp.posting_type = 'REVERSAL')`.execute(trx);
      for (const r of unposted.rows) out.push({ kind: 'VOID_WITHOUT_REVERSAL', detail: `payment ${r.id} is voided but has no reversal` });
      return out;
    });
  }
}
void ConflictException; void ForbiddenException; void UnprocessableEntityException;
