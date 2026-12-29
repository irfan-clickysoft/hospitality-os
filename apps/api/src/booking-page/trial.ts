import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays } from '@hos/domain-types';
import { homeCountry } from '../common/home-country.js';
import { businessDate } from '../property-setup/schemas.js';
import { BookingPageService, type Place } from './booking-page.service.js';
import { BookingConfirmService } from './confirm.js';
import { BookingHoldService } from './holds.js';

type Trx = Transaction<DB>;

/** What to try: by default the first night anyone can book, for one adult, paid the way the page offers first. */
export const TrialBody = z.object({
  arrival: businessDate.optional(),
  nights: z.number().int().min(1).max(30).default(1),
  adults: z.number().int().min(1).max(10).default(1),
  pay: z.enum(['AT_HOTEL', 'TRANSFER']).optional(),
}).strict();

export type TrialStepName = 'PAGE' | 'SEARCH' | 'HOLD' | 'DETAILS' | 'BOOK';
export interface TrialStep { step: TrialStepName; ok: boolean; ms: number; code?: string; message?: string }
interface Offer { roomType: { id: string; name: string }; price: { name: string }; total: string; priceToken: string; pay: { atHotel: boolean; bankTransfer: boolean } }
type CallUs = { status: 'CALL_US' };

/** Searching day by day for a night with something to sell: at most this many arrival dates. */
const TRY_DAYS = 21;
/** The trial's guest. Never kept: the booking and everything it wrote are undone, its events with it, so no email is sent. */
const GUEST = { fullName: 'Test booking', phone: '+92 300 0000000', email: 'test-booking@example.invalid', requests: null, arrivalTime: null, offers: false };

class Undo { constructor(readonly report: Awaited<ReturnType<BookingTrial['steps']>>) {} }
const isCallUs = (x: object): x is CallUs => (x as CallUs).status === 'CALL_US';

/**
 * The manager's test booking (docs/booking-page.md, step 6): the page is loaded, a stay searched, its room held, a guest's details given and
 * the booking made, each step exactly as a guest's would run, whatever the page's state. Then the transaction is rolled back, so nothing is
 * kept: no booking, hold, guest, call-back request, audit entry, event or email. Each step says how long it took and, if it failed, why.
 */
@Injectable()
export class BookingTrial {
  constructor(
    @Inject(BookingPageService) private readonly page: BookingPageService,
    @Inject(BookingHoldService) private readonly holds: BookingHoldService,
    @Inject(BookingConfirmService) private readonly confirm: BookingConfirmService,
  ) {}

  async run(propertyId: string, i: z.infer<typeof TrialBody>) {
    try { await this.page.preview(propertyId, async (trx, at) => { throw new Undo(await this.steps(trx, at, i)); }); }
    catch (e) { if (e instanceof Undo) return e.report; throw e; }
    throw new Error('unreachable');
  }

  private async steps(trx: Trx, at: Place, i: z.infer<typeof TrialBody>) {
    const steps: TrialStep[] = [];
    const end = <T extends object>(extra?: T) => ({ undone: true as const, steps, ...(extra ?? {}) });
    // a step that fails stops the trial: nothing more is read, so an error inside the transaction cannot spoil the report
    const run = async <T>(step: TrialStepName, fn: () => Promise<T>): Promise<T | null> => {
      const t0 = performance.now(); const ms = () => Math.round(performance.now() - t0);
      try { const r = await fn(); steps.push({ step, ok: true, ms: ms() }); return r; }
      catch (e) {
        const r = e instanceof HttpException ? (e.getResponse() as { code?: string; message?: unknown }) : {};
        steps.push({ step, ok: false, ms: ms(), code: r.code ?? 'ERROR', message: typeof r.message === 'string' ? r.message : e instanceof Error ? e.message : String(e) });
        return null;
      }
    };
    // a booking the desk must finish by phone (a "do not rent" match, a compliance rule): the trial says why, as the call-back request would
    const desk = async (token: string) => {
      const h = await this.holds.find(trx, at.propertyId, token);
      const cb = h.callback_id ? await trx.selectFrom('callback_request').select('topic').where('id', '=', h.callback_id).executeTakeFirst() : undefined;
      const why = cb?.topic.split('Not booked: ')[1] ?? '';
      return new HttpException({ code: 'CALL_BACK', message: `A guest would be told the hotel will call them, and the desk would get a call-back request. ${why}`.trim() }, 409);
    };

    const page = await run('PAGE', () => this.page.page(trx, at));
    if (!page) return end();

    const found = await run('SEARCH', async () => {
      const first = i.arrival ?? page.booking.firstDate;
      let last: { code: string; message: string } | null = null;
      for (let d = 0; d < (i.arrival ? 1 : TRY_DAYS); d++) {
        const arrival = addDays(first, d), departure = addDays(arrival, i.nights);
        const r = await this.page.offers(trx, at, { arrival, departure, adults: i.adults, children: 0, abroad: false }, false);
        const offer = (r.offers as Offer[]).find((o) => !i.pay || (i.pay === 'AT_HOTEL' ? o.pay.atHotel : o.pay.bankTransfer));
        if (offer) return { arrival, departure, offer };
        last = (r.unavailable as { code: string; message: string } | null) ?? { code: 'PAYMENT_NOT_OFFERED', message: 'Rooms are free, but not with this way to pay.' };
      }
      const span = i.arrival ? `on ${first}` : `for any arrival from ${first} to ${addDays(first, TRY_DAYS - 1)}`;
      throw new HttpException({ code: last?.code ?? 'SOLD_OUT', message: `Nothing could be booked ${span}. The page said: ${last?.message ?? ''}` }, 409);
    });
    if (!found) return end();
    const stay = { arrival: found.arrival, departure: found.departure, nights: i.nights, adults: i.adults, roomType: found.offer.roomType.name, price: found.offer.price.name };

    const held = await run('HOLD', () => this.holds.create(trx, at, [found.offer.priceToken], undefined));
    if (!held) return end({ stay });

    const told = await run('DETAILS', async () => {
      const r = await this.confirm.details(trx, at, held.token, { ...GUEST, nationality: await homeCountry(trx) });
      if (isCallUs(r)) throw await desk(held.token);
      return r;
    });
    if (!told) return end({ stay });
    const s = told.summary;
    const pay = i.pay ?? (s.pay.atHotel ? 'AT_HOTEL' : 'TRANSFER');

    const booked = await run('BOOK', async () => {
      const r = await this.confirm.confirm(trx, at, held.token, { pay, total: s.total, language: 'en' });
      if (isCallUs(r)) throw await desk(held.token);
      return r as Exclude<typeof r, CallUs>;
    });
    const money = { total: s.total, tax: s.tax, currency: s.currency };
    if (!booked) return end({ stay: { ...stay, ...money } });
    return end({
      stay: { ...stay, ...money },
      booked: { confirmationNo: booked.confirmationNo, status: booked.status, pay, advance: booked.advance ? { amount: booked.advance.amount, payBy: booked.advance.payBy, transferTo: !!booked.advance.transferTo } : null },
    });
  }
}
