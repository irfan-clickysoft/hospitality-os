import { Body, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Param, ParseUUIDPipe, Post, Put, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { OwnOriginCheck, Public, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { GuestPortalService } from '../guest-portal/guest-portal.service.js';
import { loadIdentityConfig } from '../identity/identity.config.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { readCookie } from '../identity/session.principal-resolver.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { DepositRuleService } from './deposit-rule.service.js';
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
  constructor(@Inject(OnlinePaymentsService) private readonly svc: OnlinePaymentsService, @Inject(DepositRuleService) private readonly rule: DepositRuleService) {}
  @Get('reservations/:reservationId/online-payments') @RequirePermission('folio.view', P)
  async list(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { const d = await this.svc.forReservation(p, r); return { ...d, soon: d.canAsk && !d.items.length && await this.rule.soon(p, r) }; }
  @Post('reservations/:reservationId/online-payments') @RequirePermission('payment.take', P)
  create(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string, @Body() b: unknown) { return this.svc.create(p, r, me(), parse(S.CreateRequest, b ?? {})); }
  @Post('online-payments/:id/cancel') @RequirePermission('payment.take', P) @HttpCode(200)
  cancel(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.svc.cancel(p, id, me()); }
  @Post('online-payments/:id/check') @RequirePermission('payment.take', P) @HttpCode(200)
  check(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.svc.checkNow(p, id); }
  /** The message with the guest's link was sent from the desk. */
  @Post('online-payments/:id/told') @RequirePermission('payment.take', P) @HttpCode(200)
  told(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Body() b: unknown) { const i = parse(S.Told, b); return this.svc.told(p, id, me(), i.how, i.reminder); }
  /** Asking for deposits by itself: the branch's rule. */
  @Get('online-payments/rule') @RequirePermission('property.view', P)
  getRule(@Param('propertyId', uuid()) p: string) { return this.rule.get(p); }
  @Put('online-payments/rule') @RequirePermission('property.manage', P)
  saveRule(@Param('propertyId', uuid()) p: string, @Body() b: unknown) { return this.rule.save(p, me(), parse(S.SaveRule, b)); }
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
  async start(@Param('token') token: string, @Body() b: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!this.limiter.allow(`guestpay:${token}`, 10, 600_000)) throw new HttpException({ code: 'TOO_MANY_TRIES', message: 'Too many tries. Wait a few minutes and try again.' }, 429);
    const given = parse(S.PayContact, b ?? {});
    const c = await this.portal.withToken(token, (id) => this.svc.start(id, given));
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
  /** PayFast's support says it posts a form, while one of its guides still says the address's own parameters: either is read, and checked the same way. */
  @Public() @OwnOriginCheck() @Post('payfast') @HttpCode(200)
  posted(@Body() body: unknown, @Req() req: FastifyRequest) { return this.take(body && typeof body === 'object' && Object.keys(body).length ? body : req.query, req); }
  @Public() @Get('payfast')
  asked(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) { reply.header('Cache-Control', 'no-store'); return this.take(req.query, req); }
  private async take(message: unknown, req: FastifyRequest) {
    const answer = await this.svc.receive(message, req.headers);
    if (!answer) throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Not accepted' });
    return answer;
  }
}
