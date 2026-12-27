import { Component, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { brandShades } from '../lib/brand-color.js';
import { GIcon } from '../pages/guest/icons.js';
import { isCallUs, pageApi, previewApi, previewOf, stopOffers, type Booked, type BranchPage, type CallUs, type Guest, type Hold, type Offer, type Offers, type Pay, type Search, type Summary } from './api.js';
import { BookedView, CallUsView, EndedView } from './Done.js';
import { DetailsForm, HoldBar, Review, StayCard } from './Checkout.js';
import { addressOf, firstSearch, holdTokens, keep, kept } from './flow.js';
import { useWords } from './locale.js';
import { HotelInfo, Results, SearchForm } from './Search.js';
import { Note, smallSrcSet, troubleOf, useTrouble, type Trouble } from './ui.js';

/** Where the guest is: choosing, giving their details while the rooms are held, checking the price and paying, and how it ended. */
type Step =
  | { k: 'search' }
  | { k: 'details'; token: string; hold: Hold }
  | { k: 'review'; token: string; hold: Hold; summary: Summary; guest: Guest }
  | { k: 'booked'; booked: Booked }
  | { k: 'call'; call: CallUs }
  | { k: 'ended' };
/** Refusals that end the hold's use: the guest searches again, told why. */
const SEARCH_AGAIN = new Set(['RESIDENCY_CHANGED', 'NOT_SELLABLE', 'QUOTE_INVALID', 'NOT_AVAILABLE', 'SAME_DAY_CLOSED', 'DATE_CLOSED', 'TOO_LONG', 'CALL_US']);

/** A branch's public booking page: /book/<business>/<branch>. And /book/stop-offers, where the link in a booking email leads. */
export function BookingPage() {
  const addr = useMemo(() => addressOf(window.location.pathname), []);
  if (window.location.pathname.replace(/\/+$/, '') === '/book/stop-offers') return <Guard><StopOffers /></Guard>;
  return <Guard>{addr ? <Loaded business={addr.business} branch={addr.branch} preview={previewOf(window.location.search)} /> : <Empty kind="NOT_FOUND" />}</Guard>;
}

/**
 * The way out of offers in every booking email (CHM-NOT-002). The link only opens this screen: a mail program that checks links
 * by opening them must not stop the guest's offers for them, so it takes one press here.
 */
function StopOffers() {
  const { t, locale, setLocale } = useWords();
  const token = useMemo(() => new URLSearchParams(window.location.search).get('t') ?? '', []);
  const [state, setState] = useState<{ k: 'ask' } | { k: 'busy' } | { k: 'done'; business: string } | { k: 'failed'; code: string }>({ k: 'ask' });
  const stop = async () => {
    setState({ k: 'busy' });
    try { const r = await stopOffers(token); setState({ k: 'done', business: r.business }); } catch (e) { setState({ k: 'failed', code: troubleOf(e).code }); }
  };
  const c = brandShades(null);
  const style = { '--bp': c.solid, '--on-bp': c.onSolid, '--bp-ink': c.text, '--bp-ink-dark': c.textDark } as CSSProperties;
  const failed = state.k === 'failed' ? (state.code === 'NOT_FOUND' || state.code === 'VALIDATION_FAILED' ? t('stop.bad') : state.code === 'OFFLINE' ? t('offline') : state.code === 'RATE_LIMITED' ? t('busy') : t('generic')) : null;
  return (
    <div className="bp" style={style}>
      <header className="bp-top">
        <p className="bp-brand" />
        <button type="button" className="bp-lang" onClick={() => setLocale(locale === 'ur' ? 'en' : 'ur')} lang={locale === 'ur' ? 'en' : 'ur'} aria-label={t('langName')}><GIcon name="globe" size={20} />{t('lang')}</button>
      </header>
      <main className="bp-empty">
        <h1>{t('stop.title')}</h1>
        {state.k === 'done' ? <p role="status">{t('stop.done', { business: state.business })}</p>
          : !token ? <p role="alert">{t('stop.bad')}</p>
          : <>
            <p>{t('stop.ask')}</p>
            {failed && <p role="alert">{failed}</p>}
            <button type="button" className="bp-primary" disabled={state.k === 'busy'} onClick={() => void stop()}>{state.k === 'busy' ? t('stop.busy') : t('stop.button')}</button>
            <p className="bp-muted">{t('stop.still')}</p>
          </>}
      </main>
    </div>
  );
}

/** `preview`: the branch's id, when its manager previews the page in the staff app (step 6): nothing is kept in the tab and nothing can be booked. */
function Loaded({ business, branch, preview = null }: { business: string; branch: string; preview?: string | null }) {
  const { t, locale } = useWords(); const trouble = useTrouble();
  const a = useMemo(() => (preview ? previewApi(preview) : pageApi(business, branch)), [business, branch, preview]);
  const [page, setPage] = useState<BranchPage | null>(null); const [failed, setFailed] = useState<string | null>(null);
  const [step, setStep] = useState<Step>({ k: 'search' }); const [search, setSearch] = useState<Search | null>(null); const [found, setFound] = useState<Offers | null>(null);
  const [busy, setBusy] = useState(false); const [notice, setNotice] = useState<string | null>(null); const [draft, setDraft] = useState<Guest | null>(null); const [badField, setBadField] = useState<'phone' | null>(null);
  const searchRef = useRef<HTMLDivElement>(null);
  const store = useCallback((k: Parameters<typeof keep>[2]) => { if (!preview) keep(business, branch, k); }, [business, branch, preview]);

  const load = useCallback(async () => {
    setFailed(null);
    try {
      const p = await a.page(); const k = preview ? {} as ReturnType<typeof kept> : kept(business, branch);
      const s = k.search && k.search.arrival >= p.booking.firstDate ? k.search : firstSearch(p.booking.firstDate);
      setSearch(s);
      if (k.booked) setStep({ k: 'booked', booked: k.booked });
      else if (k.hold) {
        // back after a reload: the same hold, if it is still running
        const h = await a.read(k.hold).catch(() => null);
        if (h && h.status === 'ACTIVE' && h.secondsLeft > 0) setStep({ k: 'details', token: k.hold, hold: h }); else store({ search: s });
      }
      setPage(p);
    } catch (e) { setFailed(troubleOf(e).code); }
  }, [a, business, branch, preview, store]);
  useEffect(() => { void load(); }, [load]);

  const find = useCallback(async (s: Search, why: string | null = null) => {
    setBusy(true); setNotice(why); setSearch(s); store({ search: s });
    try { setFound(await a.offers(s)); } catch (e) { setNotice(trouble(troubleOf(e))); } finally { setBusy(false); }
  }, [a, store, trouble]);

  const backToSearch = useCallback(async (why: string | null, s = search) => {
    const token = step.k === 'details' || step.k === 'review' ? step.token : null;
    if (token) await a.release(token).catch(() => undefined);                 // the rooms go back on sale at once, not when the hold runs out
    setStep({ k: 'search' }); if (s) void find(s, why); else setNotice(why);
  }, [a, step, search, find]);

  /** A refusal while the rooms are held: run out, search again with the reason, fix a field, or see the new price. */
  const held = useCallback((x: Trouble) => {
    if (x.code === 'HOLD_ENDED' || x.code === 'NOT_FOUND') { store({ search: search ?? undefined }); setStep({ k: 'ended' }); return; }
    if (x.code === 'RESIDENCY_CHANGED' && search) { void backToSearch(trouble(x), { ...search, abroad: x.body.residency === 'NON_RESIDENT' }); return; }
    if (SEARCH_AGAIN.has(x.code)) { void backToSearch(trouble(x)); return; }
    if (x.code === 'PRICE_CHANGED' && step.k === 'review' && x.body.summary) { setStep({ ...step, summary: x.body.summary as Summary }); setNotice(trouble(x)); return; }
    if ((x.code === 'PHONE_INVALID' || x.code === 'DETAILS_NEEDED') && step.k === 'review') setStep({ k: 'details', token: step.token, hold: step.hold });
    if (x.code === 'PHONE_INVALID') setBadField('phone');
    setNotice(trouble(x));
  }, [step, search, store, backToSearch, trouble]);

  const choose = async (o: Offer, rooms: number) => {
    setBusy(true); setNotice(null);
    try { const h = await a.hold(holdTokens(o, rooms)); store({ hold: h.token, search: search ?? undefined }); setStep({ k: 'details', token: h.token, hold: h }); }
    catch (e) { const x = troubleOf(e); if (search && ['QUOTE_INVALID', 'NOT_AVAILABLE', 'ROOMS_BUSY'].includes(x.code)) void find(search, trouble(x)); else setNotice(trouble(x)); }
    finally { setBusy(false); }
  };
  const sendDetails = async (g: Guest) => {
    if (step.k !== 'details') return;
    setBusy(true); setNotice(null); setDraft(g); setBadField(null);
    try {
      const r = await a.details(step.token, g);
      if (isCallUs(r)) { store({ search: search ?? undefined }); setStep({ k: 'call', call: r }); return; }
      const { summary, ...hold } = r; setStep({ k: 'review', token: step.token, hold, summary, guest: g });
    } catch (e) { held(troubleOf(e)); } finally { setBusy(false); }
  };
  const confirm = async (pay: Pay) => {
    if (step.k !== 'review') return;
    setBusy(true); setNotice(null);
    try {
      const r = await a.confirm(step.token, pay, step.summary.total, locale);
      if (isCallUs(r)) { store({ search: search ?? undefined }); setStep({ k: 'call', call: r }); return; }
      store({ booked: r }); setStep({ k: 'booked', booked: r });
    } catch (e) { held(troubleOf(e)); } finally { setBusy(false); }
  };
  const ended = useCallback(() => { store({ search: search ?? undefined }); setStep({ k: 'ended' }); }, [store, search]);

  if (!page || !search) return <Empty kind={failed} onRetry={failed && failed !== 'NOT_FOUND' ? () => void load() : undefined} />;
  const c = brandShades(page.branch.color);
  const style = { '--bp': c.solid, '--on-bp': c.onSolid, '--bp-ink': c.text, '--bp-ink-dark': c.textDark } as CSSProperties;
  const holding = step.k === 'details' || step.k === 'review';
  return (
    <div className="bp" style={style}>
      <Top page={page} />
      {preview && <p className="bp-preview" role="note">{t('preview.banner')}</p>}
      <main className={`bp-main bp-${step.k}`}>
        <Hero page={page} big={step.k === 'search'} />
        {holding && <HoldBar key={step.token} secondsLeft={step.hold.secondsLeft} onEnd={ended} />}
        {notice && step.k !== 'search' && <Note tone="warn" icon="info" live="alert">{notice}</Note>}
        {step.k === 'search' && <>
          <div ref={searchRef}><SearchForm key={`${search.arrival}|${search.departure}|${search.adults}|${search.children}|${search.abroad}`} page={page} value={search} busy={busy} onSearch={(s) => void find(s)} /></div>
          {notice && <Note tone="warn" icon="info" live="alert">{notice}</Note>}
          {found && <Results page={page} found={found} busy={busy} onChoose={(o, n) => void choose(o, n)} onChangeSearch={() => searchRef.current?.querySelector<HTMLElement>('input')?.focus()} />}
          <HotelInfo page={page} />
        </>}
        {step.k === 'details' && <>
          <StayCard hold={step.hold}><button type="button" className="bp-link" onClick={() => void backToSearch(null)}>{t('cancel')}</button></StayCard>
          <DetailsForm hold={step.hold} draft={draft} abroad={search.abroad} busy={busy} serverField={badField} onSend={(g) => void sendDetails(g)} />
        </>}
        {step.k === 'review' && <>
          <StayCard hold={step.hold} />
          <Review page={page} hold={step.hold} summary={step.summary} guest={step.guest} search={search} busy={busy} onConfirm={(p) => void confirm(p)} onEdit={() => setStep({ k: 'details', token: step.token, hold: step.hold })} />
        </>}
        {step.k === 'booked' && <BookedView booked={step.booked} />}
        {step.k === 'call' && <CallUsView page={page} call={step.call} />}
        {step.k === 'ended' && <EndedView onAgain={() => { setStep({ k: 'search' }); void find(search); }} />}
      </main>
      <Foot page={page} />
    </div>
  );
}

/** The hotel's name or logo, and the language switch. */
function Top({ page }: { page: BranchPage }) {
  const { t, locale, setLocale } = useWords();
  return (
    <header className="bp-top">
      <p className="bp-brand">{page.branch.logoUrl ? <img src={page.branch.logoUrl} alt={page.business.name} height={40} /> : <strong>{page.business.name}</strong>}</p>
      <button type="button" className="bp-lang" onClick={() => setLocale(locale === 'ur' ? 'en' : 'ur')} lang={locale === 'ur' ? 'en' : 'ur'} aria-label={t('langName')}><GIcon name="globe" size={20} />{t('lang')}</button>
    </header>
  );
}

/** The branch's photo and name, its welcome and what booking here brings. Small once the guest has chosen. */
function Hero({ page, big }: { page: BranchPage; big: boolean }) {
  const { t, locale } = useWords(); const b = page.branch; const photo = b.photos.find((p) => p.kind === 'IMAGE');
  const welcome = (locale === 'ur' ? page.welcome.ur : page.welcome.en) ?? page.welcome.en ?? page.welcome.ur;
  const benefit = page.directBenefit && ((locale === 'ur' ? page.directBenefit.ur : page.directBenefit.en) ?? page.directBenefit.en ?? page.directBenefit.ur);
  const where = b.city && !b.name.toLowerCase().includes(b.city.toLowerCase()) ? `${b.name}, ${b.city}` : b.name;
  return (
    <div className={`bp-hero${big && photo ? '' : ' plain'}${big ? '' : ' small'}`}>
      {big && photo && <img src={`${photo.url}?w=960`} srcSet={smallSrcSet(photo.url)} sizes="100vw" alt="" decoding="async" />}
      <div>
        <h1>{where}</h1>
        {big && welcome && <p>{welcome}</p>}
        {big && benefit && <p className="bp-benefit"><GIcon name="star" size={18} />{t('benefit', { text: benefit })}</p>}
      </div>
    </div>
  );
}

function Foot({ page }: { page: BranchPage }) {
  const { t } = useWords(); const b = page.branch;
  return (
    <footer className="bp-foot">
      <strong>{b.name}</strong>{b.address && <span><bdi>{b.address}</bdi></span>}
      {(b.phone ?? b.landline) && <a href={`tel:${(b.phone ?? b.landline)!.replace(/[^\d+]/g, '')}`}><bdi dir="ltr">{b.phone ?? b.landline}</bdi></a>}
      <small>{t('footer', { business: page.business.name })}</small>
    </footer>
  );
}

/** Before the page is there: loading, no such page, no signal (with a way to try again), or too many tries. */
function Empty({ kind, onRetry }: { kind: string | null; onRetry?: () => void }) {
  const { t } = useWords();
  const text = kind === null ? t('loading') : kind === 'NOT_FOUND' ? t('notFound') : kind === 'OFFLINE' ? t('offline') : kind === 'RATE_LIMITED' ? t('busy') : t('generic');
  return (
    <main className="bp-empty">
      <h1 className="bp-sr">{t('title')}</h1>
      <p role={kind ? 'alert' : 'status'}>{text}</p>
      {onRetry && <button type="button" className="bp-primary" onClick={onRetry}>{t('tryAgain')}</button>}
    </main>
  );
}

/** A fault in the page itself shows a way back, never a blank screen. */
class Guard extends Component<{ children: ReactNode }, { broken: boolean }> {
  override state = { broken: false };
  static getDerivedStateFromError() { return { broken: true }; }
  override render() { return this.state.broken ? <Empty kind="ERROR" onRetry={() => window.location.reload()} /> : this.props.children; }
}
