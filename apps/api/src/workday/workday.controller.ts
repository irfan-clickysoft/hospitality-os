import { Controller, Get, Inject, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { z } from 'zod';
import { parse } from '../common/validate.js';
import { businessDate } from '../property-setup/schemas.js';
import { Authenticated, RequirePermission } from '../authz/decorators.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { WorkdayService } from './workday.service.js';

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId')
export class WorkdayController {
  constructor(@Inject(WorkdayService) private readonly svc: WorkdayService) {}
  /** The front desk's queue: arrivals and departures with the problems that will stop or slow each one, worked out on the server. */
  @Get('today') @RequirePermission('reservation.view', P)
  today(@Param('propertyId', uuid()) pid: string) { return this.svc.today(pid); }
  /** Sales and money received for a day: what the managers watch while the day is open. */
  @Get('sales-summary') @RequirePermission('management.view', P)
  sales(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.salesSummary(pid, parse(z.object({ date: businessDate.optional() }), q).date); }
  /** One day at the branch, today or any earlier day: arrivals, departures, in house, no-shows, cancellations, bookings taken, sales and money. */
  @Get('day-review') @RequirePermission('management.view', P)
  dayReview(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.dayReview(pid, parse(z.object({ date: businessDate }), q).date); }
  /** What is waiting on this person at this property; each item appears only if they hold the permission to act on it. */
  @Get('inbox') @Authenticated()
  inbox(@Param('propertyId', uuid()) pid: string) { return this.svc.inbox(pid, currentTenant().actorId!); }
}
