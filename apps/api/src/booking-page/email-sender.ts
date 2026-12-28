import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { policyWords, policyWordsUr, type CancellationRule, type DepositRule, type NoShowRule } from '@hos/rates';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { guestTokenIn } from '../guest-portal/guest-portal.service.js';
import { Send } from '../mail/schemas.js';
import { MailService } from '../mail/mail.service.js';
import type { OutboxRecord } from '../outbox/outbox.relay.js';
import { EventReaders } from '../outbox/readers.js';
import { readGuestInfo } from '../property-setup/guest-info.js';
import { holdHasMoney } from '../reservations/hold-money.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { transferAccountOf } from './booking-page.service.js';
import { liveHostIn, pageLinks } from './hotel-address.js';
import { WHY, bookingEmail, type EmailFacts, type EmailKind, type Lang } from './emails.js';

type Trx = Transaction<DB>;
type Row = { id: string; property_id: string; reservation_id: string; kind: EmailKind; language: Lang; created_at: Date };
const HOUR = 3_600_000;
/** The reminder before a transfer's deadline: this long before it, but never this soon after booking, and never in its last hour. */
export const REMIND_BEFORE_H = 6, REMIND_NOT_BEFORE_H = 6, REMIND_NOT_AFTER_H = 1;
/** An email that could not go out within this long is dropped: a confirmation that comes a day late does more harm than good. */
const TOO_LATE_MS = 6 * HOUR;
/** What a guest's emails say when nothing went, for the manager's screen (step 6). */

// ───────── the link that stops offers: signed, so nobody can stop another guest's, and with no end date: a way out must keep working ─────────
const stopKey = () => Buffer.from(hkdfSync('sha256', Buffer.from(process.env.APP_ENCRYPTION_KEY ?? '', 'base64'), Buffer.alloc(0), 'hos-offers-stop-v1', 32));
const stopMac = (body: string) => createHmac('sha256', stopKey()).update(body).digest('base64url').slice(0, 32);
export const stopToken = (tenantId: string, guestId: string) => { const body = Buffer.from(`${tenantId}.${guestId}`).toString('base64url'); return `${body}.${stopMac(body)}`; };
export function readStopToken(token: string): { tenantId: string; guestId: string } | null {
  const [body, mac] = token.split('.');
  if (!body || !mac || body.length > 200) return null;
  const want = Buffer.from(stopMac(body)), got = Buffer.from(mac);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const [tenantId, guestId] = Buffer.from(body, 'base64url').toString('utf8').split('.');
  const id = /^[0-9a-f-]{36}$/;
  return tenantId && guestId && id.test(tenantId) && id.test(guestId) ? { tenantId, guestId } : null;
}
const base = () => (process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/$/, '') || null;

/**
 * The booking page's emails (docs/booking-page.md, step 5). The first reader of the outbox: a web booking that is made, confirmed later or
 * lapses gets a row in booking_email, in the same transaction as the event's receipt. A timed job adds the one reminder before a transfer's
 * deadline, then sends what waits. Each row is noted as SENDING before it goes to the mail service, so a guest never gets one twice; a server
 * that stops at that moment leaves it unsent, and the manager sees it.
 */
@Injectable()
export class BookingEmails implements OnModuleInit {
  private readonly log = new Logger('BookingEmails');
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(EventReaders) private readonly readers: EventReaders,
    @Inject(MailService) private readonly mail: MailService, @Inject(FolioService) private readonly folios: FolioService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  onModuleInit() {
    this.readers.register({ name: 'booking-page-emails', events: ['ReservationCreated', 'ReservationConfirmed', 'OptionExpired'], read: (trx, e) => this.note(trx, e) });
  }

  /** The event reader: which email, if any, this event means for a booking made on the page. */
  async note(trx: Trx, e: OutboxRecord) {
    const payload = (e.payload ?? {}) as { reservationId?: string; reason?: string };
    if (!payload.reservationId) return;
    const r = await trx.selectFrom('reservation').select(['id', 'property_id', 'confirm_on_payment']).where('id', '=', payload.reservationId).executeTakeFirst();
    if (!r) return;
    const hold = await trx.selectFrom('booking_hold').select('language').where('reservation_id', '=', r.id).where('status', '=', 'CONVERTED').executeTakeFirst();
    if (!hold) return;                                                                         // not booked on the page: the desk tells its own guests
    const kind: EmailKind | null = e.eventType === 'ReservationCreated' ? 'BOOKED'
      // made confirmed, the booking already had its email; confirmed later (the transfer arrived, or the desk confirmed it), it gets this one
      : e.eventType === 'ReservationConfirmed' ? (payload.reason && r.confirm_on_payment ? 'CONFIRMED' : null)
      : e.eventType === 'OptionExpired' && r.confirm_on_payment ? 'LAPSED' : null;
    if (!kind) return;
    await trx.insertInto('booking_email').values({ tenant_id: e.tenantId, property_id: r.property_id, reservation_id: r.id, kind, language: hold.language, created_at: new Date(this.clock.now()) })
      .onConflict((oc) => oc.columns(['tenant_id', 'reservation_id', 'kind']).doNothing()).execute();
  }

  /** The timed job: reminders that are due, then everything that waits, business by business. One business in trouble does not stop the others. */
  async round(): Promise<{ reminders: number; sent: number; skipped: number; failed: number }> {
    const sum = { reminders: 0, sent: 0, skipped: 0, failed: 0 };
    if (!this.admin) return sum;
    const now = new Date(this.clock.now());
    const tenants = (await sql<{ tenant_id: string }>`
      SELECT tenant_id FROM booking_email WHERE status = 'WAITING'
      UNION SELECT r.tenant_id FROM reservation r WHERE r.status = 'OPTION' AND r.confirm_on_payment AND r.source = 'WEBSITE'
        AND r.option_expires_at - ${REMIND_BEFORE_H} * interval '1 hour' <= ${now} AND r.option_expires_at - ${REMIND_NOT_AFTER_H} * interval '1 hour' > ${now}`.execute(this.admin)).rows;
    let first: unknown = null;
    for (const t of tenants) {
      try {
        await runWithTenant({ tenantId: t.tenant_id, requestId: 'job:booking-emails' }, async () => {
          sum.reminders += await this.remind(now);
          const s = await this.sendWaiting(now); sum.sent += s.sent; sum.skipped += s.skipped; sum.failed += s.failed;
        });
      } catch (e) { first ??= e; this.log.warn(`business ${t.tenant_id}: ${(e as Error).message}`); }
    }
    if (first) throw first;
    return sum;
  }

  /** One reminder for each transfer that is due and has not come: no money, no transfer waiting to be checked, no receipt sent. */
  async remind(now: Date): Promise<number> {
    const r = await this.tdb.tx((trx) => sql`
      INSERT INTO booking_email (tenant_id, property_id, reservation_id, kind, language, created_at)
      SELECT r.tenant_id, r.property_id, r.id, 'REMINDER', h.language, ${now}
      FROM reservation r JOIN booking_hold h ON h.tenant_id = r.tenant_id AND h.reservation_id = r.id AND h.status = 'CONVERTED'
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.status = 'OPTION' AND r.confirm_on_payment
        AND r.option_expires_at - ${REMIND_BEFORE_H} * interval '1 hour' <= ${now}
        AND h.ended_at + ${REMIND_NOT_BEFORE_H} * interval '1 hour' <= ${now}
        AND r.option_expires_at - ${REMIND_NOT_AFTER_H} * interval '1 hour' > ${now}
        AND NOT ${holdHasMoney(now)}
      ON CONFLICT (tenant_id, reservation_id, kind) DO NOTHING`.execute(trx));
    return Number(r.numAffectedRows ?? 0n);
  }

  async sendWaiting(now: Date) {
    const done = { sent: 0, skipped: 0, failed: 0 };
    const rows = await this.tdb.tx((trx) => trx.selectFrom('booking_email').select(['id', 'property_id', 'reservation_id', 'kind', 'language', 'created_at'])
      .where('status', '=', 'WAITING').orderBy('created_at').limit(50).execute()) as Row[];
    for (const row of rows) done[await this.sendOne(row, now)]++;
    return done;
  }

  private set(id: string, from: string[], v: { status: 'WAITING' | 'SENT' | 'FAILED' | 'SKIPPED'; reason?: string | null; email_message_id?: string }) {
    return this.tdb.tx((trx) => trx.updateTable('booking_email').set({ ...v, tried_at: new Date(this.clock.now()) }).where('id', '=', id).where('status', 'in', from as never).execute());
  }

  private async sendOne(row: Row, now: Date): Promise<'sent' | 'skipped' | 'failed'> {
    if (!this.mail.status().configured) { await this.set(row.id, ['WAITING'], { status: 'SKIPPED', reason: WHY.OFF }); return 'skipped'; }
    if (now.getTime() - new Date(row.created_at).getTime() > TOO_LATE_MS) { await this.set(row.id, ['WAITING'], { status: 'SKIPPED', reason: WHY.LATE }); return 'skipped'; }
    const claimed = await this.tdb.tx((trx) => trx.updateTable('booking_email').set({ status: 'SENDING', tried_at: now }).where('id', '=', row.id).where('status', '=', 'WAITING').returning('id').executeTakeFirst());
    if (!claimed) return 'skipped';                                                            // another server has it
    try {
      const m = await this.tdb.tx((trx) => this.compose(trx, row, now));
      if ('skip' in m) { await this.set(row.id, ['SENDING'], { status: 'SKIPPED', reason: m.skip }); return 'skipped'; }
      const sent = await this.mail.send(row.property_id, null, { ...m.send, html: m.html });
      await this.set(row.id, ['SENDING'], { status: 'SENT', reason: null, email_message_id: sent.id });
      return 'sent';
    } catch (e) {
      const r = e instanceof HttpException ? (e.getResponse() as { code?: string; message?: string }) : {};
      if (r.code === 'EMAIL_LIMIT') { await this.set(row.id, ['SENDING'], { status: 'WAITING' }); return 'skipped'; }       // too many this hour: the next round
      if (r.code === 'EMAIL_SUPPRESSED' || r.code === 'EMAIL_NOT_CONFIGURED') { await this.set(row.id, ['SENDING'], { status: 'SKIPPED', reason: r.message ?? r.code }); return 'skipped'; }
      await this.set(row.id, ['SENDING'], { status: 'FAILED', reason: String(r.message ?? (e as Error).message ?? e).slice(0, 300) });
      this.log.warn(`booking ${row.reservation_id}: ${row.kind} email not sent: ${(e as Error).message}`);
      return 'failed';
    }
  }

  /** The email for a row, written from the booking as it is now; or why it should not go after all. */
  async compose(trx: Trx, row: Row, now: Date): Promise<{ send: ReturnType<typeof Send.parse>; html: string } | { skip: string }> {
    const f = await this.facts(trx, row, now);
    if ('skip' in f) return f;
    const mail = bookingEmail(f.facts);
    const send = Send.safeParse({ purpose: 'GUEST', refId: row.reservation_id, to: f.to, subject: mail.subject, text: mail.text });
    if (!send.success) return { skip: WHY.NO_ADDRESS };
    return { send: send.data, html: mail.html };
  }

  async facts(trx: Trx, row: Row, now: Date): Promise<{ facts: EmailFacts; to: string } | { skip: string }> {
    const r = await trx.selectFrom('reservation').select(['id', 'property_id', 'guest_id', 'confirmation_no', 'status', 'currency', 'residency', 'deposit_required_minor', 'deposit_paid_minor', 'guarantee_deadline', 'option_expires_at', 'confirm_on_payment'])
      .where('id', '=', row.reservation_id).executeTakeFirstOrThrow();
    // the booking must still be what the email says
    const live = r.status === 'OPTION' || r.status === 'CONFIRMED' || r.status === 'CHECKED_IN';
    if (row.kind === 'BOOKED' && !live) return { skip: WHY.NOT_NEEDED };
    if (row.kind === 'CONFIRMED' && r.status !== 'CONFIRMED' && r.status !== 'CHECKED_IN') return { skip: WHY.NOT_NEEDED };
    if (row.kind === 'LAPSED' && r.status !== 'CANCELLED') return { skip: WHY.NOT_NEEDED };
    if (row.kind === 'REMINDER') {
      const money = (await sql<{ money: boolean }>`SELECT ${holdHasMoney(now)} AS money FROM reservation r WHERE r.tenant_id = ${currentTenant().tenantId} AND r.id = ${r.id}`.execute(trx)).rows[0]?.money;
      if (r.status !== 'OPTION' || money || !r.option_expires_at || r.option_expires_at.getTime() <= now.getTime()) return { skip: WHY.NOT_NEEDED };
    }
    const [g, p, t, lines, consent] = await Promise.all([
      trx.selectFrom('guest').select(['id', 'full_name', 'email']).where('id', '=', r.guest_id).executeTakeFirstOrThrow(),
      trx.selectFrom('property').select(['code', 'name', 'city', 'address', 'phone', 'guest_info', 'maps_url', 'timezone', 'check_in_time', 'check_out_time']).where('id', '=', r.property_id).executeTakeFirstOrThrow(),
      trx.selectFrom('tenant').select(['name', 'slug']).where('id', '=', currentTenant().tenantId).executeTakeFirstOrThrow(),
      trx.selectFrom('reservation_room as l').innerJoin('room_type as rt', (j) => j.onRef('rt.tenant_id', '=', 'l.tenant_id').onRef('rt.id', '=', 'l.room_type_id'))
        .select(['rt.name', 'l.arrival', 'l.departure', 'l.adults', 'l.children', 'l.status', 'l.policy']).where('l.reservation_id', '=', r.id).orderBy('l.line_no').execute(),
      trx.selectFrom('guest_consent').select('channel').where('guest_id', '=', r.guest_id).where('purpose', '=', 'MARKETING').where('granted', '=', true).executeTakeFirst(),   // a yes to offers by any way, here or at the desk
    ]);
    if (!g.email) return { skip: WHY.NO_ADDRESS };
    const shown = row.kind === 'LAPSED' ? lines : lines.filter((l) => l.status === 'OPTION' || l.status === 'CONFIRMED' || l.status === 'CHECKED_IN');
    if (!shown.length) return { skip: WHY.NOT_NEEDED };
    const rooms: EmailFacts['rooms'] = [];
    for (const l of shown) {
      const same = rooms.find((x) => x.name === l.name && x.adults === l.adults && x.children === l.children);
      if (same) same.count++; else rooms.push({ name: l.name, count: 1, adults: l.adults, children: l.children });
    }
    const waiting = r.status === 'OPTION' && r.confirm_on_payment;
    const paid = BigInt(r.deposit_paid_minor), due = BigInt(r.deposit_required_minor) - paid;
    const owed = row.kind === 'LAPSED' ? 0n : await this.folios.bookingOwedIn(trx, r.property_id, r.id, r.residency as 'RESIDENT' | 'NON_RESIDENT');
    const account = due > 0n && row.kind !== 'LAPSED' ? await transferAccountOf(trx, r.property_id) : null;
    const token = row.kind === 'LAPSED' ? null : await guestTokenIn(trx, r.property_id, r.id, now);
    const site = base();                // the guest's own page is part of the staff app's address (#/b/…)
    const page = pageLinks(await liveHostIn(trx), String(t.slug).toLowerCase());   // the hotel's own address once LIVE, else the page's
    const pol = (shown[0]!.policy ?? {}) as { cancellationRule?: CancellationRule | null; noShowRule?: NoShowRule | null; depositRule?: DepositRule | null };
    const words = (row.language === 'ur' ? policyWordsUr : policyWords)({ cancellationRule: pol.cancellationRule ?? null, noShowRule: pol.noShowRule ?? null, depositRule: pol.depositRule ?? null }, r.currency);
    return {
      to: g.email,
      facts: {
        kind: row.kind, lang: row.language, guestName: g.full_name, business: t.name,
        hotel: { name: p.name, city: p.city, address: p.address, phone: p.phone, whatsapp: readGuestInfo(p.guest_info).whatsapp ?? null, mapsUrl: p.maps_url, checkIn: String(p.check_in_time), checkOut: String(p.check_out_time), timezone: p.timezone },
        confirmationNo: r.confirmation_no, waiting,
        arrival: shown.map((l) => String(l.arrival)).sort()[0]!, departure: shown.map((l) => String(l.departure)).sort().slice(-1)[0]!,
        rooms, currency: r.currency, totalMinor: owed + paid, paidMinor: paid,
        advance: due > 0n ? { amountMinor: due, payBy: waiting ? r.option_expires_at : r.guarantee_deadline } : null,
        account: account ? { bank: account.bank, branch: account.branch, title: account.title, accountNumber: account.accountNumber, iban: account.iban } : null,
        guestPage: site && token ? `${site}/#/b/${token}` : null,
        bookAgain: page.branch(p.code),
        policy: { cancellation: words.cancellation, noShow: words.noShow },
        offers: !!consent, stopOffers: consent ? page.stopOffers(stopToken(currentTenant().tenantId, g.id)) : null,
      },
    };
  }

  /**
   * The guest follows the link in an email: every yes to offers they gave this business, by any way and wherever given, is taken back. Each
   * booking on the page makes its own guest record, so that is the yes on every record of this business with the link's email or mobile
   * number, not only the one the link names: stopping more than one person's offers is the safe way to err. Asking twice answers the same.
   */
  async stopOffers(token: string, ip?: string) {
    const who = readStopToken(token);
    if (!who) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid. To stop offers, tell the hotel.' });
    return runWithTenant({ tenantId: who.tenantId, ip }, () => this.tdb.tx(async (trx) => {
      const t = await trx.selectFrom('tenant').select('name').where('id', '=', who.tenantId).executeTakeFirst();
      if (!t) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid. To stop offers, tell the hotel.' });
      const g = await trx.selectFrom('guest').select(['id', 'email', 'phone_norm']).where('id', '=', who.guestId).executeTakeFirst();
      const email = g?.email?.trim().toLowerCase() || null;
      const same = await trx.selectFrom('guest').select('id').where((eb) => eb.or([
        eb('id', '=', who.guestId),
        ...(email ? [eb(sql<string>`lower(trim(email))`, '=', email)] : []),
        ...(g?.phone_norm ? [eb('phone_norm', '=', g.phone_norm)] : []),
      ])).execute();
      const ids = [...new Set([who.guestId, ...same.map((x) => x.id)])];
      const r = await trx.updateTable('guest_consent').set({ granted: false, source: 'EMAIL_LINK', recorded_by: null, recorded_at: new Date(this.clock.now()), words: null, reservation_id: null })
        .where('guest_id', 'in', ids).where('purpose', '=', 'MARKETING').where('granted', '=', true).returning(['guest_id', 'channel']).execute();
      for (const id of [...new Set(r.map((x) => x.guest_id))].sort()) {
        await this.audit.record(trx, { action: 'guest.consent', resourceType: 'guest', resourceId: id, before: { purpose: 'MARKETING', granted: r.filter((x) => x.guest_id === id).map((x) => x.channel).sort() }, after: { purpose: 'MARKETING', granted: [] },
          note: id === who.guestId ? 'The guest stopped offers from the link in an email' : 'The guest stopped offers from the link in an email about another of their bookings (same email or mobile number)' });
      }
      return { stopped: true, business: t.name };
    }));
  }
}
