import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { DashboardService } from './dashboard.service.js';
import { ManagementService } from './management.service.js';

const Q = z.object({ from: businessDate.optional(), to: businessDate.optional() }).refine((v) => !v.from || !v.to || v.to >= v.from, { message: 'to cannot be before from' });
const DAY = 86_400_000;
const DQ = z.object({ from: businessDate.optional(), to: businessDate.optional(), propertyId: uuid.optional() })
  .refine((v) => !v.from || !v.to || v.to >= v.from, { message: 'to cannot be before from' })
  .refine((v) => !v.from || !v.to || (Date.parse(v.to) - Date.parse(v.from)) / DAY <= 400, { message: 'choose at most 400 days' });

@Controller('v1/management')
export class ManagementController {
  constructor(@Inject(ManagementService) private readonly svc: ManagementService, @Inject(DashboardService) private readonly dash: DashboardService) {}
  /** The properties you may see are decided inside: a user with the permission at one property sees only that one. */
  @Get('overview') @RequirePermission('management.view', { anyScope: true })
  overview(@Query() q: unknown) { const x = parse(Q, q); return this.svc.overview(currentTenant().actorId!, x.from, x.to); }
  /** The owner's dashboard: done in a period, coming up, and each person's work. The team part needs the audit view or staff management at a property. */
  @Get('dashboard') @RequirePermission('management.view', { anyScope: true })
  dashboard(@Query() q: unknown) { const x = parse(DQ, q); return this.dash.dashboard(currentTenant().actorId!, x); }
}
