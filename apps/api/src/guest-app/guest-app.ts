import { createHmac, hkdfSync, randomInt } from 'node:crypto';
import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Logger, Param, ParseUUIDPipe, Post, Req, Res, UnauthorizedException } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { resolveTenantBySlug, type DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { Public } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { DB_APP } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { GuestPortalService } from '../guest-portal/guest-portal.service.js';
import { sendManifest, type GuestInstall } from '../guest-portal/install.js';
import { loadIdentityConfig } from '../identity/identity.config.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { readCookie } from '../identity/session.principal-resolver.js';
import { newToken, parseToken, safeEqual } from '../identity/tokens.js';
import { MailService } from '../mail/mail.service.js';
import { runWithTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
type Channel = 'EMAIL' | 'PHONE';
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const CODE_MINUTES = 10, MAX_ATTEMPTS = 5, SESSION_DAYS = 30;
const PER_ADDRESS_15MIN = 3, PER_ADDRESS_DAY = 10;
const NOT_FOUND = () => fail(404, 'NOT_FOUND', 'This address is not a guest app.');

const Email = z.string().trim().toLowerCase().email('Enter your email address').max(254);
const RequestCode = z.object({ email: Email }).strict();
const VerifyCode = z.object({ email: Email, code: z.string().trim().regex(/^\d{6}$/, 'The code has 6 digits') }).strict();

/** Codes are kept as keyed hashes: a copy of the database alone does not give them away. */
const codeKey = () => Buffer.from(hkdfSync('sha256', Buffer.from(process.env.APP_ENCRYPTION_KEY ?? '', 'base64'), Buffer.alloc(0), 'hos-guest-code-v1', 32));
const hashCode = (id: string, code: string) => createHmac('sha256', codeKey()).update(`${id}:${code}`).digest('hex');
const mask = (email: string) => { const [u, d] = email.split('@'); return `${u!.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(6, u!.length - 1)))}@${d}`; };

/** How a code reaches the guest. Email works today; a phone channel (SMS or WhatsApp) plugs in here once the hotel has an account with a provider. */
interface CodeSender { channel: Channel; available(): boolean; send(trx: Trx, propertyId: string, loginId: string, to: string, code: string, business: string): Promise<void> }

@Injectable()
export class GuestAppService {
  private readonly log = new Logger('GuestApp');
  private readonly cfg = loadIdentityConfig();
  private readonly senders: CodeSender[];
  constructor(@Inject(DB_APP) private readonly db: Kysely<DB>, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MailService) private readonly mail: MailService, @Inject(GuestPortalService) private readonly portal: GuestPortalService, @Inject(CLOCK) private readonly clock: ClockLike) {
    const m = this.mail;
    this.senders = [{
      channel: 'EMAIL', available: () => m.status().configured,
      send: async (_trx, propertyId, loginId, to, code, business) => {
        await m.send(propertyId, null, { purpose: 'SIGN_IN', refId: loginId, to, subject: `${code} is your ${business} sign-in code`,
          text: `Your sign-in code for ${business} is:\n\n${code}\n\nIt works for ${CODE_MINUTES} minutes. If you did not ask for it, you can ignore this email: nobody can sign in without the code.` });
      },
    }];
  }
  cookieName() { return this.cfg.cookieSecure ? '__Host-hos_guest' : 'hos_guest'; }
  setCookie(reply: FastifyReply, value: string, maxAgeSeconds: number) {
    reply.header('set-cookie', `${this.cookieName()}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict${this.cfg.cookieSecure ? '; Secure' : ''}; Max-Age=${maxAgeSeconds}`);
  }

  private async tenantOf(code: string) {
    const t = await resolveTenantBySlug(this.db, code);
    if (!t || ['CANCELLED', 'ARCHIVED', 'SUSPENDED'].includes(t.status)) throw NOT_FOUND();
    return t;
  }
  private within<T>(tenantId: string, ip: string | undefined, fn: (trx: Trx) => Promise<T>): Promise<T> {
    return runWithTenant({ tenantId, ip }, () => this.tdb.tx(fn));
  }
  private sender(channel: Channel) { return this.senders.find((s) => s.channel === channel && s.available()) ?? null; }

  /** The guest app's front door: the business's name and how a code can be sent. */
  async config(code: string) {
    const t = await this.tenantOf(code);
    return this.within(t.id, undefined, async (trx) => {
      const name = (await trx.selectFrom('tenant').select('name').where('id', '=', t.id).executeTakeFirstOrThrow()).name;
      // The page covers every branch, so it opens in the branches' own language only when they all have the same one (D7, 03.16).
      const langs = await trx.selectFrom('property').select('default_locale').distinct().where('status', '<>', 'ARCHIVED' as never).execute();
      return { business: name, locale: langs.length === 1 ? langs[0]!.default_locale : null, channels: this.senders.filter((s) => s.available()).map((s) => s.channel) };
    });
  }

  /** What the guest's phone installs from "all your stays": that page for this business (see guest-portal/install.ts). */
  async install(code: string): Promise<GuestInstall> {
    const t = await this.tenantOf(code);
    return this.within(t.id, undefined, async (trx) => {
      const { name, slug } = await trx.selectFrom('tenant').select(['name', 'slug']).where('id', '=', t.id).executeTakeFirstOrThrow();
      return { id: `/my/${slug}`, startUrl: `/#/my/${slug}`, name, shortName: name, description: `Your stays with ${name}` };
    });
  }

  /** The bookings this address may see: every booking whose guest has this email. */
  private guestsWith(trx: Trx, channel: Channel, address: string) {
    let q = trx.selectFrom('guest').select(['id', 'full_name']);
    q = channel === 'EMAIL' ? q.where(sql`lower(email)`, '=', address) : q.where('phone', '=', address);
    return q.execute();
  }

  /**
   * Sends a 6-digit code. The answer is the same whether or not a guest has this address, so the page cannot be used to find out who stays at the hotel;
   * a code is only sent when one does. Limited per address (in the database, so across servers) and per connection.
   */
  async requestCode(code: string, i: z.infer<typeof RequestCode>, ip: string | undefined) {
    const t = await this.tenantOf(code);
    const s = this.sender('EMAIL');
    if (!s) throw fail(503, 'SIGN_IN_UNAVAILABLE', 'Signing in by email is not switched on yet. Use the link in your booking message.');
    const now = this.clock.now();
    const out = await this.within(t.id, ip, async (trx) => {
      const recent = await trx.selectFrom('guest_login_code').select(['created_at']).where('channel', '=', 'EMAIL').where('address', '=', i.email).where('created_at', '>', new Date(now - 86_400_000)).execute();
      if (recent.length >= PER_ADDRESS_DAY || recent.filter((r) => now - new Date(r.created_at).getTime() < 15 * 60_000).length >= PER_ADDRESS_15MIN) throw fail(429, 'RATE_LIMITED', 'Several codes were sent to this address already. Wait a few minutes and use the latest one.');
      const guests = await this.guestsWith(trx, 'EMAIL', i.email);
      const stay = guests.length ? await trx.selectFrom('reservation').select(['property_id']).where('guest_id', 'in', guests.map((g) => g.id)).orderBy('created_at', 'desc').limit(1).executeTakeFirst() : undefined;
      const digits = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const row = await trx.insertInto('guest_login_code').values({ tenant_id: t.id, channel: 'EMAIL', address: i.email, code_hash: 'pending', sent: !!stay, ip: ip ?? null, expires_at: new Date(now + CODE_MINUTES * 60_000) } as never).returning('id').executeTakeFirstOrThrow();
      await trx.updateTable('guest_login_code').set({ code_hash: hashCode(row.id, digits) }).where('id', '=', row.id).execute();
      const business = (await trx.selectFrom('tenant').select('name').where('id', '=', t.id).executeTakeFirstOrThrow()).name;
      return { id: row.id, digits, propertyId: stay?.property_id ?? null, business };
    });
    if (out.propertyId) {
      try { await this.within(t.id, ip, (trx) => s.send(trx, out.propertyId!, out.id, i.email, out.digits, out.business)); }
      catch (e) { this.log.warn(`sign-in code not sent: ${(e as Error).message}`); throw fail(502, 'CODE_NOT_SENT', 'The code could not be sent just now. Try again in a minute.'); }
    }
    return { sentTo: mask(i.email), minutes: CODE_MINUTES };
  }

  /** Checks the code for the latest request to this address. Five wrong tries and the code stops working. A right one opens a 30-day session. */
  async verify(code: string, i: z.infer<typeof VerifyCode>, ip: string | undefined) {
    const t = await this.tenantOf(code);
    const now = this.clock.now();
    // the outcome is decided and saved first, and refused only after the transaction is over: a wrong try must stay counted
    const r = await this.within(t.id, ip, async (trx): Promise<{ error: 'CODE_INVALID' | 'CODE_EXPIRED' | 'CODE_LOCKED' } | { token: string; maxAge: number }> => {
      const row = await trx.selectFrom('guest_login_code').selectAll().where('channel', '=', 'EMAIL').where('address', '=', i.email).where('sent', '=', true).orderBy('created_at', 'desc').limit(1).forUpdate().executeTakeFirst();
      if (!row || row.used_at) return { error: 'CODE_INVALID' };
      if (new Date(row.expires_at).getTime() < now) return { error: 'CODE_EXPIRED' };
      if (row.attempts >= MAX_ATTEMPTS) return { error: 'CODE_LOCKED' };
      if (!safeEqual(row.code_hash, hashCode(row.id, i.code))) {
        await trx.updateTable('guest_login_code').set({ attempts: row.attempts + 1 }).where('id', '=', row.id).execute();
        return { error: 'CODE_INVALID' };
      }
      await trx.updateTable('guest_login_code').set({ used_at: new Date(now), attempts: row.attempts + 1 }).where('id', '=', row.id).execute();
      const tok = newToken(t.id);
      await trx.insertInto('guest_session').values({ tenant_id: t.id, channel: 'EMAIL', address: i.email, token_hash: tok.hash.toString('hex'), expires_at: new Date(now + SESSION_DAYS * 86_400_000) } as never).execute();
      await this.audit.record(trx, { action: 'guest_app.sign_in', resourceType: 'guest_session', resourceId: row.id, after: { channel: 'EMAIL', address: mask(i.email) } });
      return { token: tok.token, maxAge: SESSION_DAYS * 86_400 };
    });
    if ('error' in r) throw fail(422, r.error, r.error === 'CODE_EXPIRED' ? 'That code has run out. Ask for a new one.' : r.error === 'CODE_LOCKED' ? 'Too many wrong tries. Ask for a new code.' : 'That code is not right. Check the latest email and try again.');
    return r;
  }

  /** The signed-in guest, from the session cookie. Runs the rest of the request as that guest's business. */
  async withSession<T>(req: FastifyRequest, fn: (s: { id: string; tenantId: string; channel: Channel; address: string }, trx: Trx) => Promise<T>): Promise<T> {
    const raw = readCookie(req.headers.cookie, this.cookieName());
    const p = parseToken(raw);
    const none = () => new UnauthorizedException({ code: 'GUEST_SIGNED_OUT', message: 'Please sign in.' });
    if (!p) throw none();
    return this.within(p.tenantId, req.ip, async (trx) => {
      const s = await trx.selectFrom('guest_session').select(['id', 'channel', 'address', 'expires_at', 'revoked_at', 'last_seen_at']).where('token_hash', '=', p.hash.toString('hex')).executeTakeFirst();
      if (!s || s.revoked_at || new Date(s.expires_at).getTime() < this.clock.now()) throw none();
      if (this.clock.now() - new Date(s.last_seen_at).getTime() > 3_600_000) await trx.updateTable('guest_session').set({ last_seen_at: new Date(this.clock.now()) }).where('id', '=', s.id).execute();
      return fn({ id: s.id, tenantId: p.tenantId, channel: s.channel, address: s.address }, trx);
    });
  }

  /** The guest's stays at this business, at every branch: coming up, now, past and cancelled. */
  async me(req: FastifyRequest) {
    return this.withSession(req, async (s, trx) => {
      const guests = await this.guestsWith(trx, s.channel, s.address);
      const business = (await trx.selectFrom('tenant').select('name').where('id', '=', s.tenantId).executeTakeFirstOrThrow()).name;
      if (!guests.length) return { business, name: null, address: mask(s.address), stays: [] };
      const rows = await sql<{ id: string; confirmation_no: string; status: string; property: string; city: string | null; arrival: string; departure: string; rooms: number; guests: number; created_at: Date }>`
        SELECT r.id, r.confirmation_no, r.status, p.name AS property, p.city, min(l.arrival)::text AS arrival, max(l.departure)::text AS departure,
          count(l.id)::int AS rooms, sum(l.adults + l.children)::int AS guests, r.created_at
        FROM reservation r JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id
        WHERE r.tenant_id = ${s.tenantId} AND r.guest_id IN (${sql.join(guests.map((g) => sql`${g.id}::uuid`))})
        GROUP BY r.tenant_id, r.id, p.name, p.city ORDER BY min(l.arrival) DESC LIMIT 60`.execute(trx);
      return { business, name: guests[0]!.full_name, address: mask(s.address),
        stays: rows.rows.map((r) => ({ id: r.id, confirmationNo: r.confirmation_no, status: r.status, property: r.property, city: r.city, arrival: r.arrival, departure: r.departure, rooms: r.rooms, guests: r.guests })) };
    });
  }

  /** The private booking page for one of the guest's own stays. */
  async link(req: FastifyRequest, reservationId: string) {
    const target = await this.withSession(req, async (s, trx) => {
      const guests = await this.guestsWith(trx, s.channel, s.address);
      const r = guests.length ? await trx.selectFrom('reservation').select(['id', 'property_id']).where('id', '=', reservationId).where('guest_id', 'in', guests.map((g) => g.id)).executeTakeFirst() : undefined;
      if (!r) throw fail(404, 'NOT_FOUND', 'That booking is not one of yours.');
      return { tenantId: s.tenantId, propertyId: r.property_id };
    });
    return runWithTenant({ tenantId: target.tenantId }, () => this.portal.tokenFor(target.propertyId, reservationId));
  }

  async signOut(req: FastifyRequest) {
    try { await this.withSession(req, async (s, trx) => { await trx.updateTable('guest_session').set({ revoked_at: new Date(this.clock.now()) }).where('id', '=', s.id).execute(); }); }
    catch (e) { if (!(e instanceof UnauthorizedException)) throw e; }
  }
}

/** The guest app: sign in with a code, see your stays, open one. No staff permissions apply; every answer is limited to the signed-in guest. */
@Controller('v1/guest-app')
export class GuestAppController {
  constructor(@Inject(GuestAppService) private readonly svc: GuestAppService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}
  private limit(req: FastifyRequest, key: string, n: number) {
    if (!this.limiter.allow(`guestapp:${key}:${req.ip}`, n, 600_000)) throw fail(429, 'RATE_LIMITED', 'Too many tries. Wait a few minutes and try again.');
  }
  @Public() @Get('b/:code')
  config(@Param('code') code: string, @Res({ passthrough: true }) reply: FastifyReply) { reply.header('Cache-Control', 'no-store'); return this.svc.config(code); }
  @Public() @Get('b/:code/manifest.webmanifest')
  async install(@Param('code') code: string, @Res() reply: FastifyReply) { return sendManifest(reply, await this.svc.install(code)); }
  @Public() @Post('b/:code/code') @HttpCode(200)
  request(@Param('code') code: string, @Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store'); this.limit(req, 'code', 20);
    return this.svc.requestCode(code, parse(RequestCode, body), req.ip);
  }
  @Public() @Post('b/:code/verify') @HttpCode(200)
  async verify(@Param('code') code: string, @Body() body: unknown, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    reply.header('Cache-Control', 'no-store'); this.limit(req, 'verify', 30);
    const r = await this.svc.verify(code, parse(VerifyCode, body), req.ip);
    this.svc.setCookie(reply, r.token, r.maxAge);
    return { signedIn: true };
  }
  @Public() @Get('me')
  me(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) { reply.header('Cache-Control', 'no-store'); return this.svc.me(req); }
  @Public() @Post('stays/:reservationId/link') @HttpCode(200)
  link(@Param('reservationId', new ParseUUIDPipe()) id: string, @Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) { reply.header('Cache-Control', 'no-store'); return this.svc.link(req, id); }
  @Public() @Post('sign-out') @HttpCode(200)
  async signOut(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) { await this.svc.signOut(req); this.svc.setCookie(reply, '', 0); return { signedOut: true }; }
}
