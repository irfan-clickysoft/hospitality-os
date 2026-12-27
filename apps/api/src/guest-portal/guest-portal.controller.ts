import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { GuestAboutService } from './about.js';
import { GuestSelfService } from './self-service.js';
import { OffersService } from '../offers/offers.js';
import { ApplyBody, GuestChangesService, PreviewBody, RoomsQuery, SendBody } from './changes.js';
import { GuestPortalService } from './guest-portal.service.js';
import { HotelTextsService } from './hotel-texts.js';
import { sendManifest } from './install.js';
import { PreCheckinBody, PreCheckinService } from './pre-checkin.js';
import { GuestProblemService, ProblemBody, StillWrong } from './problems.js';
import { GuestOrderBody, GuestRoomService } from './room-service.js';
import * as S from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

/** The guest's own booking page. No sign-in: the long random link is the key, and every answer is limited to that one booking. */
@Controller('v1/guest')
export class GuestPortalController {
  constructor(@Inject(GuestPortalService) private readonly svc: GuestPortalService, @Inject(HotelTextsService) private readonly texts: HotelTextsService,
    @Inject(GuestAboutService) private readonly about: GuestAboutService, @Inject(GuestSelfService) private readonly self: GuestSelfService, @Inject(OffersService) private readonly offers: OffersService) {}
  /** The guest takes an offer on their booking page: an upgrade, a late check-out or an extra (D3 slice 3). */
  @Public() @Post('booking/:token/offers/:offerId') @HttpCode(200)
  takeOffer(@Param('token') token: string, @Param('offerId', new ParseUUIDPipe()) offerId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.svc.withToken(token, (id) => this.offers.takeAsGuest(id, offerId));
  }
  /** The guest checks themselves in, where the branch offers it and everything is ready (22.06). */
  @Public() @Post('booking/:token/check-in') @HttpCode(200)
  selfCheckIn(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.svc.withToken(token, (id) => this.self.checkIn(id));
  }
  /** The guest checks themselves out on the day they leave, once the bill is settled (06.23). */
  @Public() @Post('booking/:token/check-out') @HttpCode(200)
  selfCheckOut(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.svc.withToken(token, (id) => this.self.checkOut(id));
  }
  /** The guest's preferences and dates worth celebrating, where the branch asks for them (22.05). */
  @Public() @Put('booking/:token/about')
  saveAbout(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.svc.withToken(token, (id) => this.about.save(id, body));
  }

  @Public() @Get('booking/:token')
  page(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    return this.svc.withToken(token, (id) => this.svc.page(id));
  }

  /** The hotel's own texts in Urdu, asked for only by a guest who reads the page in Urdu. */
  @Public() @Get('booking/:token/urdu')
  urdu(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex');
    return this.svc.withToken(token, (id) => this.texts.forBooking(id));
  }

  /** The booking page's own "Install app" / "Add to Home Screen": opens this booking, not the staff sign-in. */
  @Public() @Get('booking/:token/manifest.webmanifest')
  async install(@Param('token') token: string, @Res() reply: FastifyReply) {
    return sendManifest(reply, await this.svc.withToken(token, (id) => this.svc.install(id, token)));
  }

  @Public() @Post('booking/:token/feedback') @HttpCode(201)
  feedback(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const input = parse(S.GuestFeedback, body);
    return this.svc.withToken(token, (id) => this.svc.feedback(id, input));
  }

  @Public() @Post('booking/:token/requests') @HttpCode(201)
  request(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const input = parse(S.GuestRequest, body);
    return this.svc.withToken(token, (id) => this.svc.request(id, input));
  }

  @Public() @Get('booking/:token/house-rules')
  async houseRules(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const f = await this.svc.withToken(token, (id) => this.svc.houseRules(id));
    reply.header('Content-Type', f.type).header('Content-Disposition', 'inline').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    return new StreamableFile(f.stream());
  }
}

/** Changing the booking on the private link: what it would cost, sending it to the hotel, and taking it back. */
@Controller('v1/guest/booking/:token/changes')
export class GuestChangesController {
  constructor(@Inject(GuestChangesService) private readonly svc: GuestChangesService, @Inject(GuestPortalService) private readonly portal: GuestPortalService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  /** Working out a price locks the nights for a moment, so one link can only ask so often. */
  private guard(token: string, reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    if (!this.limiter.allow(`guestchange:${token}`, 60, 600_000)) throw new HttpException({ code: 'RATE_LIMITED', message: 'Too many tries. Wait a few minutes and try again.' }, 429);
  }
  @Public() @Get('rooms')
  rooms(@Param('token') token: string, @Query() q: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    this.guard(token, reply); const input = parse(RoomsQuery, q);
    return this.portal.withToken(token, (id) => this.svc.roomsToAdd(id, input));
  }
  @Public() @Post('preview') @HttpCode(200)
  preview(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    this.guard(token, reply); const input = parse(PreviewBody, body);
    return this.portal.withToken(token, (id) => this.svc.preview(id, input.change));
  }
  @Public() @Post() @HttpCode(201)
  send(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    this.guard(token, reply); const input = parse(SendBody, body);
    return this.portal.withToken(token, (id) => this.portal.sendChange(id, input));
  }
  @Public() @Post(':changeId/withdraw') @HttpCode(200)
  withdraw(@Param('token') token: string, @Param('changeId', new ParseUUIDPipe()) changeId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.withdraw(id, changeId));
  }
}

/** What hotel staff see and do. */
@Controller('v1')
export class GuestRequestsController {
  constructor(@Inject(GuestPortalService) private readonly svc: GuestPortalService, @Inject(GuestChangesService) private readonly changes: GuestChangesService) {}

  @Get('properties/:propertyId/reservations/:reservationId/guest-link') @RequirePermission('reservation.view', P)
  link(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.tokenFor(p, r); }

  @Get('properties/:propertyId/guest-requests') @RequirePermission('reservation.view', P)
  list(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { return this.svc.list(p, parse(S.ListRequests, q)); }

  @Patch('properties/:propertyId/guest-requests/:requestId') @RequirePermission('reservation.modify', P)
  handle(@Param('propertyId', uuid()) p: string, @Param('requestId', uuid()) id: string, @Body() body: unknown) { return this.svc.handle(p, id, parse(S.HandleRequest, body)); }

  /** Makes the change the guest asked for (dates, a room more or fewer, cancelling), at the price they were shown. Cancelling also needs the permission to cancel. */
  @Post('properties/:propertyId/guest-requests/:requestId/apply') @RequirePermission('reservation.modify', P) @HttpCode(200)
  apply(@Param('propertyId', uuid()) p: string, @Param('requestId', uuid()) id: string, @Body() body: unknown) { return this.changes.apply(p, id, currentTenant().actorId!, parse(ApplyBody, body ?? {})); }
}

const upload = async (req: FastifyRequest) => {
  if (!req.isMultipart()) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Send the file as an upload' });
  const part = await req.file(); if (!part) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'No file was sent' });
  const fields: Record<string, string> = {}; for (const [k, v] of Object.entries(part.fields ?? {})) { const x = v as { value?: unknown }; if (x && typeof x.value === 'string') fields[k] = x.value; }
  return { data: await part.toBuffer(), fields };
};

/** The guest's side, on the private booking link. */
@Controller('v1/guest/booking/:token/pre-checkin')
export class GuestPreCheckinController {
  constructor(@Inject(PreCheckinService) private readonly svc: PreCheckinService, @Inject(GuestPortalService) private readonly portal: GuestPortalService) {}
  @Public() @Put()
  save(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const input = parse(PreCheckinBody, body);
    return this.portal.withToken(token, (id) => this.svc.save(id, input));
  }
  @Public() @Post('files') @HttpCode(201)
  async add(@Param('token') token: string, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const { data, fields } = await upload(req);
    return this.portal.withToken(token, (id) => this.svc.addFile(id, data, fields));
  }
  @Public() @Delete('files/:fileId')
  remove(@Param('token') token: string, @Param('fileId', new ParseUUIDPipe()) fileId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.removeFile(id, fileId));
  }
}

/** Room service on the private booking link: the menu, one dish's choices, placing an order to the room, taking it back before the kitchen starts, and where the orders are. */
@Controller('v1/guest/booking/:token/room-service')
export class GuestRoomServiceController {
  constructor(@Inject(GuestRoomService) private readonly svc: GuestRoomService, @Inject(GuestPortalService) private readonly portal: GuestPortalService) {}
  @Public() @Get('menu')
  menu(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.menu(id));
  }
  @Public() @Get('items/:itemId')
  item(@Param('token') token: string, @Param('itemId', new ParseUUIDPipe()) itemId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.item(id, itemId));
  }
  @Public() @Get('orders')
  orders(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.orders(id));
  }
  @Public() @Post('orders') @HttpCode(201)
  order(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const input = parse(GuestOrderBody, body);
    return this.portal.withToken(token, (id) => this.svc.order(id, input));
  }
  @Public() @Post('orders/:orderId/cancel') @HttpCode(200)
  cancel(@Param('token') token: string, @Param('orderId', new ParseUUIDPipe()) orderId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.cancel(id, orderId));
  }
}

/** "Something not right?" on the private booking link: report a problem during the stay, see where reports stand, and say one is still not right. */
@Controller('v1/guest/booking/:token/problems')
export class GuestProblemsController {
  constructor(@Inject(GuestProblemService) private readonly svc: GuestProblemService, @Inject(GuestPortalService) private readonly portal: GuestPortalService) {}
  @Public() @Get()
  mine(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    return this.portal.withToken(token, (id) => this.svc.mine(id));
  }
  @Public() @Post() @HttpCode(201)
  report(@Param('token') token: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const input = parse(ProblemBody, body);
    return this.portal.withToken(token, (id) => this.svc.report(id, input));
  }
  @Public() @Post(':caseId/photos') @HttpCode(201)
  async addPhoto(@Param('token') token: string, @Param('caseId', new ParseUUIDPipe()) caseId: string, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const { data } = await upload(req);
    return this.portal.withToken(token, (id) => this.svc.addPhoto(id, caseId, data));
  }
  @Public() @Get(':caseId/photos/:photoId')
  async photo(@Param('token') token: string, @Param('caseId', new ParseUUIDPipe()) caseId: string, @Param('photoId', new ParseUUIDPipe()) photoId: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const f = await this.portal.withToken(token, (id) => this.svc.photo(id, caseId, photoId));
    reply.header('Content-Type', f.type).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
    return new StreamableFile(f.data);
  }
  @Public() @Post(':caseId/still-wrong') @HttpCode(200)
  stillWrong(@Param('token') token: string, @Param('caseId', new ParseUUIDPipe()) caseId: string, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store');
    const input = parse(StillWrong, body);
    return this.portal.withToken(token, (id) => this.svc.stillWrong(id, caseId, input.note));
  }
}
