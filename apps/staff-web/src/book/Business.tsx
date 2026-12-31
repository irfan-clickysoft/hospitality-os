import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { businessApi, pageApi, type BranchPage, type BusinessOffers, type BusinessPage, type NotOnline, type Offer, type Search } from './api.js';
import { Away } from './Away.js';
import { ALL, askedSearch, branchHref as hrefOf, byRoom, firstSearch, fits, holdTokens, hotelOf, keep, kept, withinRooms, withoutSearch } from './flow.js';
import { useWords } from './locale.js';
import { CallButtons, ResultsHead, RoomCard, SearchForm } from './Search.js';
import { Empty, Note, Top, brandStyle, smallSrcSet, troubleOf, useTrouble } from './ui.js';

/** A branch by its name, with its city when the name does not say it. */
const whereOf = (b: BranchPage['branch']) => (b.city && !b.name.toLowerCase().includes(b.city.toLowerCase()) ? `${b.name}, ${b.city}` : b.name);
const branchHref = (business: string, code: string) => hrefOf(business, code, hotelOf());

/** The widest limits of the branches, for the one search form: a branch then says beside its name when the search is beyond its own. */
export function limitsOf(p: BusinessPage): Pick<BranchPage, 'booking' | 'rooms'> {
  const bs = p.branches.map((b) => b.booking);
  return {
    rooms: p.branches.flatMap((b) => b.rooms),
    booking: { ...bs[0]!, firstDate: bs.map((b) => b.firstDate).sort()[0]!, lastDate: bs.map((b) => b.lastDate).sort().at(-1)!, maxNights: Math.max(...bs.map((b) => b.maxNights)), sameDayUntil: null },
  };
}

/**
 * The page of all a business's branches whose page is on: /book/<business> (CHM-BE-007; docs/booking-page.md, step 7). One search finds
 * rooms at each. Choosing one holds it at its branch, and the guest goes on at that branch's own page, which finds the hold kept in this tab.
 * A business with one branch open goes straight to that branch's page.
 */
export function AllBranches({ business }: { business: string }) {
  const { t, locale } = useWords(); const trouble = useTrouble();
  const a = useMemo(() => businessApi(business), [business]);
  const [asked] = useState(() => askedSearch(window.location.search));       // the dates and guests the link brings (the hotel's website button)
  const [page, setPage] = useState<BusinessPage | null>(null); const [failed, setFailed] = useState<string | null>(null); const [away, setAway] = useState<NotOnline | null>(null);
  const [search, setSearch] = useState<Search | null>(null); const [found, setFound] = useState<BusinessOffers | null>(null);
  const [busy, setBusy] = useState(false); const [notice, setNotice] = useState<string | null>(null);
  const searchRef = useRef<HTMLDivElement>(null); const id = useId();
  const limits = useMemo(() => (page ? limitsOf(page) : null), [page]);

  const find = useCallback(async (s: Search, why: string | null = null) => {
    setBusy(true); setNotice(why); setSearch(s); keep(business, ALL, { search: s });
    try { setFound(await a.offers(s)); } catch (e) { setNotice(trouble(troubleOf(e))); } finally { setBusy(false); }
  }, [a, business, trouble]);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const p = await a.page();
      if (p.branches.length === 1) { window.location.replace(`${branchHref(business, p.branches[0]!.branch.code)}${window.location.search}`); return; }
      // the link's dates, or the guest's last search here in this tab (back from a branch's page): searched at once
      const lim = limitsOf(p); const k = kept(business, ALL);
      const go = fits(asked, lim.booking) ? withinRooms(asked, lim.rooms) : fits(k.search, lim.booking) ? k.search : null;
      setSearch(go ?? firstSearch(lim.booking.firstDate));
      if (!k.search) keep(business, ALL, { seen: true });                   // a branch's page then offers the way back here
      if (asked) window.history.replaceState(null, '', `${window.location.pathname}${withoutSearch(window.location.search)}`);
      setPage(p);
      if (go) setOpening(go);
    } catch (e) { const x = troubleOf(e); setAway(x.code === 'NOT_ONLINE' ? (x.body.hotel as NotOnline) : null); setFailed(x.code); }
  }, [a, business, asked]);
  useEffect(() => { void load(); }, [load]);
  // the first search, once the page is there: apart from `load`, so a new render never loads the page again
  const [opening, setOpening] = useState<Search | null>(null);
  useEffect(() => { if (opening) { setOpening(null); void find(opening); } }, [opening, find]);

  const choose = async (code: string, o: Offer, rooms: number) => {
    if (!page || !search) return;
    setBusy(true); setNotice(null);
    try {
      // rooms this tab held earlier, at any of the branches, go back on sale at once: the guest has chosen these instead
      for (const b of page.branches) {
        const k = kept(business, b.branch.code);
        if (k.hold) { await pageApi(business, b.branch.code).release(k.hold).catch(() => undefined); keep(business, b.branch.code, { search: k.search, booked: k.booked }); }
      }
      const h = await pageApi(business, code).hold(holdTokens(o, rooms));
      keep(business, code, { hold: h.token, search });
      window.location.assign(`${branchHref(business, code)}?lang=${locale}`);   // busy until the branch's page opens, so the room is not chosen twice
    } catch (e) {
      const x = troubleOf(e); setBusy(false);
      if (['QUOTE_INVALID', 'NOT_AVAILABLE', 'ROOMS_BUSY', 'FULL_ONLINE'].includes(x.code)) void find(search, trouble(x)); else setNotice(trouble(x));
    }
  };

  if (away && !page) return <Away business={business} hotel={away} />;
  if (!page || !search || !limits) return <Empty kind={failed} onRetry={failed && failed !== 'NOT_FOUND' && failed !== 'NOT_ONLINE' ? () => void load() : undefined} />;
  const first = page.branches[0]!.branch;
  const logo = page.branches.every((b) => b.branch.logoUrl === first.logoUrl) ? first.logoUrl : null;
  // branches with rooms first, each in the business's own order
  const answers = found ? [...found.branches].sort((x, y) => Number(!x.found?.offers.length) - Number(!y.found?.offers.length)) : [];
  const withRooms = answers.filter((r) => r.found && r.found.offers.length > 0).length;
  return (
    <div className="bp" style={brandStyle(first.color)}>
      <Top name={page.business.name} logoUrl={logo} />
      <main className="bp-main bp-search">
        <div className="bp-hero plain"><div><h1>{page.business.name}</h1><p>{t('all.lead', { n: page.branches.length })}</p></div></div>
        <div ref={searchRef}><SearchForm home={page.branches[0]?.branch.country} key={`${search.arrival}|${search.departure}|${search.adults}|${search.children}|${search.abroad}`} page={limits} value={search} busy={busy} onSearch={(s) => void find(s)} /></div>
        {notice && <Note tone="warn" icon="info" live="alert">{notice}</Note>}
        {found && (
          <section className="bp-results" aria-labelledby={`${id}-h`} aria-busy={busy}>
            <ResultsHead id={`${id}-h`} found={found} count={t('all.found', { n: withRooms, total: answers.length })} onChangeSearch={() => searchRef.current?.querySelector<HTMLElement>('input')?.focus()} />
            {answers.map((r) => {
              const b = page.branches.find((x) => x.branch.code === r.code);
              return b && <BranchAnswer key={r.code} business={business} page={b} answer={r} busy={busy} onChoose={(o, n) => void choose(r.code, o, n)} />;
            })}
          </section>
        )}
        {!found && <Hotels business={business} page={page} />}
      </main>
      <footer className="bp-foot"><strong>{page.business.name}</strong><small>{t('footer', { business: page.business.name })}</small></footer>
    </div>
  );
}

/** One branch's answer to the search: its rooms and prices, or why it has none, with its number. */
function BranchAnswer({ business, page, answer, busy, onChoose }: { business: string; page: BranchPage; answer: BusinessOffers['branches'][number]; busy: boolean; onChoose: (o: Offer, rooms: number) => void }) {
  const { t } = useWords(); const trouble = useTrouble(); const id = useId(); const b = page.branch; const f = answer.found;
  return (
    <section className="bp-branch" aria-labelledby={`${id}-h`}>
      <div className="bp-branch-head">
        <h3 id={`${id}-h`}>{whereOf(b)}</h3>
        {b.address && <p className="bp-muted"><bdi>{b.address}</bdi></p>}
        <a className="bp-more" href={branchHref(business, b.code)}>{t('all.about', { name: b.name })}</a>
      </div>
      {answer.problem || !f ? <Note tone="warn" icon="calendarX" live="status"><p>{t('all.cannot')}</p><CallButtons page={page} /></Note>
        : f.unavailable ? <Note tone="warn" icon="calendarX" live="status"><p>{trouble(f.unavailable.code)}</p><CallButtons page={page} /></Note>
        : byRoom(f.offers).map((r) => <RoomCard key={r.roomTypeId} level={4} page={page} found={f} offers={r.offers} busy={busy} onChoose={onChoose} />)}
    </section>
  );
}

/** Before a search: each hotel with its picture, where it is, and its own page. */
function Hotels({ business, page }: { business: string; page: BusinessPage }) {
  const { t } = useWords(); const id = useId();
  return (
    <section className="bp-hotels" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>{t('all.hotels')}</h2>
      <ul>
        {page.branches.map(({ branch: b }) => {
          const photo = b.photos.find((p) => p.kind === 'IMAGE');
          return (
            <li key={b.code} className="bp-card bp-hotel">
              {photo && <img src={`${photo.url}?w=480`} srcSet={smallSrcSet(photo.url)} sizes="(min-width: 760px) 360px, 92vw" alt="" loading="lazy" decoding="async" width={480} height={320} />}
              <div>
                <h3>{whereOf(b)}</h3>
                {b.address && <p className="bp-muted"><bdi>{b.address}</bdi></p>}
                <a className="bp-more" href={branchHref(business, b.code)}>{t('all.about', { name: b.name })}</a>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
