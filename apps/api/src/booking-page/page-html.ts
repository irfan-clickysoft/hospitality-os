import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Controller, Get, HttpException, Inject, Injectable, Logger, Query, Req, Res } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { Public } from '../authz/decorators.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { mediaUrl } from '../media/media.service.js';
import { BookingPageService, type Place, type Trx } from './booking-page.service.js';
import { bookHost, bookSite } from './site.js';
import { visitorAddress } from './visitor.js';

/**
 * The booking page's own HTML, written by the server (docs/booking-page.md, step 7). WhatsApp, Facebook and the like do not run the page's code,
 * so the server writes into the page what a shared link shows: the branch's (or the business's) name, a picture and a few words. Search engines
 * may list the branch's page and the page of all branches; any other address under /book/ (one with no page, the link that stops offers) says
 * "noindex". The page itself is the built book.html, read as it is on disk, so it always names the scripts of the build beside it.
 */

/** Pictures above this are often left out of a WhatsApp preview, so a smaller one is chosen when there is one. */
export const PREVIEW_PICTURE_BYTES = 600 * 1024;

/** What a shared link shows, and what search engines read. */
export interface Share {
  title: string; description: string; url: string; siteName: string; lang: 'en' | 'ur';
  picture: { url: string; alt: string; bytes: number } | null;
  /** schema.org facts (a Hotel), for a branch's page. */
  facts: Record<string, unknown> | null;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/** JSON inside a script tag: nothing in it can close the tag or start a comment. */
const json = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
/** One line of at most `n` characters, cut at a word. */
export function oneLine(s: string, n = 200): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1); const sp = cut.lastIndexOf(' ');
  return `${(sp > n * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

/** The tags for the page's head. `null`: an address with no page, which search engines leave out. */
export function headFor(share: Share | null, robots: 'index' | 'noindex'): string {
  if (!share) return robots === 'noindex' ? '<meta name="robots" content="noindex" />' : '';
  const ur = share.lang === 'ur'; const plain = share.url; const urdu = `${share.url}?lang=ur`;
  const tags = [
    `<meta name="description" content="${esc(share.description)}" />`,
    `<link rel="canonical" href="${esc(ur ? urdu : plain)}" />`,
    `<link rel="alternate" hreflang="en" href="${esc(plain)}" />`, `<link rel="alternate" hreflang="ur" href="${esc(urdu)}" />`, `<link rel="alternate" hreflang="x-default" href="${esc(plain)}" />`,
    '<meta property="og:type" content="website" />',
    `<meta property="og:site_name" content="${esc(share.siteName)}" />`,
    `<meta property="og:title" content="${esc(share.title)}" />`,
    `<meta property="og:description" content="${esc(share.description)}" />`,
    `<meta property="og:url" content="${esc(ur ? urdu : plain)}" />`,
    `<meta property="og:locale" content="${ur ? 'ur_PK' : 'en_PK'}" />`, `<meta property="og:locale:alternate" content="${ur ? 'en_PK' : 'ur_PK'}" />`,
    ...(share.picture ? [`<meta property="og:image" content="${esc(share.picture.url)}" />`, `<meta property="og:image:alt" content="${esc(share.picture.alt)}" />`] : []),
    `<meta name="twitter:card" content="${share.picture ? 'summary_large_image' : 'summary'}" />`,
    ...(robots === 'noindex' ? ['<meta name="robots" content="noindex" />'] : []),
    ...(share.facts ? [`<script type="application/ld+json">${json(share.facts)}</script>`] : []),
  ];
  return tags.join('\n    ');
}

/** The built page with its title, language and head tags written in. */
export function writeInto(shell: string, title: string | null, lang: 'en' | 'ur', head: string): string {
  let out = shell;
  // each written in by a function: a string would have its $&, $' and $` patterns read, and a hotel's name may hold them
  if (title) out = out.replace(/<title>[^<]*<\/title>/, () => `<title>${esc(title)}</title>`);
  if (lang === 'ur') out = out.replace(/<html lang="en" dir="ltr">/, () => '<html lang="ur" dir="rtl">');
  return head ? out.replace('</head>', () => `  ${head}\n  </head>`) : out;
}

/** Where the built page is: BOOK_PAGE_HTML, or the staff app's build beside this server (apps/staff-web/dist; the API image copies it there). */
export const shellPath = () => process.env.BOOK_PAGE_HTML || fileURLToPath(new URL('../../../staff-web/dist/book.html', import.meta.url));

const WORDS = {
  en: { book: 'Book direct', branch: (name: string, city: string | null) => `${name}${city && !name.includes(city) ? `, ${city}` : ''}: see the rooms and their prices with tax, and book direct.`,
    benefit: (b: string) => `Booking here: ${b}.`, business: (name: string, list: string) => `Book direct with ${name}: ${list}.` },
  ur: { book: 'براہِ راست بُک کریں', branch: (name: string, city: string | null) => `${name}${city && !name.includes(city) ? `، ${city}` : ''}: کمرے اور ٹیکس سمیت ان کی قیمتیں دیکھیں، اور براہِ راست بُک کریں۔`,
    benefit: (b: string) => `یہاں بُکنگ پر: ${b}۔`, business: (name: string, list: string) => `${name} کے ساتھ براہِ راست بُک کریں: ${list}۔` },
} as const;

@Injectable()
export class BookPages {
  /** A branch's page: its name, its welcome (or a plain line) with what booking here adds, its best picture, and its facts as a Hotel. */
  async branch(trx: Trx, at: Place, base: string, lang: 'en' | 'ur'): Promise<Share> {
    const p = await trx.selectFrom('property').select(['code', 'name', 'city', 'address', 'phone', 'landline', 'maps_url', 'check_in_time', 'check_out_time']).where('id', '=', at.propertyId).executeTakeFirstOrThrow();
    const business = (await trx.selectFrom('tenant').select('name').where('id', '=', at.tenantId).executeTakeFirstOrThrow()).name;
    const s = at.settings; const w = WORDS[lang];
    const welcome = (lang === 'ur' ? s.welcome_ur || s.welcome : s.welcome || s.welcome_ur) || w.branch(p.name, p.city);
    const benefit = lang === 'ur' ? s.direct_benefit_ur || s.direct_benefit : s.direct_benefit || s.direct_benefit_ur;
    const url = `${base}/book/${at.slug}/${p.code.toLowerCase()}`;
    const picture = await this.picture(trx, at, p.name, base);
    const facts = drop({
      '@context': 'https://schema.org', '@type': 'Hotel', name: p.name, url, description: oneLine(welcome, 300), image: picture ? [picture.url] : undefined,
      telephone: p.phone ?? p.landline ?? undefined,
      address: p.address || p.city ? drop({ '@type': 'PostalAddress', streetAddress: p.address ?? undefined, addressLocality: p.city ?? undefined }) : undefined,
      checkinTime: hhmm(p.check_in_time), checkoutTime: hhmm(p.check_out_time), hasMap: p.maps_url ?? undefined, brand: { '@type': 'Brand', name: business },
    });
    return { title: p.name, description: oneLine(benefit ? `${welcome} ${w.benefit(benefit.replace(/[.۔]\s*$/, ''))}` : welcome), url, siteName: business, lang, picture, facts };
  }

  /** The page of all branches: the business's name, the branches by name and city, and the best picture of the first that has one. */
  async business(trx: Trx, at: Place[], base: string, lang: 'en' | 'ur'): Promise<Share> {
    const name = (await trx.selectFrom('tenant').select('name').where('id', '=', at[0]!.tenantId).executeTakeFirstOrThrow()).name;
    const ps = await trx.selectFrom('property').select(['id', 'name', 'city']).where('id', 'in', at.map((x) => x.propertyId)).execute();
    const list = at.map((x) => ps.find((p) => p.id === x.propertyId)!).map((p) => (p.city && !p.name.includes(p.city) ? `${p.name} (${p.city})` : p.name)).join(lang === 'ur' ? '، ' : ', ');
    let picture: Share['picture'] = null;
    for (const x of at) { picture = await this.picture(trx, x, name, base); if (picture) break; }
    return { title: name, description: oneLine(WORDS[lang].business(name, list)), url: `${base}/book/${at[0]!.slug}`, siteName: name, lang, picture, facts: null };
  }

  /** The words for the page's title. */
  title(share: Share): string { return `${share.title} · ${WORDS[share.lang].book}`; }

  /**
   * The branch's best picture for a preview: its own pictures first (not those of a common area or a room), then its room types' in their order.
   * The first picture small enough for WhatsApp in JPEG or PNG, else the first small enough, else the first. A full address: a preview needs one.
   */
  private async picture(trx: Trx, at: Place, name: string, base: string): Promise<Share['picture']> {
    const own = await trx.selectFrom('property_media').select(['file_name', 'content_type', 'size_bytes', 'caption']).where('property_id', '=', at.propertyId).where('kind', '=', 'IMAGE')
      .where('feature_id', 'is', null).where('room_id', 'is', null).orderBy('sort_order').orderBy('created_at').execute();
    const rooms = await trx.selectFrom('room_type_media as m').innerJoin('room_type as t', 't.id', 'm.room_type_id').select(['m.file_name', 'm.content_type', 'm.size_bytes', 'm.caption'])
      .where('t.property_id', '=', at.propertyId).where('t.status', '=', 'ACTIVE').where('m.kind', '=', 'IMAGE').orderBy('t.sort_order').orderBy('t.code').orderBy('m.sort_order').orderBy('m.created_at').execute();
    const all = [...own, ...rooms].map((m) => ({ ...m, bytes: Number(m.size_bytes) }));
    const small = all.filter((m) => m.bytes <= PREVIEW_PICTURE_BYTES);
    const best = small.find((m) => /^image\/(jpeg|png)$/.test(m.content_type)) ?? small[0] ?? all[0];
    return best ? { url: mediaUrl(at.tenantId, best.file_name, base), alt: best.caption || name, bytes: best.bytes } : null;
  }
}
const hhmm = (t: string | null) => (t ? t.slice(0, 5) : undefined);
const drop = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));

const Address = z.object({ business: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{1,62}$/), branch: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/).optional() });

/** The business and branch an address under /book/ names; a slash at the end is the same address. null: no page can be there. */
export function bookAddress(url: string): { business: string; branch?: string } | null {
  const parts = url.split(/[?#]/)[0]!.split('/').filter(Boolean);
  if (parts[0] !== 'book' || parts.length < 2 || parts.length > 3) return null;
  try { return { business: decodeURIComponent(parts[1]!), ...(parts[2] ? { branch: decodeURIComponent(parts[2]) } : {}) }; } catch { return null; }
}

/**
 * Every address under /book/, which the web server sends here (deploy/Caddyfile): a branch's page /book/<business>/<branch>, the page of all
 * branches /book/<business>, and /book/stop-offers. The page is the same for everyone at an address: the visitor's searches and bookings go to
 * /v1/public/… from the page's code, as before. An address with no page still gets the page, which says so, with a 404 and "noindex".
 */
/** A manager's preview, `?preview=<branch id>` (apps/staff-web/src/book/api.ts, previewOf): the page asks the staff's own routes for it. */
const isPreview = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

@Controller('book')
export class BookPagesController {
  private readonly log = new Logger('BookPages');
  constructor(@Inject(BookPages) private readonly pages: BookPages, @Inject(BookingPageService) private readonly svc: BookingPageService, @Inject(RateLimiter) private readonly limiter: RateLimiter) {}

  @Public() @Get('*')
  page(@Query() q: Record<string, unknown>, @Req() req: FastifyRequest, @Res() reply: FastifyReply) { return this.serve(bookAddress(req.url), q, req, reply); }

  private async serve(params: { business: string; branch?: string } | null, q: Record<string, unknown>, req: FastifyRequest, reply: FastifyReply) {
    // The page's own address (the owner's decision of 28 December 2026): a link to it at this system's address, in an email or on a poster from
    // before, goes there with what it carried. A manager's preview stays here: the staff app shows it, with the staff's own sign-in.
    const own = bookSite(), host = bookHost();
    if (own && host && host !== String(req.headers.host ?? '').toLowerCase() && !isPreview(q.preview)) {
      return reply.header('Cache-Control', 'no-cache').header('Referrer-Policy', 'no-referrer').redirect(`${own}${req.url}`, 308);
    }
    let shell: string;
    try { shell = await readFile(shellPath(), 'utf8'); }
    catch (e) {
      this.log.error(`The booking page is not built here (${shellPath()}): ${(e as Error).message}`);
      return reply.status(503).type('text/plain; charset=utf-8').header('Cache-Control', 'no-store').send('The booking page is not available right now. Please call the hotel to book.');
    }
    const lang = q.lang === 'ur' ? 'ur' : 'en';
    const send = (status: number, title: string | null, head: string, robots: 'index' | 'noindex') => {
      reply.status(status).type('text/html; charset=utf-8').header('Cache-Control', 'no-cache');
      if (robots === 'noindex') reply.header('X-Robots-Tag', 'noindex');
      return reply.send(writeInto(shell, title, lang, head));
    };
    // the link in a booking email that stops offers: a page for one guest, never listed
    if (params?.business === 'stop-offers' && !params.branch) return send(200, null, headFor(null, 'noindex'), 'noindex');
    const a = Address.safeParse(params ?? {});
    if (!a.success) return send(404, null, headFor(null, 'noindex'), 'noindex');
    // so many views from one address: the page still opens, without what a shared link shows (many phones share one address on a mobile network)
    if (!this.limiter.allow(`bookpage:html:${visitorAddress(req.ip)}`, 300, 600_000)) return send(200, null, '', 'index');
    // the live system's own address; the address a request names is used only on a developer's machine, where it cannot be set wrong by a visitor
    const base = (bookSite() || process.env.PUBLIC_BASE_URL || (process.env.NODE_ENV === 'production' ? '' : `${req.protocol}://${req.host}`)).replace(/\/$/, '');
    try {
      const share = a.data.branch
        ? await this.svc.open(a.data.business, a.data.branch, req.ip, (trx, at) => this.pages.branch(trx, at, base, lang))
        : await this.svc.openBusiness(a.data.business, req.ip, (trx, at) => this.pages.business(trx, at, base, lang));
      return send(200, this.pages.title(share), headFor(share, 'index'), 'index');
    } catch (e) {
      if (e instanceof HttpException && e.getStatus() === 404) return send(404, null, headFor(null, 'noindex'), 'noindex');
      throw e;
    }
  }
}
