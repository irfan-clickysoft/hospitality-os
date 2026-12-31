import { Body, Controller, HttpCode, HttpException, Inject, Injectable, Logger, Post, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { z } from 'zod';
import { resolveTenantBySlug, withTenant, type DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { Public } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { DB_APP } from '../db/db.module.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { newToken } from '../identity/tokens.js';
import { MailService } from '../mail/mail.service.js';
import { runWithTenant } from '../tenancy/tenant-context.js';

/** A link asked for from the sign-in page is short-lived: it travels by email, and nobody vouched for the request. (A manager's link lasts 7 days.) */
export const RESET_LINK_MINUTES = 60;
const Forgot = z.object({ tenant: z.string().trim().min(2).max(63), email: z.string().trim().email().max(254) });

/**
 * "Forgot password?" on the sign-in page: emails the person a one-time link to choose a new password.
 * The answer is the same whether or not the account exists, and comes back before the lookup is done, so neither its words nor its timing
 * tell a stranger who works here. Asking changes nothing on the account: the old password and open sessions stay until the link is used.
 * A second factor, where set up, is still asked for at the next sign-in.
 */
@Injectable()
export class ForgotPasswordService {
  private readonly log = new Logger('ForgotPassword');
  constructor(@Inject(DB_APP) private readonly db: Kysely<DB>, @Inject(MailService) private readonly mail: MailService,
    @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  /** The staff app's own address, from the server's settings only: a link built from what the request names could lead to someone else's site. */
  private base() { const b = (process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, ''); return /^https?:\/\//i.test(b) ? b : null; }
  available() { return this.mail.status().configured && !!this.base(); }

  async request(input: { tenant: string; email: string }, meta: { ip?: string; userAgent?: string; requestId?: string }): Promise<void> {
    const base = this.base();
    const slug = input.tenant.toLowerCase();
    const tenant = await resolveTenantBySlug(this.db, slug);
    if (!base || !tenant || ['CANCELLED', 'ARCHIVED'].includes(tenant.status)) return;
    const ctx = { tenantId: tenant.id, actorId: undefined, requestId: meta.requestId, ip: meta.ip, userAgent: meta.userAgent };
    const made = await runWithTenant(ctx, () => withTenant(this.db, tenant.id, async (trx) => {
      const user = await trx.selectFrom('staff_user').select(['id', 'email', 'full_name', 'status', 'password_hash']).where('email', '=', input.email).executeTakeFirst();
      if (!user || user.status !== 'ACTIVE' || !user.password_hash) return null;          // invited or disabled people go through a manager
      // every email is kept under a branch: the person's own where they have one, else the business's first
      const p = await sql<{ id: string; name: string }>`
        SELECT p.id, p.name FROM property p WHERE p.tenant_id = ${tenant.id}
        ORDER BY EXISTS (SELECT 1 FROM role_assignment ra WHERE ra.user_id = ${user.id} AND ra.scope_type = 'PROPERTY' AND ra.scope_id = p.id) DESC, p.name LIMIT 1`.execute(trx);
      if (!p.rows[0]) return null;
      const t = newToken(tenant.id);
      const row = await trx.insertInto('user_token').values({ tenant_id: tenant.id, user_id: user.id, purpose: 'PASSWORD_RESET', token_hash: t.hash, expires_at: new Date(this.clock.now() + RESET_LINK_MINUTES * 60_000), used_at: null } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'auth.password_reset_requested', resourceType: 'staff_user', resourceId: user.id });
      return { tokenId: row.id, token: t.token, to: user.email, name: user.full_name, propertyId: p.rows[0].id, business: p.rows[0].name };
    }));
    if (!made) return;
    const link = `${base}/?invite=${encodeURIComponent(made.token)}&tenant=${encodeURIComponent(slug)}`;
    const text = (l: string) => `Hello ${made.name},\n\nSomeone asked for a new password for your ${made.business} staff account. To choose one, open this link:\n\n${l}\n\nIt works once, for ${RESET_LINK_MINUTES} minutes. If you did not ask for it, ignore this email: your password stays as it is.`;
    await runWithTenant(ctx, () => this.mail.send(made.propertyId, null, {
      purpose: 'PASSWORD_RESET', refId: made.tokenId, to: made.to.toLowerCase(), subject: `Choose a new password for ${made.business}`.slice(0, 200), text: text(link),
      recordText: text('(the link is not kept)'),          // only the link's hash is ever stored
    }));
  }

  /** Runs after the answer has gone out; a failure is logged, never shown. */
  start(input: { tenant: string; email: string }, meta: { ip?: string; userAgent?: string; requestId?: string }): void {
    void this.request(input, meta).catch((e) => this.log.warn(`reset email not sent: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
  }
}

@Controller('v1/auth')
export class ForgotPasswordController {
  constructor(@Inject(ForgotPasswordService) private readonly svc: ForgotPasswordService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}

  @Public() @Post('forgot-password') @HttpCode(204)
  forgot(@Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply): void {
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') throw new HttpException({ code: 'JSON_REQUIRED', message: 'Send this as application/json' }, 415);
    const b = parse(Forgot, body);
    if (!this.limiter.allow(`forgot:ip:${req.ip}`, 10, 600_000) || !this.limiter.allow(`forgot:acct:${b.tenant.toLowerCase()}:${b.email.toLowerCase()}`, 3, 3_600_000)) {
      throw new HttpException({ code: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' }, 429);
    }
    // the same for every business and address, so it says nothing about who has an account
    if (!this.svc.available()) throw new HttpException({ code: 'RESET_EMAIL_OFF', message: 'Password emails are not switched on. Ask a manager for a new sign-in link.' }, 503);
    this.svc.start(b, { ip: req.ip, userAgent: req.headers['user-agent'], requestId: reply.getHeader('x-correlation-id') as string | undefined });
  }
}
