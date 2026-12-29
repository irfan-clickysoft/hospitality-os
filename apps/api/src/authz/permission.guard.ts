import { type CanActivate, type ExecutionContext, ForbiddenException, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SENSITIVE_PERMISSIONS } from '@hos/auth';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { loadIdentityConfig } from '../identity/identity.config.js';
import { safeEqual } from '../identity/tokens.js';
import { tryCurrentTenant } from '../tenancy/tenant-context.js';
import { AuthorizationService } from './authorization.service.js';
import { ALLOW_PENDING_MFA, AUTHENTICATED_ONLY, HOTEL_PAGE, OWN_ORIGIN_CHECK, PUBLIC_ROUTE, REQUIRE_PERMISSION, type RequirePermissionMeta } from './decorators.js';
import { bookOrigin } from '../booking-page/site.js';
import { hotelHosts } from '../booking-page/hotel-address.js';

const NOT_HERE = () => new NotFoundException({ code: 'NOT_FOUND', message: 'Not found' });

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard. Order: Origin check (unsafe methods) → public? → session state → CSRF → permission metadata (deny by default)
 * → sensitive-permission step-up → scoped permission decision.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly cfg = loadIdentityConfig();
  constructor(@Inject(Reflector) private readonly reflector: Reflector, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const unsafe = !SAFE.has(String(req.method).toUpperCase());
    const origin = req.headers?.origin as string | undefined;
    const targets = [ctx.getHandler(), ctx.getClass()];
    const open = !!this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets);
    const ownCheck = this.reflector.getAllAndOverride<boolean>(OWN_ORIGIN_CHECK, targets) && open;
    // A hotel's own address (booking-page/hotel-address.ts) is its booking page and nothing else: no staff route, no sign-in, and no other
    // business's page, routes or pictures. The web server sends it only the page's routes; this holds even if one were sent here another way.
    const hotel = await hotelHosts.of(req.headers?.host);
    if (hotel) {
      if (!hotel.live || !open || !this.reflector.getAllAndOverride<boolean>(HOTEL_PAGE, targets)) throw NOT_HERE();
      const p = (req.params ?? {}) as Record<string, unknown>;
      if (typeof p.business === 'string' && p.business.toLowerCase() !== hotel.slug) throw NOT_HERE();
      if (typeof p.tenantId === 'string' && p.tenantId !== hotel.tenantId) throw NOT_HERE();
    }
    // the booking page's own address (booking-page/site.ts) may send what the page sends, to the public routes only: never to a staff route.
    // A hotel's LIVE address is its page and nothing else: its origin only to the page's routes (@HotelPage), not to sign-in, invitations or
    // the sign-in for apps (D-107)
    const pageRoute = open && !!this.reflector.getAllAndOverride<boolean>(HOTEL_PAGE, targets);
    const bookPage = open && origin !== undefined && (origin === bookOrigin() || (pageRoute && await hotelHosts.isOrigin(origin)));
    if (unsafe && origin && !ownCheck && !bookPage && this.cfg.allowedOrigins.length > 0 && !this.cfg.allowedOrigins.includes(origin)) {
      throw new ForbiddenException({ code: 'ORIGIN_NOT_ALLOWED', message: 'Request origin is not allowed' });
    }

    if (open) return true;

    const authenticatedOnly = this.reflector.getAllAndOverride<boolean>(AUTHENTICATED_ONLY, targets);
    const meta = this.reflector.getAllAndOverride<RequirePermissionMeta | undefined>(REQUIRE_PERMISSION, targets);
    if (!meta && !authenticatedOnly) throw new ForbiddenException({ code: 'ROUTE_NOT_PROTECTED', message: 'Route declares no permission (deny by default)' });

    const tenant = tryCurrentTenant();
    if (!tenant?.actorId) throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Authentication required' });

    if (tenant.sessionState === 'PENDING_MFA' && !this.reflector.getAllAndOverride<boolean>(ALLOW_PENDING_MFA, targets)) {
      throw new UnauthorizedException({ code: 'MFA_PENDING', message: 'Second factor required to continue' });
    }
    if (unsafe && tenant.csrfToken && !safeEqual(String(req.headers?.['x-csrf-token'] ?? ''), tenant.csrfToken)) {
      throw new ForbiddenException({ code: 'CSRF_INVALID', message: 'Missing or invalid CSRF token' });
    }
    if (!meta) return true; // authenticated-only route

    if (SENSITIVE_PERMISSIONS.has(meta.permission)) {
      const fresh = tenant.mfaVerifiedAt && this.clock.now() - tenant.mfaVerifiedAt.getTime() <= this.cfg.stepUpMinutes * 60_000;
      if (!fresh) throw new ForbiddenException({ code: 'MFA_REQUIRED', message: 'Verify your second factor (step-up) to perform this action' });
    }

    if (meta.anyScope) {
      if (await this.authz.holdsAnywhere(tenant.actorId, meta.permission)) return true;
      throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'You do not have permission to perform this action' });
    }
    const decision = await this.authz.check(tenant.actorId, { permission: meta.permission, scope: meta.scope?.(req) });
    if (decision.effect === 'ALLOW') return true;
    if (decision.effect === 'APPROVAL_REQUIRED') throw new ForbiddenException({ code: 'APPROVAL_REQUIRED', message: decision.reason });
    throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'You do not have permission to perform this action' });
  }
}
