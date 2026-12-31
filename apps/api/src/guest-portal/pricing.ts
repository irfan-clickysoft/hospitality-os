import { Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { fmt } from '../companies/companies.service.js';
import { FolioService } from '../folio/folio.service.js';
import { openRejections } from '../folio/open-rejections.js';
import { TaxService } from '../tax/tax.service.js';
import { nightParts, nightTaxLines, readSnap } from '../rates/package-split.js';
import { fxById, fxOut } from '../rates/currencies.js';

type Trx = Transaction<DB>;
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

@Injectable()
export class GuestPricing {
  constructor(@Inject(TaxService) private readonly tax: TaxService, @Inject(FolioService) private readonly folios: FolioService) {}

  minor(m: { amount: string; currency: string }): bigint { return Money.parse(m.amount, m.currency).minor; }

  /** The booking's money in three figures: what it comes to with tax and anything added to the bill, what has been received, and what is still owed (less than nothing: to be paid back). */
  async money(trx: Trx, r: Selectable<DB['reservation']>, live: Array<Selectable<DB['reservation_room']>>) {
    const bills = await this.bills(trx, r.id); const pays = bills.length ? await trx.selectFrom('payment').select(['kind', 'amount_minor']).where('folio_id', 'in', bills).where('status', '=', 'CAPTURED').execute() : [];
    const paid = pays.reduce((a, p) => a + (p.kind === 'REFUND' ? -BigInt(p.amount_minor) : BigInt(p.amount_minor)), 0n);
    const balance = await this.folios.bookingOwedIn(trx, r.property_id, r.id, r.residency);
    return { total: balance + paid, paid, balance, rooms: live.length };
  }
  /** The stay's own bill and its other windows: what the booking owes is all of them (as `bookingOwedIn` counts it), so what was paid is too. */
  private async bills(trx: Trx, reservationId: string) { return (await this.folios.stayFolios(trx, reservationId)).map((f) => f.id); }

  /** A cancelled booking: the fee, if one was charged, what the guest had paid, and what is owed either way. */
  async closed(trx: Trx, r: Selectable<DB['reservation']>) {
    if (r.company_id) return null;
    const m = await this.money(trx, r, []); const fee = BigInt(r.penalty_minor) - BigInt(r.penalty_waived_minor);     // what was charged, not what was waived
    if (fee === 0n && m.paid === 0n && m.balance === 0n) return null;
    return { fee: fee > 0n ? fmt(fee, r.currency) : null, paid: fmt(m.paid, r.currency), owed: m.balance > 0n ? fmt(m.balance, r.currency) : null, refund: m.balance < 0n ? fmt(-m.balance, r.currency) : null };
  }

  /**
   * Every payment as the guest should see it, oldest first: money received, money the hotel is checking, slips they sent that the desk has not entered yet, and money paid back.
   * `left` is what remains to be paid once all of that is counted, so a guest who has sent PKR 5,000 of 60,000 sees 55,000.
   * A payment the bank did not confirm is shown only while somebody still has to act on it. Bank accounts: the bank's name and the last four digits, never more.
   */
  async payments(trx: Trx, r: Selectable<DB['reservation']>) {
    if (r.company_id) return null;
    const bills = await this.bills(trx, r.id);
    const pays = bills.length ? await trx.selectFrom('payment as p').leftJoin('payment_account as a', 'a.id', 'p.payment_account_id')
      .select(['p.id', 'p.kind', 'p.status', 'p.method', 'p.amount_minor', 'p.reference', 'p.receipt_no', 'p.business_date', 'a.name as account', 'a.kind as account_kind', 'a.bank_name', sql<string | null>`coalesce(a.last4, right(a.account_number, 4), right(a.iban, 4))`.as('last4')])
      .where('p.folio_id', 'in', bills).where('p.status', 'in', ['CAPTURED', 'PENDING_VERIFICATION', 'REJECTED']).orderBy('p.created_at').execute() : [];
    const slips = await trx.selectFrom('payment_slip as s').leftJoin('payment_account as a', 'a.id', 's.payment_account_id')
      .select(['s.id', 's.payment_id', 's.status', 's.claimed_amount_minor', 's.reference', 's.bank', 's.content_type', 's.reject_reason', 's.submitted_at', 'a.name as account', 'a.bank_name', sql<string | null>`coalesce(a.last4, right(a.account_number, 4), right(a.iban, 4))`.as('last4')])
      .where('s.reservation_id', '=', r.id).where('s.source', '=', 'GUEST').orderBy('s.submitted_at').execute();
    const rejected = pays.some((p) => p.status === 'REJECTED') ? new Set((await openRejections(trx, this.folios, r.property_id, sql`f.reservation_id = ${r.id}`)).map((x) => x.id)) : new Set<string>();
    const bank = (x: { account: string | null; bank_name: string | null; last4: string | null }, method: string) => (x.account && method !== 'CASH' ? { name: x.bank_name ?? x.account, last4: x.last4 } : null);
    const files = (id: string) => slips.filter((s) => s.payment_id === id).map((s) => ({ id: s.id, pdf: s.content_type === 'application/pdf' }));
    const items = [
      ...pays.filter((p) => p.status !== 'REJECTED' || rejected.has(p.id)).map((p) => ({ id: p.id, type: 'PAYMENT' as const, state: p.status === 'REJECTED' ? ('NOT_RECEIVED' as const) : p.kind === 'REFUND' ? (p.status === 'CAPTURED' ? ('PAID_BACK' as const) : ('PAYING_BACK' as const)) : p.status === 'CAPTURED' ? ('RECEIVED' as const) : ('CHECKING' as const),
        amount: fmt(BigInt(p.amount_minor), r.currency), on: String(p.business_date).slice(0, 10), method: p.method === 'WALLET' && p.account_kind === 'GATEWAY' ? 'ONLINE' : p.method as string, reference: p.reference, receiptNo: p.status === 'CAPTURED' ? p.receipt_no : null, bank: bank(p, p.method), fromBank: slips.find((s) => s.payment_id === p.id)?.bank ?? null, reason: null as string | null, slips: files(p.id) })),
      ...slips.filter((s) => !s.payment_id && s.status !== 'LINKED').map((s) => ({ id: s.id, type: 'SLIP' as const, state: s.status === 'REJECTED' ? ('NOT_ACCEPTED' as const) : ('CHECKING' as const), amount: s.claimed_amount_minor === null ? null : fmt(BigInt(s.claimed_amount_minor), r.currency),
        on: new Date(s.submitted_at).toISOString().slice(0, 10), method: 'BANK_TRANSFER', reference: s.reference, receiptNo: null, bank: bank(s, 'BANK_TRANSFER'), fromBank: s.bank, reason: s.reject_reason, slips: [{ id: s.id, pdf: s.content_type === 'application/pdf' }] })),
    ].sort((a, b) => a.on.localeCompare(b.on));
    const checking = pays.filter((p) => p.status === 'PENDING_VERIFICATION' && p.kind !== 'REFUND').reduce((a, p) => a + BigInt(p.amount_minor), 0n)
      + slips.filter((s) => !s.payment_id && s.status === 'SUBMITTED').reduce((a, s) => a + BigInt(s.claimed_amount_minor ?? 0), 0n);
    const balance = await this.folios.bookingOwedIn(trx, r.property_id, r.id, r.residency); const left = balance > 0n ? balance - checking : balance;
    return { items, checking: checking > 0n ? fmt(checking, r.currency) : null, left: fmt(balance > 0n && left < 0n ? 0n : left, r.currency) };
  }

  /**
   * What the stay costs the guest: each room's rate per night (nights at the same rate shown together), its discount, the taxes worked out the way the bill will charge them,
   * what has been paid and what is still owed. A stay billed to a company shows only that, since its rates are agreed with the company.
   */
  async of(trx: Trx, r: Selectable<DB['reservation']>, live: Array<Selectable<DB['reservation_room']>>) {
    if (!live.length) return null;
    const cur = r.currency;
    if (r.company_id) {
      const c = await trx.selectFrom('company').select('name').where('id', '=', r.company_id).executeTakeFirst();
      return { billedTo: 'COMPANY' as const, company: c?.name ?? null };
    }
    const [nights, plans, bills] = await Promise.all([
      trx.selectFrom('stay_night').selectAll().where('reservation_room_id', 'in', live.map((l) => l.id)).orderBy('business_date').execute(),
      trx.selectFrom('rate_plan').select(['id', 'name', 'meal_plan']).where('id', 'in', [...new Set(live.map((l) => l.rate_plan_id))]).execute(),
      this.bills(trx, r.id),
    ]);
    const taxBy = new Map<string, { code: string; rateBp: number; taxMinor: bigint }>();
    for (const n of nights) {
      const l = live.find((x) => x.id === n.reservation_room_id)!; const nt = { roomMinor: BigInt(n.room_minor), extrasMinor: BigInt(n.extras_minor), discountMinor: BigInt(n.discount_minor) };
      const t = await this.tax.previewIn(trx, r.property_id, { date: n.business_date, residency: r.residency, reservationId: r.id, lines: nightTaxLines(nightParts(readSnap(l.package_parts), l, { date: n.business_date, ...nt }), nt) });
      for (const e of t.byCode) { const k = `${e.code}:${e.rateBp}`; const x = taxBy.get(k) ?? { code: e.code, rateBp: e.rateBp, taxMinor: 0n }; x.taxMinor += e.taxMinor; taxBy.set(k, x); }
    }
    // extras booked with the stay (D1 slice 2): each with what it comes to, and its tax with the stay's
    const booked = await trx.selectFrom('stay_extra').select(['id', 'name', 'kind', 'quantity', 'service_date', 'service_time', 'details']).where('reservation_id', '=', r.id)
      .where('reservation_room_id', 'in', live.map((l) => l.id)).where('cancelled_at', 'is', null).orderBy('service_date').orderBy('created_at').execute();
    const plan = booked.length ? (await this.folios.fixedPlan(trx, live.map((l) => ({ id: l.id, departure: String(l.departure) })))).filter((c) => booked.some((x) => x.id === c.extraId)) : [];
    for (const c of plan) {
      const t = await this.tax.previewIn(trx, r.property_id, { date: c.date, residency: r.residency, reservationId: r.id, lines: [{ txnCode: c.txnCode, netMinor: c.amountMinor }] });
      for (const e of t.byCode) { const k = `${e.code}:${e.rateBp}`; const x = taxBy.get(k) ?? { code: e.code, rateBp: e.rateBp, taxMinor: 0n }; x.taxMinor += e.taxMinor; taxBy.set(k, x); }
    }
    const extras = booked.map((x) => {
      const tr = (x.details as { transfer?: { direction: string; flight: string | null; place: string | null } } | null)?.transfer;
      return { name: x.name, kind: x.kind, on: String(x.service_date), time: x.service_time ? String(x.service_time).slice(0, 5) : null, quantity: x.quantity,
        ...(tr ? { transfer: { direction: tr.direction, flight: tr.flight, place: tr.place } } : {}), amount: fmt(plan.filter((c) => c.extraId === x.id).reduce((a, c) => a + c.amountMinor, 0n), cur) };
    });
    const extrasTotal = plan.reduce((a, c) => a + c.amountMinor, 0n);
    const taxes = [...taxBy.values()].filter((e) => e.taxMinor !== 0n);
    const names = taxes.length ? await trx.selectFrom('tax_code').select(['code', 'name']).where('code', 'in', taxes.map((e) => e.code)).execute() : [];
    const rooms = live.map((l) => {
      const ns = nights.filter((n) => n.reservation_room_id === l.id); const plan = plans.find((p) => p.id === l.rate_plan_id);
      const periods: Array<{ from: string; to: string; nights: number; rate: bigint }> = [];
      for (const n of ns) {
        const rate = BigInt(n.room_minor) + BigInt(n.extras_minor); const d = String(n.business_date).slice(0, 10); const last = periods[periods.length - 1];
        if (last && last.rate === rate && last.to === d) { last.to = nextDay(d); last.nights++; } else periods.push({ from: d, to: nextDay(d), nights: 1, rate });
      }
      const sum = (f: (n: (typeof ns)[number]) => bigint) => ns.reduce((a, n) => a + f(n), 0n);
      const discount = sum((n) => BigInt(n.discount_minor));
      const snap = readSnap(l.package_parts);
      return { ratePlan: plan?.name ?? null, mealPlan: plan?.meal_plan ?? null, ...(snap ? { includes: [...new Set(snap.parts.map((x) => x.name))], excludes: snap.packages.flatMap((x) => x.exclusions) } : {}), periods: periods.map((p) => ({ from: p.from, to: p.to, nights: p.nights, rate: fmt(p.rate, cur), amount: fmt(p.rate * BigInt(p.nights), cur) })),
        subtotal: fmt(sum((n) => BigInt(n.room_minor) + BigInt(n.extras_minor)), cur), discount: discount > 0n ? fmt(discount, cur) : null, total: fmt(sum((n) => BigInt(n.total_minor)), cur) };
    });
    const roomTotal = nights.reduce((a, n) => a + BigInt(n.total_minor), 0n); const taxTotal = taxes.reduce((a, e) => a + e.taxMinor, 0n);
    const pays = bills.length ? await trx.selectFrom('payment').select(['kind', 'status', 'amount_minor']).where('folio_id', 'in', bills).where('status', 'in', ['CAPTURED', 'PENDING_VERIFICATION']).execute() : [];
    const paid = pays.filter((p) => p.status === 'CAPTURED').reduce((a, p) => a + (p.kind === 'REFUND' ? -BigInt(p.amount_minor) : BigInt(p.amount_minor)), 0n);
    const checking = pays.filter((p) => p.status === 'PENDING_VERIFICATION' && p.kind !== 'REFUND').reduce((a, p) => a + BigInt(p.amount_minor), 0n);
    const balance = await this.folios.bookingOwedIn(trx, r.property_id, r.id, r.residency);
    const other = balance - (roomTotal + extrasTotal + taxTotal - paid);    // charges added to the bill during the stay, and any corrections to it
    const depositRequired = BigInt(r.deposit_required_minor);
    // the advance still needed to guarantee the booking: never more than what is missing once every payment so far is counted
    const outstanding = depositRequired - (paid > BigInt(r.deposit_paid_minor) ? paid : BigInt(r.deposit_paid_minor));
    // a booking held until its transfer arrives (the booking page's bank transfer): the advance confirms it, and it lapses if none has come by
    // the time it is held to; as the confirmation and its email say (D-110)
    const waiting = r.status === 'OPTION' && r.confirm_on_payment;
    const fx = await fxById(trx, r.guest_fx_rate_id);              // the guest's own currency, at the rate they were told when they booked (D6)
    return {
      billedTo: 'GUEST' as const, currency: cur, rooms,
      inCurrency: fx ? fxOut(fx, cur, { total: roomTotal + extrasTotal + taxTotal + other, balance }) : null,
      roomTotal: fmt(roomTotal, cur), ...(extras.length ? { extras, extrasTotal: fmt(extrasTotal, cur) } : {}),
      taxes: taxes.map((e) => ({ name: names.find((x) => x.code === e.code)?.name ?? e.code, ratePercent: e.rateBp / 100, amount: fmt(e.taxMinor, cur) })), taxTotal: fmt(taxTotal, cur), total: fmt(roomTotal + extrasTotal + taxTotal, cur),
      other: other !== 0n ? fmt(other, cur) : null, paid: fmt(paid, cur), checking: checking > 0n ? fmt(checking, cur) : null, balance: fmt(balance, cur),
      deposit: !(depositRequired > 0n && ['CONFIRMED', 'OPTION'].includes(r.status)) ? null : BigInt(r.deposit_paid_minor) >= depositRequired ? { required: fmt(depositRequired, cur), outstanding: null, received: true, dueBy: null, lapses: false }
        : (r.at_risk || waiting) && outstanding > 0n ? { required: fmt(depositRequired, cur), outstanding: fmt(outstanding, cur), received: false, dueBy: waiting ? r.option_expires_at : r.guarantee_deadline, lapses: waiting } : null,
    };
  }
}
