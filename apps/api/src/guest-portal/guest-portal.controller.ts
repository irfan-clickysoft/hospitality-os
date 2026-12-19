import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { GuestPortalService } from './guest-portal.service.js';
import { PreCheckinBody, PreCheckinService } from './pre-checkin.js';
import * as S from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

/** The guest's own booking page. No sign-in: the long random link is the key, and every answer is limited to that one booking. */
@Controller('v1/guest')
export class GuestPortalController {
  constructor(@Inject(GuestPortalService) private readonly svc: GuestPortalService) {}

  @Public() @Get('booking/:token')
  page(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store').header('X-Robots-Tag', 'noindex').header('Referrer-Policy', 'no-referrer');
    return this.svc.withToken(token, (id) => this.svc.page(id));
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
}

/** What hotel staff see and do. */
@Controller('v1')
export class GuestRequestsController {
  constructor(@Inject(GuestPortalService) private readonly svc: GuestPortalService) {}

  @Get('properties/:propertyId/reservations/:reservationId/guest-link') @RequirePermission('reservation.view', P)
  link(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.tokenFor(p, r); }

  @Get('properties/:propertyId/guest-requests') @RequirePermission('reservation.view', P)
  list(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { return this.svc.list(p, parse(S.ListRequests, q)); }

  @Patch('properties/:propertyId/guest-requests/:requestId') @RequirePermission('reservation.modify', P)
  handle(@Param('propertyId', uuid()) p: string, @Param('requestId', uuid()) id: string, @Body() body: unknown) { return this.svc.handle(p, id, parse(S.HandleRequest, body)); }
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
