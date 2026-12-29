import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { HotelPage, Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { businessDate } from '../property-setup/schemas.js';
import { BookingPageService, NO_PAGE, isNoPage } from './booking-page.service.js';
import { BookingConfirmService, ConfirmBody, GuestBody } from './confirm.js';
import { BookingEmails } from './email-sender.js';
import { BookingHoldService, HoldBody, HoldToken } from './holds.js';
import { BookingTrial, TrialBody } from './trial.js';
import { ChangeSettings, OfferSearch, PageAddress } from './schemas.js';
import { visitorAddress } from './visitor.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { BookingAddresses } from './hotel-address.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const Days = z.object({ from: businessDate, to: businessDate }).strict();
/** The random name the page's browser gives itself for the day (`x-visit`), so that visitors behind one address count as many; anything else is ignored. */
const visitOf = (req: FastifyRequest) => { const v = req.headers['x-visit']; return typeof v === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(v) ? v : null; };
const TransferAccount = z.object({ paymentAccountId: z.string().uuid().nullable() }).strict();

/** A branch's booking page, for its managers: the settings, a look at the page before it is public, and how many searched. */
@Controller('v1/properties/:propertyId/booking-page')
export class BookingPageController {
  constructor(@Inject(BookingPageService) private readonly svc: BookingPageService, @Inject(BookingTrial) private readonly trial: BookingTrial) {}
  @Get() @RequirePermission('property.view', P)
  settings(@Param('propertyId', uuid()) p: string) { return this.svc.settings(p); }
  @Put() @RequirePermission('booking_page.manage', P)
  change(@Param('propertyId', uuid()) p: string, @Body() body: unknown) { return this.svc.change(p, parse(ChangeSettings, body ?? {})); }
  /** The page as a guest would see it, whatever its state: for checking a page in TEST before it is turned on. */
  @Get('preview') @RequirePermission('booking_page.manage', P)
  preview(@Param('propertyId', uuid()) p: string) { return this.svc.preview(p, (trx, at) => this.svc.page(trx, at)); }
  @Get('preview/offers') @RequirePermission('booking_page.manage', P)
  previewOffers(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { const i = parse(OfferSearch, q); return this.svc.preview(p, (trx, at) => this.svc.offers(trx, at, i, false)); }
  /** The bank account guests see in full to pay by transfer. Finance chooses it. */
  @Get('transfer-account') @RequirePermission('property.view', P)
  transferAccount(@Param('propertyId', uuid()) p: string) { return this.svc.transferAccount(p); }
  @Put('transfer-account') @RequirePermission('finance.setup')
  chooseTransferAccount(@Param('propertyId', uuid()) p: string, @Body() body: unknown) { return this.svc.chooseTransferAccount(p, parse(TransferAccount, body ?? {}).paymentAccountId); }
  @Get('days') @RequirePermission('property.view', P)
  days(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { const i = parse(Days, q); return this.svc.days(p, i.from, i.to); }
  /** A test booking: every step a guest's booking takes, then all of it undone. Nothing is kept and no email is sent. */
  @Post('trial') @RequirePermission('booking_page.manage', P) @HttpCode(200)
  runTrial(@Param('propertyId', uuid()) p: string, @Body() body: unknown) { return this.trial.run(p, parse(TrialBody, body ?? {})); }
  /** The desk has looked at a new web booking: it leaves the inbox. */
  @Post('web-bookings/:holdId/seen') @RequirePermission('reservation.view', P) @HttpCode(204)
  async seen(@Param('propertyId', uuid()) p: string, @Param('holdId', uuid()) h: string) { await this.svc.deskSeen(p, h, currentTenant().actorId!); }
}

/**
 * The public booking page of a branch: /v1/public/<business>/<branch>. No sign-in. An address whose page is not ON answers exactly as one
 * that does not exist. Each visitor may load pages and search prices only so often.
 */
@Controller('v1/public/:business/:branch') @HotelPage()
export class PublicBookingPageController {
  constructor(@Inject(BookingPageService) private readonly svc: BookingPageService, @Inject(BookingHoldService) private readonly holds: BookingHoldService, @Inject(BookingConfirmService) private readonly book: BookingConfirmService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  private guard(req: FastifyRequest, reply: FastifyReply, key: string, n: number, params: unknown) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    if (!this.limiter.allow(`bookpage:${key}:${visitorAddress(req.ip)}`, n, 600_000)) throw new HttpException({ code: 'RATE_LIMITED', message: 'Too many searches. Wait a few minutes and try again.' }, 429);
    const a = PageAddress.safeParse(params);
    if (!a.success) throw NO_PAGE();
    return a.data;
  }

  @Public() @Get()
  page(@Param() params: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'page', 300, params);
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.svc.page(trx, at)).catch(async (e) => { throw isNoPage(e) ? await this.svc.notOnlineError(a.business, a.branch) : e; });
  }

  @Public() @Get('offers')
  offers(@Param() params: unknown, @Query() q: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'offers', 120, params);
    const i = parse(OfferSearch, q);
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.svc.offers(trx, at, i, { visit: visitOf(req) }));
  }

  /** Hold the rooms of the chosen prices while the visitor gives their details. The answer carries the hold's token: the only way back to it. */
  @Public() @Post('holds') @HttpCode(201)
  hold(@Param() params: unknown, @Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'hold', 30, params);
    const i = parse(HoldBody, body ?? {});
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.holds.create(trx, at, i.rooms.map((r) => r.priceToken), req.ip));
  }
  @Public() @Get('holds/:token')
  readHold(@Param() params: unknown, @Param('token') token: string, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'holdread', 300, params); const t = this.token(token);
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.holds.read(trx, at, t));
  }
  /** The visitor goes back: the rooms return to sale at once. */
  @Public() @Delete('holds/:token') @HttpCode(204)
  async release(@Param() params: unknown, @Param('token') token: string, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'holdend', 60, params); const t = this.token(token);
    await this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.holds.release(trx, at, t));
  }
  /** The guest's details. The answer says what they will pay, and how each way to pay goes; or that we will call them. */
  @Public() @Patch('holds/:token/guest')
  details(@Param() params: unknown, @Param('token') token: string, @Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'details', 60, params); const t = this.token(token);
    const i = parse(GuestBody, body ?? {});
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.book.details(trx, at, t, i));
  }
  /** Book it. A hold is booked once: asking again answers with the same booking. */
  @Public() @Post('holds/:token/confirm') @HttpCode(200)
  confirm(@Param() params: unknown, @Param('token') token: string, @Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'confirm', 30, params); const t = this.token(token);
    const i = parse(ConfirmBody, body ?? {});
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.book.confirm(trx, at, t, i));
  }
  private token(t: string) {
    const r = HoldToken.safeParse(t);
    if (!r.success) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This hold was not found. Search again.' });
    return r.data;
  }
}

const BusinessAddress = z.object({ business: PageAddress.shape.business });
/**
 * The page of all a business's branches whose page is ON: /v1/public-business/<business> (CHM-BE-007; docs/booking-page.md, step 7). One search
 * finds rooms at each of them; choosing one goes on at that branch's own page, which holds the rooms. No sign-in; a business with no branch
 * open answers exactly as an address that does not exist.
 */
@Controller('v1/public-business/:business') @HotelPage()
export class PublicBusinessPageController {
  constructor(@Inject(BookingPageService) private readonly svc: BookingPageService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  private guard(req: FastifyRequest, reply: FastifyReply, key: string, n: number, params: unknown) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    if (!this.limiter.allow(`bookpage:${key}:${visitorAddress(req.ip)}`, n, 600_000)) throw new HttpException({ code: 'RATE_LIMITED', message: 'Too many searches. Wait a few minutes and try again.' }, 429);
    const a = BusinessAddress.safeParse(params);
    if (!a.success) throw NO_PAGE();
    return a.data.business;
  }

  @Public() @Get()
  page(@Param() params: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const b = this.guard(req, reply, 'business', 300, params);
    return this.svc.openBusiness(b, req.ip, (trx, at) => this.svc.businessPage(trx, at)).catch(async (e) => { throw isNoPage(e) ? await this.svc.notOnlineError(b, null) : e; });
  }

  /** One search across the branches, with a lower limit than a branch's own: it prices each of them. */
  @Public() @Get('offers')
  offers(@Param() params: unknown, @Query() q: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const b = this.guard(req, reply, 'bizoffers', 60, params);
    const i = parse(OfferSearch, q);
    return this.svc.openBusiness(b, req.ip, (trx, at) => this.svc.businessOffers(trx, at, i, { visit: visitOf(req) }));
  }
}

const ANY = { anyScope: true } as const;
const AddressBody = z.object({ host: z.string().trim().min(1).max(300) }).strict();
/**
 * The business's own address for its booking page (hotel-address.ts): anyone who manages a branch's page sees it and may check its records;
 * only who manages the business (its owner) names or removes it, as it changes every branch's links.
 */
@Controller('v1/booking-page-address')
export class BookingAddressController {
  constructor(@Inject(BookingAddresses) private readonly addresses: BookingAddresses, @Inject(AuthorizationService) private readonly authz: AuthorizationService) {}
  private async canChange() { return (await this.authz.check(currentTenant().actorId!, { permission: 'tenant.manage' })).effect === 'ALLOW'; }
  @Get() @RequirePermission('booking_page.manage', ANY)
  async read() { return this.addresses.read(await this.canChange()); }
  @Put() @RequirePermission('tenant.manage')
  set(@Body() body: unknown) { return this.addresses.set(parse(AddressBody, body ?? {}).host); }
  @Post('check') @RequirePermission('booking_page.manage', ANY) @HttpCode(200)
  async check() { return this.addresses.check(await this.canChange()); }
  @Delete() @RequirePermission('tenant.manage') @HttpCode(204)
  remove() { return this.addresses.remove(); }
}

/**
 * The web server asks here before it gets an HTTPS certificate for a name a visitor asked for (deploy/Caddyfile, on_demand_tls): yes only
 * for a hotel's LIVE address. Only the web server asks, from inside: from the internet this address is not found (deploy/Caddyfile). No limit
 * per caller, as all its questions come from one address; each name's answer is kept 30 seconds (hotel-address.ts), also a no.
 */
@Controller('v1/public-domains')
export class PublicDomainsController {
  constructor(@Inject(BookingAddresses) private readonly addresses: BookingAddresses) {}
  @Public() @Get('allowed')
  async allowed(@Query('domain') domain: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    if (typeof domain !== 'string' || !(await this.addresses.allowed(domain))) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Not a hotel\'s address here.' });
    return { allowed: true };
  }
}

const StopBody = z.object({ token: z.string().trim().min(10).max(300) }).strict();
/** The way out of offers in every booking email (CHM-NOT-002): the link opens /book/stop-offers, whose one button posts here. */
@Controller('v1/public-offers') @HotelPage()
export class PublicOffersController {
  constructor(@Inject(BookingEmails) private readonly emails: BookingEmails, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  @Public() @Post('stop') @HttpCode(200)
  stop(@Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    if (!this.limiter.allow(`offers-stop:${visitorAddress(req.ip)}`, 30, 600_000)) throw new HttpException({ code: 'RATE_LIMITED', message: 'Too many tries. Wait a few minutes and try again.' }, 429);
    return this.emails.stopOffers(parse(StopBody, body ?? {}).token, req.ip);
  }
}
