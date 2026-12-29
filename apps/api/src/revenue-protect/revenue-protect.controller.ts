import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put, Query, UnprocessableEntityException } from '@nestjs/common';
import { holdsCardNumber } from '@hos/revenue-protect';
import type { ZodType } from 'zod';
import { z } from 'zod';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { RpCasesService } from './cases.service.js';
import { PoliciesService } from './policies.service.js';
import { RevenueProtectService } from './revenue-protect.service.js';
import * as S from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
/** What staff type is checked like any input, and refused outright if it holds what looks like a card number: none is ever stored (docs/revenue-protect/09-security-and-pci.md). */
const read = <T>(schema: ZodType<T>, body: unknown): T => {
  if (holdsCardNumber(body)) throw new UnprocessableEntityException({ code: 'CARD_NUMBER_IN_TEXT', message: 'This looks like a card number. Stay360 never stores card numbers: leave it out. (A list of numbers is read as one: put commas between them.)' });
  return parse(schema, body);
};

/** Revenue Protect: payment assurance, follow-up, no-shows and staff-assisted OTA work at one branch. */
@Controller('v1/properties/:propertyId/revenue-protect')
export class RevenueProtectController {
  constructor(@Inject(RevenueProtectService) private readonly svc: RevenueProtectService, @Inject(PoliciesService) private readonly policies: PoliciesService, @Inject(RpCasesService) private readonly cases: RpCasesService) {}

  // the work: what needs attention, and one booking in full
  @Get('attention') @RequirePermission('revenue_protect.view', P)
  attention(@Param('propertyId', uuid()) p: string) { return this.svc.attention(p, me()); }
  @Get('bookings/:reservationId') @RequirePermission('revenue_protect.view', P)
  booking(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.booking(p, r, me()); }
  @Post('bookings/:reservationId/contacts') @RequirePermission('revenue_protect.follow_up', P)
  contact(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string, @Body() b: unknown) { return this.svc.contact(p, r, me(), read(S.Contact, b)); }
  @Post('tasks/:taskId/done') @RequirePermission('revenue_protect.follow_up', P) @HttpCode(200)
  taskDone(@Param('propertyId', uuid()) p: string, @Param('taskId', uuid()) t: string, @Body() b: unknown) { return this.svc.taskDone(p, t, me(), read(S.TaskDone, b)); }
  /** Waive, give more time, or revoke: a manager's decision, with a fresh second factor. */
  @Post('bookings/:reservationId/exceptions') @RequirePermission('revenue_protect.exception', P)
  exception(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string, @Body() b: unknown) { return this.svc.exception(p, r, me(), read(S.Exception, b)); }
  @Get('no-shows') @RequirePermission('revenue_protect.view', P)
  noShows(@Param('propertyId', uuid()) p: string) { return this.svc.noShows(p, me()); }
  @Get('no-show-rates') @RequirePermission('revenue_protect.view', P)
  noShowRates(@Param('propertyId', uuid()) p: string) { return this.svc.noShowRates(p); }

  // OTA work done by a person at the OTA, recorded here
  @Get('cases') @RequirePermission('revenue_protect.view', P)
  listCases(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { return this.cases.list(p, parse(z.object({ status: z.enum(['OPEN', 'ALL']).default('OPEN') }), q ?? {}).status); }
  @Post('bookings/:reservationId/cases') @RequirePermission('revenue_protect.ota_case', P)
  openCase(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string, @Body() b: unknown) { return this.cases.open(p, r, me(), read(S.OpenCase, b)); }
  /** The manager's steps check the approval right and the second factor themselves. */
  @Post('cases/:caseId/steps') @RequirePermission('revenue_protect.ota_case', P) @HttpCode(200)
  caseStep(@Param('propertyId', uuid()) p: string, @Param('caseId', uuid()) c: string, @Body() b: unknown) { return this.cases.step(p, c, me(), read(S.CaseStep, b)); }

  // results
  @Get('dashboard') @RequirePermission('revenue_protect.report', P)
  dashboard(@Param('propertyId', uuid()) p: string, @Query() q: unknown) { return this.svc.dashboard(p, parse(S.Period, q)); }
  @Get('capabilities') @RequirePermission('revenue_protect.view', P)
  capabilities(@Param('propertyId', uuid()) p: string) { return this.svc.capabilities(p); }

  // settings
  @Get('settings') @RequirePermission('revenue_protect.view', P)
  settings(@Param('propertyId', uuid()) p: string) { return this.svc.getSettings(p); }
  @Put('settings') @RequirePermission('revenue_protect.manage', P)
  saveSettings(@Param('propertyId', uuid()) p: string, @Body() b: unknown) { return this.svc.saveSettings(p, me(), read(S.Settings, b)); }
  @Put('channels/:source') @RequirePermission('revenue_protect.manage', P)
  saveChannel(@Param('propertyId', uuid()) p: string, @Param('source') source: string, @Body() b: unknown) { return this.svc.saveChannel(p, parse(z.enum(S.OTA_SOURCES), source), me(), read(S.ChannelProfile, b)); }

  // payment policies
  @Get('policies') @RequirePermission('revenue_protect.view', P)
  listPolicies(@Param('propertyId', uuid()) p: string) { return this.policies.list(p); }
  @Post('policies') @RequirePermission('revenue_protect.manage', P)
  draft(@Param('propertyId', uuid()) p: string, @Body() b: unknown) { return this.policies.draft(p, me(), read(S.Policy, b)); }
  @Post('policies/simulate') @RequirePermission('revenue_protect.view', P) @HttpCode(200)
  simulate(@Param('propertyId', uuid()) p: string, @Body() b: unknown) { return this.policies.simulate(p, me(), parse(S.Simulate, b)); }
  @Put('policies/:id') @RequirePermission('revenue_protect.manage', P)
  edit(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.policies.edit(p, id, me(), read(S.PolicyEdit, b)); }
  @Delete('policies/:id') @RequirePermission('revenue_protect.manage', P)
  discard(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.policies.discard(p, id, me()); }
  @Post('policies/:id/publish') @RequirePermission('revenue_protect.policy_publish', P) @HttpCode(200)
  publish(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.policies.publish(p, id, me()); }
  @Post('policies/:id/retire') @RequirePermission('revenue_protect.policy_publish', P) @HttpCode(200)
  retire(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { return this.policies.retire(p, id, me()); }
}
