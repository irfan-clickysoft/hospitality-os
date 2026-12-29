import { Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { RateChangesService } from './rate-changes.service.js';
import { RatesService } from './rates.service.js';
import * as S from './schemas.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId')
export class RatesController {
  constructor(@Inject(RatesService) private readonly svc: RatesService, @Inject(RateChangesService) private readonly changes: RateChangesService) {}

  @Get('rate-plans') @RequirePermission('reservation.view', P)
  plans(@Param('propertyId', uuid()) id: string) { return this.svc.listPlans(id).then((items) => ({ items })); }
  @Post('rate-plans') @RequirePermission('rate.manage', P)
  addPlan(@Param('propertyId', uuid()) id: string, @Body() body: unknown) { return this.svc.createPlan(id, parse(S.CreatePlan, body)); }
  @Get('rate-plans/:planId') @RequirePermission('reservation.view', P)
  plan(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string) { return this.svc.getPlan(id, plan); }
  @Patch('rate-plans/:planId') @RequirePermission('rate.manage', P)
  editPlan(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Body() body: unknown) { return this.svc.updatePlan(id, plan, parse(S.UpdatePlan, body)); }

  @Put('rate-plans/:planId/base-rates') @RequirePermission('rate.manage', P)
  base(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Body() body: unknown) { return this.svc.setBaseRates(id, plan, parse(S.SetBaseRates, body)); }
  @Post('rate-plans/:planId/seasons') @RequirePermission('rate.manage', P)
  season(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Body() body: unknown) { return this.changes.propose(currentTenant().actorId!, id, plan, 'SEASON_ADD', parse(S.CreateSeason, body)); }
  @Delete('rate-plans/:planId/seasons/:seasonId') @RequirePermission('rate.manage', P) @HttpCode(200)
  rmSeason(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Param('seasonId', uuid()) s: string) { return this.changes.propose(currentTenant().actorId!, id, plan, 'SEASON_DELETE', { seasonId: s }); }
  @Post('rate-plans/:planId/overrides') @RequirePermission('rate.manage', P) @HttpCode(200)
  async overrides(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Body() body: unknown) { const i = parse(S.SetOverrides, body); return i.dryRun ? this.svc.setOverrides(id, plan, i) : this.changes.propose(currentTenant().actorId!, id, plan, 'OVERRIDE', i); }
  @Post('rate-plans/:planId/restrictions') @RequirePermission('rate.manage', P)
  restriction(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Body() body: unknown) { return this.changes.propose(currentTenant().actorId!, id, plan, 'RESTRICTION_ADD', parse(S.CreateRestriction, body)); }
  @Delete('rate-plans/:planId/restrictions/:restrictionId') @RequirePermission('rate.manage', P) @HttpCode(200)
  rmRestriction(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Param('restrictionId', uuid()) r: string) { return this.changes.propose(currentTenant().actorId!, id, plan, 'RESTRICTION_DELETE', { restrictionId: r }); }

  /** Seasons, date prices and restrictions wait here until a different manager approves them. */
  @Get('rate-changes') @RequirePermission('rate.manage', P)
  changeList(@Param('propertyId', uuid()) id: string, @Query('status') status?: string) { return this.changes.list(id, status); }
  @Post('rate-changes/:changeId/decision') @RequirePermission('rate.approve', P) @HttpCode(200)
  decide(@Param('propertyId', uuid()) id: string, @Param('changeId', uuid()) c: string, @Body() body: unknown) { const b = parse(S.RateChangeDecision, body); return this.changes.decide(currentTenant().actorId!, id, c, b.approve, b.note); }
  @Post('rate-changes/:changeId/cancel') @RequirePermission('rate.manage', P) @HttpCode(200)
  cancelChange(@Param('propertyId', uuid()) id: string, @Param('changeId', uuid()) c: string) { return this.changes.cancel(currentTenant().actorId!, id, c); }

  @Get('rate-calendar') @RequirePermission('reservation.view', P)
  calendar(@Param('propertyId', uuid()) id: string, @Query() q: unknown) { const { planId, from, to } = parse(S.CalendarQuery, q); return this.svc.calendar(id, planId, from, to); }

  /** Availability + prices for a stay: every sellable room-type × rate-plan option, with a signed quote token for the bookable ones. */
  @Post('quotes') @RequirePermission('reservation.create', P) @HttpCode(200)
  quote(@Param('propertyId', uuid()) id: string, @Body() body: unknown) { return this.svc.quoteAsked(id, currentTenant().actorId!, parse(S.QuoteRequest, body)); }
}
