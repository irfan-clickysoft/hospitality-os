import { BadRequestException, Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FnbService } from './fnb.service.js';
import * as S from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

@Controller('v1/properties/:propertyId/fnb')
export class FnbController {
  constructor(@Inject(FnbService) private readonly svc: FnbService) {}
  @Get('menu') @RequirePermission('fnb.order', P)
  menu(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.menu(pid, parse(S.MenuQuery, q).all); }
  @Post('menu') @RequirePermission('menu.manage', P)
  addItem(@Param('propertyId', uuid()) pid: string, @Body() body: unknown) { return this.svc.createItem(pid, me(), parse(S.CreateItem, body)); }
  @Patch('menu/:itemId') @RequirePermission('menu.manage', P)
  editItem(@Param('propertyId', uuid()) pid: string, @Param('itemId', uuid()) id: string, @Body() body: unknown) { return this.svc.updateItem(pid, id, me(), parse(S.UpdateItem, body)); }
  @Get('in-house') @RequirePermission('fnb.order', P)
  inHouse(@Param('propertyId', uuid()) pid: string) { return this.svc.inHouse(pid); }
  @Get('orders') @RequirePermission('fnb.order', P)
  queue(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.queue(pid, parse(S.QueueQuery, q)); }
  @Post('orders') @RequirePermission('fnb.order', P)
  create(@Param('propertyId', uuid()) pid: string, @Body() body: unknown) { return this.svc.create(pid, me(), parse(S.CreateOrder, body)); }
  /** The kitchen's own charge for something that is not on the menu. On the bill at once from someone who sets the menu's prices; from a cook, once it is approved. Requires an Idempotency-Key header: a second press or a retry must not bill the guest twice. */
  @Post('charges') @RequirePermission('fnb.manage', P)
  async charge(@Param('propertyId', uuid()) pid: string, @Headers('idempotency-key') key: string | undefined, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!key) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header (8–200 characters) with every charge' });
    const r = await this.svc.charge(pid, me(), key, parse(S.Charge, body));
    reply.status(r.replayed ? 200 : 201);
    return r.body;
  }
  @Get('reservations/:id/orders') @RequirePermission('folio.view', P)
  forReservation(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.forReservation(pid, id); }
  /** Yes or no to something a cook wants to sell that is not on the menu. */
  @Post('orders/:orderId/approve') @RequirePermission('menu.manage', P) @HttpCode(200)
  approve(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string) { return this.svc.approve(pid, id, me()); }
  @Post('orders/:orderId/refuse') @RequirePermission('menu.manage', P) @HttpCode(200)
  refuse(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string, @Body() body: unknown) { return this.svc.refuse(pid, id, me(), parse(S.Cancel, body).reason); }
  @Post('orders/:orderId/prepare') @RequirePermission('fnb.order', P) @HttpCode(200)
  prepare(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string) { return this.svc.prepare(pid, id, me()); }
  @Post('orders/:orderId/ready') @RequirePermission('fnb.order', P) @HttpCode(200)
  ready(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string) { return this.svc.ready(pid, id, me()); }
  @Post('orders/:orderId/deliver') @RequirePermission('fnb.order', P) @HttpCode(200)
  deliver(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string) { return this.svc.deliver(pid, id, me()); }
  /** The guest is leaving: the front desk says whether they had this order (on the bill) or not (cancelled, with the reason). */
  @Post('orders/:orderId/at-check-out') @RequirePermission('frontdesk.check_out', P) @HttpCode(200)
  atCheckOut(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string, @Body() body: unknown) { return this.svc.atCheckOut(pid, id, me(), parse(S.AtCheckOut, body)); }
  @Post('orders/:orderId/cancel') @RequirePermission('fnb.order', P) @HttpCode(200)
  cancel(@Param('propertyId', uuid()) pid: string, @Param('orderId', uuid()) id: string, @Body() body: unknown) { return this.svc.cancel(pid, id, me(), parse(S.Cancel, body).reason); }
}
