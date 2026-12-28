import { Body, Controller, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { Public } from '../authz/decorators.js';
import { GuestPortalService } from '../guest-portal/guest-portal.service.js';
import { LoyaltyService } from './loyalty.js';

/** Joining on the guest's own booking page, where the business offers it. */
@Controller('v1/guest/booking/:token/loyalty')
export class GuestLoyaltyController {
  constructor(@Inject(LoyaltyService) private readonly svc: LoyaltyService, @Inject(GuestPortalService) private readonly tokens: GuestPortalService) {}
  @Public() @Post('join') @HttpCode(200) join(@Param('token') token: string, @Body() b: unknown) { return this.tokens.withToken(token, (id) => this.svc.joinOnPage(id, b)); }
}
