import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { businessDate } from '../property-setup/schemas.js';
import { BookingPageService, NO_PAGE } from './booking-page.service.js';
import { BookingHoldService, HoldBody, HoldToken } from './holds.js';
import { ChangeSettings, OfferSearch, PageAddress } from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const Days = z.object({ from: businessDate, to: businessDate }).strict();

/** A branch's booking page, for its managers: the settings, a look at the page before it is public, and how many searched. */
@Controller('v1/properties/:propertyId/booking-page')
export class BookingPageController {
  constructor(@Inject(BookingPageService) private readonly svc: BookingPageService) {}
  @Get() @RequirePermission('property.view', P)
  settings(@Param('propertyId', uuid()) p: string) { return this.svc.settings(p); }
  @Put() @RequirePermission('booking_page.manage', P)
  change(@Param('propertyId', uuid()) p: string, @Body() body: unknown) { return this.svc.change(p, parse(ChangeSettings, body ?? {})); }
  /** The page as a guest would see it, whatever its state: for checking a page in TEST before it is turned on. */
  @Get('preview') @RequirePermission('booking_page.manage', P)
  preview(@Param('propertyId', uuid()) p: string) { return this.svc.preview(p, (trx, at) => this.svc.page(trx, at)); }
  @Get('preview/offers') @RequirePermission('booking_page.manage', P)
  previewOffers(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { const i = parse(OfferSearch, q); return this.svc.preview(p, (trx, at) => this.svc.offers(trx, at, i, false)); }
  @Get('days') @RequirePermission('property.view', P)
  days(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { const i = parse(Days, q); return this.svc.days(p, i.from, i.to); }
}

/**
 * The public booking page of a branch: /v1/public/<business>/<branch>. No sign-in. An address whose page is not ON answers exactly as one
 * that does not exist. Each visitor may load pages and search prices only so often.
 */
@Controller('v1/public/:business/:branch')
export class PublicBookingPageController {
  constructor(@Inject(BookingPageService) private readonly svc: BookingPageService, @Inject(BookingHoldService) private readonly holds: BookingHoldService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  private guard(req: FastifyRequest, reply: FastifyReply, key: string, n: number, params: unknown) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    if (!this.limiter.allow(`bookpage:${key}:${req.ip}`, n, 600_000)) throw new HttpException({ code: 'RATE_LIMITED', message: 'Too many searches. Wait a few minutes and try again.' }, 429);
    const a = PageAddress.safeParse(params);
    if (!a.success) throw NO_PAGE();
    return a.data;
  }

  @Public() @Get()
  page(@Param() params: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'page', 300, params);
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.svc.page(trx, at));
  }

  @Public() @Get('offers')
  offers(@Param() params: unknown, @Query() q: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const a = this.guard(req, reply, 'offers', 120, params);
    const i = parse(OfferSearch, q);
    return this.svc.open(a.business, a.branch, req.ip, (trx, at) => this.svc.offers(trx, at, i));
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
  private token(t: string) {
    const r = HoldToken.safeParse(t);
    if (!r.success) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This hold was not found. Search again.' });
    return r.data;
  }
}
