import { Body, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Param, ParseUUIDPipe, Post, Put, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { OwnOriginCheck, Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { GuestPortalService } from '../guest-portal/guest-portal.service.js';
import { loadIdentityConfig } from '../identity/identity.config.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { readCookie } from '../identity/session.principal-resolver.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { GatewayMerchantsService } from './merchants.service.js';
import { OnlinePaymentsService } from './online-payments.service.js';
import * as S from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

/** The hotel's keys at the gateway, on its gateway payment account. */
@Controller('v1/payment-accounts/:id/gateway')
export class GatewayMerchantController {
  constructor(@Inject(GatewayMerchantsService) private readonly svc: GatewayMerchantsService) {}
  @Get() @RequirePermission('paymentaccount.view', { anyScope: true })
  get(@Param('id', uuid()) id: string) { return this.svc.get(id); }
  @Put() @RequirePermission('paymentaccount.manage')
  save(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.save(id, me(), parse(S.SaveMerchant, b)); }
}

@Controller('v1/properties/:propertyId')
export class OnlinePaymentsController {
  constructor(@Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService) {}
  @Get('reservations/:reservationId/online-payments') @RequirePermission('folio.view', P)
  list(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.forReservation(p, r); }
  @Post('reservations/:reservationId/online-payments') @RequirePermission('payment.take', P)
  create(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string, @Body() b: unknown) { return this.svc.create(p, r, me(), parse(S.CreateRequest, b ?? {})); }
  @Post('online-payments/:id/cancel') @RequirePermission('payment.take', P) @HttpCode(200)
  cancel(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.svc.cancel(p, id, me()); }
  @Post('online-payments/:id/check') @RequirePermission('payment.take', P) @HttpCode(200)
  check(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.svc.checkNow(p, id); }
  @Get('online-payments/review') @RequirePermission('payment.verify', P)
  toReview(@Param('propertyId', uuid()) p: string) { return this.svc.toReview(p); }
  @Post('online-payments/:id/reviewed') @RequirePermission('payment.verify', P) @HttpCode(200)
  reviewed(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.reviewed(p, id, me(), parse(S.Reviewed, b).note); }
}

/** The guest's side: going to the gateway, and coming back. */
@Controller('v1/guest')
export class GuestOnlinePaymentController {
  private readonly secure = loadIdentityConfig().cookieSecure;
  constructor(@Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService, @Inject(GuestPortalService) private readonly portal: GuestPortalService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  private get cookie() { return this.secure ? '__Host-hos_pay' : 'hos_pay'; }

  /**
   * The booking link is the key to the guest's page, so the gateway is never given it: the guest's own browser keeps it for the way back.
   */
  @Public() @Post('booking/:token/online-payment') @HttpCode(200)
  async start(@Param('token') token: string, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!this.limiter.allow(`guestpay:${token}`, 10, 600_000)) throw new HttpException({ code: 'TOO_MANY_TRIES', message: 'Too many tries. Wait a few minutes and try again.' }, 429);
    const c = await this.portal.withToken(token, (id) => this.svc.start(id));
    reply.header('Cache-Control', 'no-store').header('set-cookie', `${this.cookie}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${this.secure ? '; Secure' : ''}; Max-Age=7200`);
    return c;
  }
  /** Back from the gateway. Whatever the address says, it proves nothing: the guest goes to their booking page, which shows what our own records say. */
  @Public() @Get('pay-return')
  back(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
    const token = readCookie(req.headers.cookie, this.cookie);
    reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    if (token && /^[0-9a-f]{32}-[0-9a-f]{32}$/.test(token)) return reply.code(303).header('Location', `/#/b/${token}`).send();
    return reply.type('text/plain; charset=utf-8').send('Thank you. Open your booking link again to see your payment.');
  }
  /** Some gateways send the browser back with a form, from their own address: turned into an ordinary visit, which also lets the browser send its cookie. */
  @Public() @OwnOriginCheck() @Post('pay-return')
  backByForm(@Res() reply: FastifyReply) { return reply.code(303).header('Location', '/v1/guest/pay-return').send(); }
}

/** Where PayFast tells us what became of a payment. Public and from another address, but nothing is believed unless PayFast's signature on it holds. */
@Controller('v1/hooks')
export class GatewayHooksController {
  constructor(@Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService) {}
  @Public() @OwnOriginCheck() @Post('payfast') @HttpCode(200)
  async payfast(@Body() body: unknown, @Req() req: FastifyRequest) {
    if (!(await this.svc.receive(body, req.headers))) throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Not accepted' });
    return { ok: true };
  }
}
