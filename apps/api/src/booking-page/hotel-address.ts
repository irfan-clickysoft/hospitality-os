import { randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { ConflictException, HttpException, Inject, Injectable, NotFoundException, type OnModuleInit } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import { resolveTenantBySlug, type DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_APP } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CLOSED_BUSINESS, bookSite, pageSite } from './site.js';

/**
 * Each hotel's own address for its booking page (the owner's choice of 28 December 2026; docs/booking-page.md, "Each hotel's own address").
 * A business may give its page a name of its own, such as book.creekhotel.pk: the page of all its branches at https://book.creekhotel.pk/,
 * each branch at https://book.creekhotel.pk/<branch>. Only a sub-name: the hotel points it to the system's page address with a CNAME, so it
 * keeps working if the server's IP changes, and proves with a TXT record at _stay360.<name> that the name's owner meant this business.
 * The check finds both records and turns the address LIVE; only then does the web server get an HTTPS certificate for it (deploy/Caddyfile
 * asks /v1/public-domains/allowed first) and do the page's links lead there.
 *
 * HOTEL_ADDRESSES=on switches it on, for the API and the web server together (deploy/docker-compose*.yml): the web server must be the one
 * that holds the HTTPS certificates, facing the internet. Off, nothing here is offered, and no request is looked up.
 */

/** The TXT record's name, before the hotel's name. */
export const PROOF_LABEL = '_stay360';
const PROOF = (token: string) => `stay360-verify=${token}`;
/** A sub-name of at least three labels; the same rule as the database's (0148_booking_domain.sql). */
const HOST = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.){2,}([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export const hotelAddressesOn = () => process.env.HOTEL_ADDRESSES === 'on' && !!hotelTarget();

const hostnameOf = (url: string | null | undefined) => { try { return url ? new URL(url).hostname.toLowerCase() : null; } catch { return null; } };

/** The name a hotel's CNAME points to: the page's own address if it has one (site.ts), else the system's own address. */
export function hotelTarget(): string | null {
  return hostnameOf(bookSite()) ?? hostnameOf(process.env.PUBLIC_BASE_URL);
}

/**
 * A hotel's address in full. HOTEL_BASE_URL may set its form on a developer's machine, where there is no HTTPS (the browser test:
 * http://{host}:3001); otherwise https://<name>.
 */
export function hotelBase(host: string): string {
  return (process.env.HOTEL_BASE_URL || 'https://{host}').replace('{host}', host).replace(/\/+$/, '');
}

/** The system's own names: never a hotel's, and never looked up. */
function systemHosts(): Set<string> {
  const names = [hostnameOf(process.env.PUBLIC_BASE_URL), hostnameOf(bookSite()), ...(process.env.ALLOWED_ORIGINS ?? '').split(',').map((o) => hostnameOf(o.trim()))];
  return new Set(['localhost', '127.0.0.1', ...names.filter((x): x is string => !!x)]);
}

/** A name as the manager may type it (with https://, a path, a dot at the end, capitals), as the system keeps it; null: not a sub-name. */
export function hostFromInput(raw: string): string | null {
  let s = raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, '');
  s = s.split(/[/?#]/)[0]!.replace(/:\d+$/, '').replace(/\.$/, '');
  return s.length <= 253 && HOST.test(s) ? s : null;
}

/**
 * Where a business's page and its links lead: its own address once LIVE, else the system's page address under /book/<business>. `base`, the
 * system's address to use when it has none of its own (a developer's machine names the one it was asked on).
 */
export function pageLinks(live: string | null, slug: string, systemBase: string | null = pageSite()) {
  const base = live ? hotelBase(live) : systemBase;
  return {
    base,
    branch: (code: string) => (base ? (live ? `${base}/${code.toLowerCase()}` : `${base}/book/${slug}/${code.toLowerCase()}`) : null),
    all: () => (base ? (live ? `${base}/` : `${base}/book/${slug}`) : null),
    stopOffers: (token: string) => (base ? `${base}${live ? '' : '/book'}/stop-offers?t=${token}` : null),
  };
}

// ───────── which business a name belongs to (before any business is known) ─────────

export interface HotelHost { tenantId: string; slug: string; host: string; live: boolean }
const TTL_MS = 30_000, MAX = 2_000;
const byHost = new Map<string, { at: number; v: HotelHost | null }>();
const bySlug = new Map<string, { at: number; v: string | null }>();
let lookupDb: Kysely<DB> | null = null;

/**
 * The look-ups the guard and the page make on every request on a name that is not the system's own. Kept for 30 seconds in each server, and
 * forgotten at once in the server that changed one; another server sees a change within 30 seconds.
 */
export const hotelHosts = {
  attach(db: Kysely<DB>) { lookupDb = db; },
  forget() { byHost.clear(); bySlug.clear(); },
  /**
   * The business a request's name belongs to, if it is a hotel's address; null for the system's own names. Only a LIVE address names its
   * business: several businesses may wait on one name (0156), and none of them is the name's until its proof is found, so a name that is
   * only waiting answers as a hotel's address that is not open, belonging to nobody.
   */
  async of(hostHeader: string | undefined): Promise<HotelHost | null> {
    if (!hotelAddressesOn() || !lookupDb || !hostHeader) return null;
    const host = hostHeader.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
    if (!HOST.test(host) || systemHosts().has(host)) return null;
    const hit = byHost.get(host);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
    const v = await lookupDb.transaction().execute(async (trx) => {
      await sql`SELECT set_config('app.lookup_host', ${host}, true)`.execute(trx);
      const d = await trx.selectFrom('booking_domain').select(['tenant_id', 'status']).where('host', '=', host).orderBy(sql`status = 'LIVE'`, 'desc').limit(1).executeTakeFirst();
      if (!d) return null;
      if (d.status !== 'LIVE') return { tenantId: '', slug: '', host, live: false };
      await sql`SELECT set_config('app.tenant_id', ${d.tenant_id}, true)`.execute(trx);
      const t = await trx.selectFrom('tenant').select(['slug', 'status']).where('id', '=', d.tenant_id).executeTakeFirst();
      return t ? { tenantId: d.tenant_id, slug: String(t.slug).toLowerCase(), host, live: d.status === 'LIVE' && !CLOSED_BUSINESS.includes(t.status) } : null;
    });
    if (byHost.size >= MAX) byHost.clear();
    byHost.set(host, { at: Date.now(), v });
    return v;
  },
  /** A business's own address, if it is LIVE: where its /book/<business> links go on to. */
  async liveOfSlug(slug: string): Promise<string | null> {
    if (!hotelAddressesOn() || !lookupDb) return null;
    const key = slug.toLowerCase();
    const hit = bySlug.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
    const t = await resolveTenantBySlug(lookupDb, key);
    let v: string | null = null;
    if (t && !CLOSED_BUSINESS.includes(t.status)) {
      v = await lookupDb.transaction().execute(async (trx) => {
        await sql`SELECT set_config('app.tenant_id', ${t.id}, true)`.execute(trx);
        return (await trx.selectFrom('booking_domain').select('host').where('status', '=', 'LIVE').executeTakeFirst())?.host ?? null;
      });
    }
    if (bySlug.size >= MAX) bySlug.clear();
    bySlug.set(key, { at: Date.now(), v });
    return v;
  },
  /** True when a browser's Origin is a LIVE hotel's address, exactly as its page is served (the guard lets it book there). */
  async isOrigin(origin: string | undefined): Promise<boolean> {
    if (!origin || !hotelAddressesOn()) return false;
    const name = hostnameOf(origin);
    const h = name ? await this.of(name) : null;
    return !!h?.live && hostnameOf(hotelBase(h.host)) === name && new URL(hotelBase(h.host)).origin === origin;
  },
};

/** A business's own address, LIVE, inside one of its transactions; null if it has none or it is off. */
export async function liveHostIn(trx: Transaction<DB>): Promise<string | null> {
  if (!hotelAddressesOn()) return null;
  return (await trx.selectFrom('booking_domain').select('host').where('status', '=', 'LIVE').executeTakeFirst())?.host ?? null;
}

// ───────── the DNS check ─────────

/** The two questions the check asks. Tests put their own answers in BookingAddresses.dns. */
export interface Dns { cname(name: string): Promise<string[]>; txt(name: string): Promise<string[]> }
/** DNS could not be asked (not: the record is not there). */
export class DnsDown extends Error {}
export function systemDns(): Dns {
  const r = new Resolver({ timeout: 4000, tries: 2 });
  const none = (e: { code?: string }): never | string[] => { if (e.code === 'ENODATA' || e.code === 'ENOTFOUND') return []; throw new DnsDown(e.code ?? 'DNS'); };
  return {
    cname: (n) => r.resolveCname(n).catch(none),
    txt: (n) => r.resolveTxt(n).then((rs) => rs.map((parts) => parts.join(''))).catch(none),
  };
}

const TOKEN_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
/** 32 characters, 160 random bits. */
function newToken(): string {
  const b = randomBytes(20); let out = ''; let acc = 0; let bits = 0;
  for (const x of b) { acc = (acc << 8) | x; bits += 8; while (bits >= 5) { out += TOKEN_ALPHABET[(acc >> (bits - 5)) & 31]; bits -= 5; } }
  return out;
}

const NOT_ON = () => new ConflictException({ code: 'ADDRESSES_OFF', message: 'Own addresses are not switched on for this system yet.' });
/** A LIVE address whose name has not pointed to the system for this long, on two checks, waits for its records again (D-106). */
export const LAPSE_MS = 60 * 60_000;
/**
 * Different names one business may give its page in a week. Each LIVE name gets its own HTTPS certificate, from the one certificate account
 * every hotel on the system shares: a business trying name after name would use up what that account may ask for, for all of them (D-108).
 */
export const NAMES_PER_WEEK = 5;

const TAKEN = () => new ConflictException({ code: 'ADDRESS_TAKEN', message: 'Another business on this system already uses that address.' });

/** Whether another business has this name LIVE. Reads across businesses by the name alone, as the look-up does, and then reads as before. */
async function liveElsewhere(trx: Transaction<DB>, host: string, tenantId: string): Promise<boolean> {
  await sql`SELECT set_config('app.lookup_host', ${host}, true)`.execute(trx);
  try {
    return !!(await trx.selectFrom('booking_domain').select('tenant_id').where('host', '=', host).where('status', '=', 'LIVE').where('tenant_id', '<>', tenantId).executeTakeFirst());
  } finally { await sql`SELECT set_config('app.lookup_host', '', true)`.execute(trx); }
}

@Injectable()
export class BookingAddresses implements OnModuleInit {
  /** Where the check asks; tests replace it. */
  dns: Dns = systemDns();
  constructor(
    @Inject(DB_APP) private readonly db: Kysely<DB>,
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}
  onModuleInit() { hotelHosts.attach(this.db); }

  /** What the booking page screen shows: whether own addresses are offered, the name to point to, and the business's address with its records. */
  async read(canChange: boolean) {
    const target = hotelTarget();
    const d = await this.tdb.tx((trx) => trx.selectFrom('booking_domain').selectAll().executeTakeFirst());
    return {
      available: hotelAddressesOn(), target, canChange,
      address: d ? {
        host: d.host, status: d.status, url: `${hotelBase(d.host)}/`, version: d.version,
        records: [
          { type: 'CNAME' as const, name: d.host, value: target },
          { type: 'TXT' as const, name: `${PROOF_LABEL}.${d.host}`, value: PROOF(d.token) },
        ],
        checkedAt: d.checked_at?.toISOString() ?? null, problems: d.problems, liveSince: d.live_since?.toISOString() ?? null,
        // a LIVE name that no longer points here: since when, and when it stops being used if it still does not (D-106)
        missingSince: d.missing_since?.toISOString() ?? null, lapsesAt: d.missing_since ? new Date(d.missing_since.getTime() + LAPSE_MS).toISOString() : null,
      } : null,
    };
  }

  /** The owner names the address (or a new one): it waits for its records, with a new proof, until the check finds them. */
  async set(raw: string) {
    if (!hotelAddressesOn()) throw NOT_ON();
    const host = hostFromInput(raw);
    if (!host) throw new HttpException({ code: 'NOT_A_SUB_NAME', message: 'Type a name such as book.yourhotel.pk: a name under your own domain, not the domain itself.' }, 422);
    if (systemHosts().has(host) || host === hotelTarget()) throw new HttpException({ code: 'NOT_A_SUB_NAME', message: 'That is this system\'s own address. Type a name under your own domain, such as book.yourhotel.pk.' }, 422);
    const { tenantId, actorId } = currentTenant();
    await this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('booking_domain').select(['host', 'status']).forUpdate().executeTakeFirst();
      if (before?.host === host) return;
      const recent = (await sql<{ n: number; had: boolean }>`SELECT count(DISTINCT after->>'host')::int AS n, coalesce(bool_or(after->>'host' = ${host}), false) AS had FROM audit_log
        WHERE tenant_id = ${tenantId} AND action = 'booking_page.address' AND after->>'host' IS NOT NULL AND occurred_at > now() - interval '7 days'`.execute(trx)).rows[0]!;
      if (!recent.had && recent.n >= NAMES_PER_WEEK)
        throw new HttpException({ code: 'TOO_MANY_ADDRESSES', message: `This business has named ${NAMES_PER_WEEK} different addresses this week. Each needs a certificate from an account every hotel here shares: keep one of them, or try again in a few days.` }, 429);
      // taken: only when another business has it LIVE, which anyone can see on the internet. Another business that typed it and has not
      // proved it takes nothing from this one, and is not told of (D-101).
      if (await liveElsewhere(trx, host, tenantId)) throw TAKEN();
      const row = { host, token: newToken(), status: 'PENDING' as const, checked_at: null, problems: [] as Array<'CNAME' | 'TXT'>, live_since: null, updated_by: actorId ?? null, updated_at: new Date(this.clock.now()) };
      try {
        await trx.insertInto('booking_domain').values({ tenant_id: tenantId, ...row })
          .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ ...row, version: sql`booking_domain.version + 1` })).execute();
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw TAKEN();
        throw e;
      }
      await this.audit.record(trx, { action: 'booking_page.address', resourceType: 'booking_domain', resourceId: tenantId, before: before ?? null, after: { host, status: 'PENDING' } });
    });
    hotelHosts.forget();
    return this.read(true);
  }

  /**
   * Look for the two records. Both found: the address is LIVE. A LIVE address whose TXT record went missing stays LIVE, and says so; one whose
   * name no longer points to the system goes back to waiting once two checks an hour apart find it so (D-106).
   */
  async check(canChange: boolean) {
    if (!hotelAddressesOn()) throw NOT_ON();
    const { tenantId } = currentTenant();
    if (!this.limiter.allow(`bookpage:address-check:${tenantId}`, 20, 600_000))
      throw new HttpException({ code: 'TOO_MANY_CHECKS', message: 'Checked many times in a short while. DNS changes can take up to an hour to be seen: try again in a few minutes.' }, 429);
    const d = await this.tdb.tx((trx) => trx.selectFrom('booking_domain').select(['host', 'token']).executeTakeFirst());
    if (!d) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Type your address first.' });
    let problems: Array<'CNAME' | 'TXT'>;
    try { problems = await this.ask(d); } catch (e) {
      if (e instanceof DnsDown) throw new HttpException({ code: 'DNS_DOWN', message: 'DNS could not be asked just now. Try again in a few minutes.' }, 503);
      throw e;
    }
    if ((await this.verify(d.host, problems)) === 'TAKEN') throw TAKEN();
    return this.read(canChange);
  }

  /** The background job (jobs/platform-jobs.ts), every hour: this business's LIVE address, checked again. DNS that cannot be asked changes nothing. */
  async recheck(): Promise<'NONE' | 'LIVE' | 'MISSING' | 'LAPSED' | 'DNS_DOWN'> {
    if (!hotelAddressesOn()) return 'NONE';
    const d = await this.tdb.tx((trx) => trx.selectFrom('booking_domain').select(['host', 'token']).where('status', '=', 'LIVE').executeTakeFirst());
    if (!d) return 'NONE';
    let problems: Array<'CNAME' | 'TXT'>;
    try { problems = await this.ask(d); } catch (e) { if (e instanceof DnsDown) return 'DNS_DOWN'; throw e; }
    const r = await this.verify(d.host, problems);
    return r === 'LAPSED' ? 'LAPSED' : problems.includes('CNAME') ? 'MISSING' : 'LIVE';
  }

  /** Which of the two records DNS does not show. */
  private async ask(d: { host: string; token: string }): Promise<Array<'CNAME' | 'TXT'>> {
    const target = hotelTarget()!;
    const [cname, txt] = await Promise.all([this.dns.cname(d.host), this.dns.txt(`${PROOF_LABEL}.${d.host}`)]);
    return [
      ...(cname.some((c) => c.toLowerCase().replace(/\.$/, '') === target) ? [] : ['CNAME' as const]),
      ...(txt.some((t) => t.trim() === PROOF(d.token)) ? [] : ['TXT' as const]),
    ];
  }

  /** Writes down what a check found, and what follows from it for the business's address. */
  private async verify(host: string, problems: Array<'CNAME' | 'TXT'>): Promise<'GONE' | 'TAKEN' | 'LAPSED' | 'DONE'> {
    const { tenantId } = currentTenant();
    const r = await this.tdb.tx(async (trx): Promise<'GONE' | 'TAKEN' | 'LAPSED' | 'DONE'> => {
      const now = new Date(this.clock.now());
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`booking_domain:${host}`}))`.execute(trx);   // two businesses proving one name take turns
      const row = await trx.selectFrom('booking_domain').select(['host', 'status', 'missing_since']).where('host', '=', host).where('tenant_id', '=', tenantId).forUpdate().executeTakeFirst();
      if (!row) return 'GONE';                                              // changed meanwhile: the check was of the old name
      const write = (v: { problems: Array<'CNAME' | 'TXT'>; missing_since: Date | null; status?: 'PENDING' | 'LIVE'; live_since?: Date | null }) =>
        trx.updateTable('booking_domain').set({ checked_at: now, ...v }).where('host', '=', host).where('tenant_id', '=', tenantId).execute();
      if (row.status === 'LIVE') {
        // the name no longer leads here (the domain lapsed, or was pointed elsewhere): the system's links must stop sending guests there. One
        // check is not enough, as DNS answers can differ for a while after a change: since when is written down, and a check an hour later decides
        if (!problems.includes('CNAME')) { await write({ problems, missing_since: null }); return 'DONE'; }
        const since = row.missing_since ?? now;
        if (now.getTime() - since.getTime() < LAPSE_MS) { await write({ problems, missing_since: since }); return 'DONE'; }
        await write({ problems, status: 'PENDING', live_since: null, missing_since: null });
        await this.audit.record(trx, { action: 'booking_page.address_lapsed', resourceType: 'booking_domain', resourceId: tenantId, before: { host, status: 'LIVE', missingSince: since.toISOString() }, after: { host, status: 'PENDING', problems } });
        return 'LAPSED';
      }
      // both records found, but the name is already LIVE for another business (its owner proved it to both): this one stays waiting
      const taken = problems.length === 0 && await liveElsewhere(trx, host, tenantId);
      const live = problems.length === 0 && !taken;
      await write({ problems, missing_since: null, ...(live ? { status: 'LIVE' as const, live_since: now } : {}) });
      if (live) await this.audit.record(trx, { action: 'booking_page.address_live', resourceType: 'booking_domain', resourceId: tenantId, before: { host, status: 'PENDING' }, after: { host, status: 'LIVE' } });
      return taken ? 'TAKEN' : 'DONE';
    });
    hotelHosts.forget();
    return r;
  }

  /** Back to the system's page address: links lead there again, and the hotel's name stops showing the page. */
  async remove() {
    const { tenantId } = currentTenant();
    await this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('booking_domain').select(['host', 'status']).forUpdate().executeTakeFirst();
      if (!before) return;
      await trx.deleteFrom('booking_domain').execute();
      await this.audit.record(trx, { action: 'booking_page.address', resourceType: 'booking_domain', resourceId: tenantId, before, after: null });
    });
    hotelHosts.forget();
  }

  /** For the web server, before it gets a certificate for a name a visitor asked for: only a LIVE hotel address. */
  async allowed(name: string): Promise<boolean> {
    const h = await hotelHosts.of(name);
    return !!h?.live;
  }
}
