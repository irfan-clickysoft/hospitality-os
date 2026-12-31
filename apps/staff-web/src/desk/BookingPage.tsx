import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/client.js';
import { useT, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { websiteButton } from '../lib/website-button.js';
import { bookingLink } from '../lib/booking-link.js';
import { lastDays, share, type Figures } from '../lib/booking-figures.js';
import { dateTime, deadlineText, money, shortDate } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Icon } from '../ui/icons.js';
import { Badge, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { homeCountry } from '../lib/home.js';

type PageState = 'OFF' | 'TEST' | 'ON' | 'PAUSED';
const STATES: PageState[] = ['OFF', 'TEST', 'ON', 'PAUSED'];
interface OnlineCheck { code: string; done: boolean; count?: number; detail?: string }
/** What GET /booking-page answers (apps/api/src/booking-page/booking-page.service.ts, `settings`). */
interface Settings {
  state: PageState; hiddenPlanIds: string[]; holdMinutes: number; payAtHotel: boolean; bankTransfer: boolean; transferHours: number; transferMinDays: number;
  sameDayUntil: string | null; maxRooms: number; maxNights: number; unpaidSharePct: number; welcome: string | null; welcomeUr: string | null; directBenefit: string | null; directBenefitUr: string | null;
  version: number; site: string | null; address: string; branchLive: boolean; transferAccount: { id: string; bank: string; title: string; last4: string } | null;
  prices: Array<{ id: string; name: string; meals: string; residency: string; shown: boolean }>; checks: OnlineCheck[];
  emailOn: boolean; unsent: Unsent[];
  /** For the button on the hotel's website: the branch's colour, the most guests a room takes, and the page of all branches with how many are open on it. */
  color: string | null; guests: { adults: number; children: number }; all: { address: string; open: number };
  /** The business's own address, once in use (OwnAddress below): where guests' links lead. The preview stays at `address`. */
  hotel: { host: string; url: string; all: string } | null;
}
/** A booking email a guest did not get (the last 30 days, newest first): `why` names a known reason; any other is the mail service's own words. */
interface Unsent {
  id: string; kind: 'BOOKED' | 'CONFIRMED' | 'REMINDER' | 'LAPSED'; status: 'SKIPPED' | 'FAILED'; why: 'OFF' | 'LATE' | 'NO_ADDRESS' | null; reason: string | null;
  at: string; reservationId: string; confirmationNo: string; guest: string;
}
interface Choices { chosen: { id: string } | null; choices: Array<{ id: string; name: string; bank: string; title: string; last4: string | null }> }
type StepName = 'PAGE' | 'SEARCH' | 'HOLD' | 'DETAILS' | 'BOOK';
interface Trial {
  undone: true; steps: Array<{ step: StepName; ok: boolean; ms: number; code?: string; message?: string }>;
  stay?: { arrival: string; departure: string; nights: number; adults: number; roomType: string; price: string; total?: string; currency?: string };
  booked?: { confirmationNo: string; status: 'CONFIRMED' | 'AWAITING_TRANSFER'; pay: 'AT_HOTEL' | 'TRANSFER'; advance: { amount: string; payBy: string | null; transferTo: boolean } | null };
}

/** Where guests open the page: its own address, once the system has one (the owner's decision of 28 December 2026), or this app's. */
const siteOf = (s: Pick<Settings, 'site'>) => s.site ?? window.location.origin;
/** The links guests get: the business's own address once it is in use, else the page's address. */
const linksOf = (s: Settings) => ({ branch: s.hotel?.url ?? `${siteOf(s)}${s.address}`, all: s.hotel?.all ?? `${siteOf(s)}${s.all.address}` });

/** What the form edits: the settings as text, as the fields hold them. */
const draftOf = (s: Settings) => ({
  state: s.state, shown: s.prices.filter((p) => p.shown).map((p) => p.id), payAtHotel: s.payAtHotel, bankTransfer: s.bankTransfer,
  transferHours: String(s.transferHours), transferMinDays: String(s.transferMinDays), holdMinutes: String(s.holdMinutes), sameDayUntil: s.sameDayUntil ?? '',
  maxRooms: String(s.maxRooms), maxNights: String(s.maxNights), unpaidSharePct: String(s.unpaidSharePct), welcome: s.welcome ?? '', welcomeUr: s.welcomeUr ?? '', directBenefit: s.directBenefit ?? '', directBenefitUr: s.directBenefitUr ?? '',
});
type Draft = ReturnType<typeof draftOf>;
/** Only what changed is sent, so a price that stopped being public since it was left off never blocks a save. */
function patchOf(d: Draft, s: Settings): Record<string, unknown> {
  const was = draftOf(s); const out: Record<string, unknown> = {};
  const text = (v: string) => v.trim() || null;
  if (d.state !== was.state) out.state = d.state;
  if ([...d.shown].sort().join() !== [...was.shown].sort().join()) out.hiddenPlanIds = s.prices.filter((p) => !d.shown.includes(p.id)).map((p) => p.id);
  if (d.payAtHotel !== was.payAtHotel) out.payAtHotel = d.payAtHotel;
  if (d.bankTransfer !== was.bankTransfer) out.bankTransfer = d.bankTransfer;
  for (const k of ['transferHours', 'transferMinDays', 'holdMinutes', 'maxRooms', 'maxNights', 'unpaidSharePct'] as const) if (d[k] !== was[k]) out[k] = Number(d[k]);
  if (d.sameDayUntil !== was.sameDayUntil) out.sameDayUntil = d.sameDayUntil || null;
  for (const k of ['welcome', 'welcomeUr', 'directBenefit', 'directBenefitUr'] as const) if (d[k].trim() !== was[k].trim()) out[k] = text(d[k]);
  return out;
}

/** Administration → Booking page: a branch's own booking page, set up, looked at and tried by its managers (docs/booking-page.md, step 6). */
export function BookingPageAdmin() {
  const { property } = useAuth();
  const s = useLive<Settings>(`/v1/properties/${property!.id}/booking-page`, 120_000);
  if (!s.data) return <Waiting on={s} rows={6} />;
  return <Screen key={property!.id} pid={property!.id} data={s.data} reload={s.reload} />;
}

function Screen({ pid, data, reload }: { pid: string; data: Settings; reload: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const mine = can('booking_page.manage');
  const [d, setD] = useState<Draft>(() => draftOf(data)); const [base, setBase] = useState(data.version);
  const [saved, setSaved] = useState(false);
  const { busy, problem, run } = useAction();
  // a newer version saved here or elsewhere: the form follows it unless there are changes not yet saved
  const patch = patchOf(d, data); const dirty = Object.keys(patch).length > 0;
  useEffect(() => { if (data.version !== base && !dirty) { setD(draftOf(data)); setBase(data.version); } }, [data, base, dirty]);
  const edit = (p: Partial<Draft>) => { setSaved(false); setD((x) => ({ ...x, ...p })); };
  const save = async () => {
    const done = await run(async () => { await api('PUT', `/v1/properties/${pid}/booking-page`, { ...patch, version: data.version }); return true; });
    if (done) { setSaved(true); setBase(-1); reload(); }
  };
  const links = linksOf(data); const url = links.branch;
  const todo = data.checks.filter((c) => !c.done).length;
  return (
    <section className="stack" aria-labelledby="h-bp">
      <div className="page-head"><h2 id="h-bp">{t('bp.nav')}</h2><Badge tone={data.state === 'ON' ? 'clean' : data.state === 'OFF' ? 'neutral' : 'warn'}>{t(`bp.state.${data.state}` as Key)}</Badge></div>
      <p className="muted small">{t('bp.intro')}</p>
      {!mine && <p className="muted small">{t('bp.readOnly')}</p>}

      <div className="card stack">
        <h3>{t('bp.address')}</h3>
        <p dir="ltr"><a href={url} target="_blank" rel="noopener">{url}</a></p>
        <div className="actions"><CopyButton text={url} /><a className="button" href={`${data.address}?preview=${pid}`} target="_blank" rel="noopener">{t('bp.open')}</a></div>
        <p className="small">{t('bp.allAddress', { n: data.all.open })}: <a dir="ltr" href={links.all} target="_blank" rel="noopener">{links.all}</a></p>
        <ReceptionCard url={url} name={property!.name} />
      </div>

      <OwnAddress onChanged={reload} />

      <WebsiteButton data={data} name={property!.name} />

      <div className="card stack">
        <h3>{t('bp.ready')}</h3>
        <p className="small" role="status">{todo ? t('bp.readySome', { n: todo }) : t('bp.readyAll')}</p>
        <ul className="plain">{data.checks.map((c) => (
          <li key={c.code} className="row between small">
            <span>{t(`rd.${c.code}` as Key)}{c.count ? ` — ${t('rd.missing', { n: c.count })}${c.detail ? `: \u2068${c.detail}\u2069` : ''}` : ''}</span>
            <Badge tone={c.done ? 'clean' : 'dirty'}>{t(c.done ? 'rd.s.OK' : 'rd.s.ACTION')}</Badge>
          </li>))}</ul>
      </div>

      <PageFigures pid={pid} timeZone={property!.timezone} />
      <Unsent on={data.emailOn} rows={data.unsent} />

      <fieldset className="card stack" disabled={!mine || busy}>
        <legend>{t('bp.state')}</legend>
        {STATES.map((st) => (
          <label key={st} className="row">
            <input type="radio" name="bp-state" value={st} checked={d.state === st} disabled={st === 'ON' && !data.branchLive && data.state !== 'ON'} onChange={() => edit({ state: st })} />
            <span><strong>{t(`bp.state.${st}` as Key)}</strong> <span className="muted small">{t(`bp.stateHelp.${st}` as Key)}</span></span>
          </label>))}
        {!data.branchLive && <p className="muted small">{t('bp.notLive')}</p>}
      </fieldset>

      <fieldset className="card stack" disabled={!mine || busy}>
        <legend>{t('bp.prices')}</legend>
        <p className="muted small">{t('bp.pricesHelp')}</p>
        {data.prices.length === 0 ? <p className="small">{t('bp.noPrices')} <Link to="/admin?tab=rates">{t('nav.rates')}</Link></p> : data.prices.map((p) => (
          <label key={p.id} className="row">
            <input type="checkbox" checked={d.shown.includes(p.id)} onChange={(e) => edit({ shown: e.target.checked ? [...d.shown, p.id] : d.shown.filter((x) => x !== p.id) })} />
            <span>{p.name} <span className="muted small">· {t(`gp.meal.${p.meals}` as Key)} · {t(p.residency === 'RESIDENT' && homeCountry() !== 'PK' ? 'tax.res.RESIDENT' : `bp.res.${p.residency}` as Key)}</span></span>
          </label>))}
      </fieldset>

      <fieldset className="card stack" disabled={!mine || busy}>
        <legend>{t('bp.pay')}</legend>
        <label className="row"><input type="checkbox" checked={d.payAtHotel} onChange={(e) => edit({ payAtHotel: e.target.checked })} />{t('bp.payAtHotel')}</label>
        <label className="row"><input type="checkbox" checked={d.bankTransfer} onChange={(e) => edit({ bankTransfer: e.target.checked })} />{t('bp.bankTransfer')}</label>
        {!d.payAtHotel && !d.bankTransfer && <p className="small" role="alert">{t('bp.payNeeded')}</p>}
        {d.bankTransfer && (<div className="grid2">
          <label>{t('bp.transferHours')}<input type="number" min={2} max={72} dir="ltr" value={d.transferHours} onChange={(e) => edit({ transferHours: e.target.value })} /></label>
          <label>{t('bp.transferMinDays')}<input type="number" min={1} max={30} dir="ltr" value={d.transferMinDays} onChange={(e) => edit({ transferMinDays: e.target.value })} /></label>
        </div>)}
      </fieldset>
      {d.bankTransfer && <TransferAccount pid={pid} chosen={data.transferAccount} onChanged={reload} />}

      <fieldset className="card stack" disabled={!mine || busy}>
        <legend>{t('bp.rules')}</legend>
        <div className="grid2">
          <label>{t('bp.holdMinutes')}<input type="number" min={5} max={30} dir="ltr" value={d.holdMinutes} onChange={(e) => edit({ holdMinutes: e.target.value })} /></label>
          <label>{t('bp.sameDay')}<input type="time" dir="ltr" value={d.sameDayUntil} onChange={(e) => edit({ sameDayUntil: e.target.value })} /><span className="muted small">{t('bp.sameDayHelp')}</span></label>
          <label>{t('bp.maxRooms')}<input type="number" min={1} max={10} dir="ltr" value={d.maxRooms} onChange={(e) => edit({ maxRooms: e.target.value })} /></label>
          <label>{t('bp.maxNights')}<input type="number" min={1} max={60} dir="ltr" value={d.maxNights} onChange={(e) => edit({ maxNights: e.target.value })} /></label>
          <label>{t('bp.unpaidShare')}<input type="number" min={1} max={100} dir="ltr" value={d.unpaidSharePct} onChange={(e) => edit({ unpaidSharePct: e.target.value })} /><span className="muted small">{t('bp.unpaidShareHelp')}</span></label>
        </div>
      </fieldset>

      <fieldset className="card stack" disabled={!mine || busy}>
        <legend>{t('bp.texts')}</legend>
        <div className="grid2">
          <label>{t('bp.welcome')}<textarea rows={3} maxLength={600} value={d.welcome} onChange={(e) => edit({ welcome: e.target.value })} /></label>
          <label>{t('bp.welcomeUr')}<textarea rows={3} maxLength={600} dir="rtl" lang="ur" value={d.welcomeUr} onChange={(e) => edit({ welcomeUr: e.target.value })} /></label>
          <label>{t('bp.benefit')}<input maxLength={160} value={d.directBenefit} onChange={(e) => edit({ directBenefit: e.target.value })} /></label>
          <label>{t('bp.benefitUr')}<input maxLength={160} dir="rtl" lang="ur" value={d.directBenefitUr} onChange={(e) => edit({ directBenefitUr: e.target.value })} /></label>
        </div>
        <p className="muted small">{t('bp.benefitHelp')}</p>
      </fieldset>

      {mine && (
        <div className="actions">
          {dirty && <span className="muted small" role="status">{t('bp.unsaved')}</span>}
          {saved && !dirty && <span className="muted small" role="status">{t('bp.saved')}</span>}
          <button className="primary" disabled={busy || !dirty || (!d.payAtHotel && !d.bankTransfer)} onClick={() => void save()}>{t('common.save')}</button>
        </div>)}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      <Preview src={`${data.address}?preview=${pid}`} version={data.version} />
      {mine && <TrialBox pid={pid} payAtHotel={data.payAtHotel} bankTransfer={data.bankTransfer && !!data.transferAccount} locale={locale} timeZone={property!.timezone} />}
    </section>
  );
}

/** What GET /v1/booking-page-address answers (apps/api/src/booking-page/hotel-address.ts, `read`). */
interface Own {
  available: boolean; target: string | null; canChange: boolean;
  address: { host: string; status: 'PENDING' | 'LIVE'; url: string; version: number; records: Array<{ type: 'CNAME' | 'TXT'; name: string; value: string | null }>;
    checkedAt: string | null; problems: Array<'CNAME' | 'TXT'>; liveSince: string | null; missingSince: string | null; lapsesAt: string | null } | null;
}

/**
 * The business's own address for its booking page, such as book.creekhotel.pk (docs/booking-page.md, "Each hotel's own address"). The owner
 * types the name; the screen shows the two DNS records to add, and checks them. One for the whole business: every branch's page is under it.
 */
function OwnAddress({ onChanged }: { onChanged: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth();
  const s = useLive<Own>('/v1/booking-page-address', 300_000);
  const [name, setName] = useState(''); const [editing, setEditing] = useState(false);
  const { busy, problem, run } = useAction(); const withStepUp = useStepUp();
  if (!s.data) return <Waiting on={s} rows={2} />;
  const o = s.data; const a = o.address;
  if (!o.available && !a) return null;                          // not offered on this system: nothing to show
  const done = async (p: Promise<unknown>) => { if (await run(async () => { await p; return true; })) { setEditing(false); setName(''); s.reload(); onChanged(); } };
  // choosing or removing the name changes every branch's links: the owner's right, with a fresh second factor (tenant.manage)
  const set = () => done(withStepUp(() => api('PUT', '/v1/booking-page-address', { host: name })));
  const check = () => done(api('POST', '/v1/booking-page-address/check', {}));
  const remove = () => { if (a && window.confirm(t('bp.ownRemoveSure', { host: a.host }))) void done(withStepUp(() => api('DELETE', '/v1/booking-page-address'))); };
  const when = (iso: string) => dateTime(iso, locale, property!.timezone);
  return (
    <div className="card stack" aria-labelledby="h-own">
      <div className="row between"><h3 id="h-own">{t('bp.own')}</h3>{a && <Badge tone={a.status === 'LIVE' ? 'clean' : 'warn'}>{t(`bp.ownStatus.${a.status}` as Key)}</Badge>}</div>
      <p className="muted small">{t('bp.ownIntro')}</p>
      <StepUpSlot />
      {!o.available && <p className="small" role="note">{t('err.ADDRESSES_OFF')}</p>}
      {a && (
        <>
          <p dir="ltr">{a.status === 'LIVE' ? <a href={a.url} target="_blank" rel="noopener">{a.url}</a> : <strong>{a.host}</strong>}</p>
          {a.status === 'LIVE' && a.liveSince && <p className="small">{t('bp.ownLive', { at: when(a.liveSince) })}</p>}
          {a.status === 'LIVE' && a.missingSince && a.lapsesAt && <p className="small" role="alert">{t('bp.ownLapsing', { since: when(a.missingSince), at: when(a.lapsesAt) })}</p>}
          {(a.status === 'PENDING' || a.problems.length > 0) && (
            <>
              <p className="small">{t(a.status === 'LIVE' ? 'bp.ownPutBack' : 'bp.ownRecords')}</p>
              <div className="tablewrap"><table className="nighttable small" dir="ltr">
                <thead><tr><th scope="col">{t('bp.ownType')}</th><th scope="col">{t('bp.ownRecName')}</th><th scope="col">{t('bp.ownValue')}</th><th scope="col"><span className="sr-only">{t('bp.copy')}</span></th></tr></thead>
                <tbody>{a.records.map((r) => (
                  <tr key={r.type}>
                    <td>{r.type}</td><td><code>{r.name}</code></td><td><code>{r.value ?? '—'}</code></td>
                    <td>{r.value && <CopyButton text={r.value} label="bp.ownCopy" done="bp.ownCopied" />}{a.problems.includes(r.type) && <Badge tone="dirty">{t('bp.ownNotFound')}</Badge>}</td>
                  </tr>))}</tbody>
              </table></div>
              <p className="muted small">{t('bp.ownWait')}{a.checkedAt ? ` ${t('bp.ownChecked', { at: when(a.checkedAt) })}` : ''}</p>
            </>)}
          <div className="actions">
            {o.available && (a.status === 'PENDING' || a.problems.length > 0) && <button className="primary" disabled={busy} onClick={() => void check()}>{t('bp.ownCheck')}</button>}
            {o.canChange && !editing && <button disabled={busy} onClick={() => setEditing(true)}>{t('bp.ownChange')}</button>}
            {o.canChange && <button className="link" disabled={busy} onClick={remove}>{t('bp.ownRemove')}</button>}
          </div>
        </>)}
      {o.available && (!a || editing) && (o.canChange ? (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void set(); }}>
          <label>{t('bp.ownName')}<input dir="ltr" inputMode="url" autoComplete="off" spellCheck={false} placeholder="book.yourhotel.pk" maxLength={253} value={name} onChange={(e) => setName(e.target.value)} />
            <span className="muted small">{t('bp.ownNameHelp')}</span></label>
          <div className="actions">
            <button className="primary" type="submit" disabled={busy || !name.trim()}>{t('bp.ownSet')}</button>
            {editing && <button type="button" disabled={busy} onClick={() => { setEditing(false); setName(''); }}>{t('common.cancel')}</button>}
          </div>
        </form>) : <p className="muted small">{t('bp.ownOwnerOnly')}</p>)}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>
  );
}

function CopyButton({ text, label = 'bp.copy', done: said = 'bp.copied' }: { text: string; label?: Key; done?: Key }) {
  const { t } = useT(); const [done, setDone] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(text); setDone(true); window.setTimeout(() => setDone(false), 3000); } catch { /* it is on screen to copy by hand */ } };
  return <><button onClick={() => void copy()}>{t(label)}</button>{done && <span className="muted small" role="status">{t(said)}</span>}</>;
}

/**
 * The button for the hotel's own website (step 7): dates and guests, then this page, or the page of all branches, opens with the prices.
 * Plain HTML (lib/website-button.ts). The preview is the same HTML in a closed-off frame; trying it opens the page in a new tab.
 */
function WebsiteButton({ data, name }: { data: Settings; name: string }) {
  const { t } = useT(); const [all, setAll] = useState(false); const [lang, setLang] = useState<'en' | 'ur'>('en');
  const links = linksOf(data);
  const html = websiteButton({ url: all ? links.all : links.branch, name: all ? `all branches (${links.all})` : name, lang, adults: data.guests.adults, children: data.guests.children, color: data.color });
  const preview = `<!doctype html><meta charset="utf-8"><body style="margin:0;padding:12px;background:#fff;color:#1d2a30">${html.replace('target="_top"', 'target="_blank"')}`;
  return (
    <div className="card stack">
      <h3>{t('bp.button')}</h3>
      <p className="muted small">{t('bp.buttonHelp')}</p>
      <div className="grid2">
        <fieldset className="stack"><legend className="small">{t('bp.buttonFor')}</legend>
          <label className="row"><input type="radio" name="bp-button-for" checked={!all} onChange={() => setAll(false)} />{t('bp.buttonThis')}</label>
          <label className="row"><input type="radio" name="bp-button-for" checked={all} onChange={() => setAll(true)} />{t('bp.buttonAll')}</label>
        </fieldset>
        <fieldset className="stack"><legend className="small">{t('bp.buttonLang')}</legend>
          <label className="row"><input type="radio" name="bp-button-lang" checked={lang === 'en'} onChange={() => setLang('en')} /><span lang="en">English</span></label>
          <label className="row"><input type="radio" name="bp-button-lang" checked={lang === 'ur'} onChange={() => setLang('ur')} /><span lang="ur">اردو</span></label>
        </fieldset>
      </div>
      <p className="muted small" id="bp-button-try">{t('bp.buttonPreview')}</p>
      <iframe className="bp-button-preview" title={t('bp.button')} aria-describedby="bp-button-try" srcDoc={preview} sandbox="allow-forms allow-popups allow-popups-to-escape-sandbox" />
      <label className="stack">{t('bp.buttonCode')}<textarea className="bp-button-code" readOnly rows={8} dir="ltr" value={html} onFocus={(e) => e.currentTarget.select()} /></label>
      <div className="actions"><CopyButton text={html} label="bp.copyCode" done="bp.copiedCode" /></div>
    </div>
  );
}

/** The account guests pay into by transfer: shown to every manager, chosen by Finance (finance.setup). */
function TransferAccount({ pid, chosen, onChanged }: { pid: string; chosen: Settings['transferAccount']; onChanged: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const finance = can('finance.setup');
  const list = useLive<Choices>(finance ? `/v1/properties/${pid}/booking-page/transfer-account` : null, 300_000);
  const { busy, problem, run } = useAction(); const [saved, setSaved] = useState(false);
  const choose = async (id: string) => {
    setSaved(false);
    if (await run(async () => { await api('PUT', `/v1/properties/${pid}/booking-page/transfer-account`, { paymentAccountId: id || null }); return true; })) { setSaved(true); list.reload(); onChanged(); }
  };
  return (
    <div className="card stack">
      <h3>{t('bp.account')}</h3>
      {chosen ? <p>{chosen.bank} · {chosen.title} · <span dir="ltr">••{chosen.last4}</span></p> : <p className="small">{t('bp.accountNone')}</p>}
      {!finance ? <p className="muted small">{t('bp.accountWho')}</p> : list.data && (list.data.choices.length === 0 ? <p className="muted small">{t('bp.accountNoChoices')} <Link to="/admin?tab=accounts">{t('nav.accounts')}</Link></p> : (
        <label>{t('bp.accountPick')}
          <select disabled={busy} value={chosen?.id ?? ''} onChange={(e) => void choose(e.target.value)}>
            <option value="">{t('bp.accountNoChoice')}</option>
            {list.data.choices.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.title}{a.last4 ? ` · ••${a.last4}` : ''}</option>)}
          </select>
        </label>))}
      {saved && <span className="muted small" role="status">{t('bp.accountSaved')}</span>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>
  );
}

/** The QR code of the page's address, drawn square by square; the library that works it out is loaded only when this is shown. */
function QrCode({ text, label }: { text: string; label: string }) {
  const [cells, setCells] = useState<boolean[][] | null>(null);
  useEffect(() => {
    let live = true;
    void import('qrcode-generator').then((m) => {
      const q = m.default(0, 'M'); q.addData(text); q.make(); const n = q.getModuleCount();
      if (live) setCells(Array.from({ length: n }, (_, r) => Array.from({ length: n }, (_, c) => q.isDark(r, c))));
    });
    return () => { live = false; };
  }, [text]);
  if (!cells) return <div className="qr" aria-hidden="true" />;
  const quiet = 4; const size = cells.length + quiet * 2;
  const d = cells.flatMap((row, r) => row.map((on, c) => (on ? `M${c + quiet} ${r + quiet}h1v1h-1z` : ''))).join('');
  return <svg className="qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges"><rect width={size} height={size} fill="#fff" /><path d={d} fill="#000" /></svg>;
}

/** The card's line, printed in both languages whatever the screen's language. The Urdu wants checking by a native speaker. */
const CARD = { en: 'Book your next stay with us online', ur: 'اپنا اگلا قیام ہمارے ساتھ آن لائن بک کریں' };

/**
 * How the page is doing over the last days (step 9, the pilot: docs/booking-page-pilot.md): visitors who searched, bookings and how many of
 * them are confirmed for every 100 visitors, holds that ran out, bank transfers that lapsed and call-back requests, then each day. The guide under Help says what to look for.
 */
function PageFigures({ pid, timeZone }: { pid: string; timeZone: string }) {
  const { t, locale } = useT();
  const [days, setDays] = useState(14);
  const { from, to } = lastDays(days, timeZone);
  const f = useLive<Figures>(`/v1/properties/${pid}/booking-page/days?from=${from}&to=${to}`, 300_000);
  const x = f.data?.totals;
  return (
    <div className="card stack">
      <div className="row between">
        <h3 id="h-bpfig">{t('bp.fig')}</h3>
        <select aria-label={t('bp.figPeriod')} value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {[7, 14, 30].map((n) => <option key={n} value={n}>{t('bp.figLast', { n })}</option>)}
        </select>
      </div>
      <p className="muted small">{t('bp.figHelp')}</p>
      {!x ? <Waiting on={f} rows={2} /> : (<>
        <div className="kpis" role="group" aria-labelledby="h-bpfig">
          <div className="kpi static"><strong dir="ltr">{x.visitors}</strong><span>{t('bp.fig.visitors')}</span><span className="muted small">{t('bp.fig.searches', { n: x.searches })}</span></div>
          <div className="kpi static"><strong dir="ltr">{x.booked}</strong><span>{t('bp.fig.booked')}</span><span className="muted small">{t('bp.fig.perVisitor', { n: x.confirmed, p: share(x.conversionPct) })}</span></div>
          <div className={`kpi static${(x.ranOutPct ?? 0) >= 50 ? ' warn' : ''}`}><strong dir="ltr">{share(x.ranOutPct)}</strong><span>{t('bp.fig.ranOut')}</span><span className="muted small">{t('bp.fig.ofHolds', { n: x.ranOut, m: x.holds })}</span></div>
          <div className={`kpi static${x.transfers.lapsed > 0 ? ' warn' : ''}`}><strong dir="ltr">{x.transfers.lapsed}</strong><span>{t('bp.fig.transfers')}</span><span className="muted small">{t('bp.fig.transferLine', { paid: x.transfers.paid, waiting: x.transfers.waiting })}</span></div>
          <Link className={`kpi${x.callBacksWaiting > 0 ? ' warn' : ''}`} to="/reservations?tab=callbacks"><strong dir="ltr">{x.callBacks}</strong><span>{t('bp.fig.callBacks')}</span><span className="muted small">{t('bp.fig.toCall', { n: x.callBacksWaiting })}</span></Link>
        </div>
        <details>
          <summary>{t('bp.fig.byDay')}</summary>
          <div className="tablewrap"><table className="nighttable small">
            <thead><tr>{(['bp.fig.day', 'bp.fig.v', 'bp.fig.s', 'bp.fig.none', 'bp.fig.h', 'bp.fig.b', 'bp.fig.r', 'bp.fig.w', 'bp.fig.c', 'bp.fig.l'] as Key[]).map((k) => <th key={k} scope="col">{t(k)}</th>)}</tr></thead>
            <tbody>{[...f.data!.items].reverse().map((d) => (
              <tr key={d.day}><th scope="row" dir="ltr">{shortDate(d.day, locale)}</th>{[d.visitors, d.searches, d.soldOut, d.holds, d.booked, d.ranOut, d.wentBack, d.callBacks, d.transfers.lapsed].map((v, i) => <td key={i} className="num" dir="ltr">{v}</td>)}</tr>))}
            </tbody>
          </table></div>
        </details>
      </>)}
    </div>
  );
}

/** The emails guests did not get, so someone can tell them another way; and, while email is off for the whole system, that guests get none. */
function Unsent({ on, rows }: { on: boolean; rows: Unsent[] }) {
  const { t, locale } = useT(); const { property } = useAuth();
  if (on && !rows.length) return null;
  return (
    <div className="card stack">
      <h3>{t('bp.unsent')}</h3>
      {!on && <p className="small" role="note">{t('bp.emailOff')}</p>}
      {rows.length > 0 && <>
        <p className="muted small">{t('bp.unsentHelp')}</p>
        <ul className="plain">{rows.map((x) => (
          <li key={x.id} className="row between small">
            <span className="stack">
              <span><Link to={bookingLink(x.reservationId)}><span dir="ltr">{x.confirmationNo}</span></Link> · {x.guest} · {t(`bp.mail.${x.kind}` as Key)}</span>
              <span className="muted">{x.why ? t(`bp.why.${x.why}` as Key) : <span dir="ltr">{x.reason}</span>}</span>
            </span>
            <span className="muted">{dateTime(x.at, locale, property!.timezone)}</span>
          </li>))}</ul>
      </>}
    </div>
  );
}

/** The card for the reception desk: the hotel's name, the QR code, a line in English and in Urdu, and the address. Printing shows only the card. */
function ReceptionCard({ url, name }: { url: string; name: string }) {
  const { t } = useT();
  const print = () => {
    const done = () => { document.body.classList.remove('printing-card'); window.removeEventListener('afterprint', done); };
    document.body.classList.add('printing-card'); window.addEventListener('afterprint', done); window.print();
  };
  const card = (
    <div className="qr-card">
      <p className="qr-card-name">{name}</p>
      <QrCode text={url} label={t('bp.qr', { address: url })} />
      <p lang="en" dir="ltr">{CARD.en}</p>
      <p lang="ur" dir="rtl">{CARD.ur}</p>
      <p className="qr-card-url" dir="ltr">{url.replace(/^https?:\/\//, '')}</p>
    </div>
  );
  return (
    <div className="stack">
      {card}
      <p className="muted small">{t('bp.qrHelp')}</p>
      <div className="actions"><button onClick={print}><Icon name="print" size={18} /> {t('bp.print')}</button></div>
      {/* the copy that prints: straight under <body>, so printing can leave out the whole app and print one page with the card alone */}
      {createPortal(<div className="qr-print">{card}</div>, document.body)}
    </div>
  );
}

/** The page as guests see it, on a phone or a computer, scaled to fit. It reloads after each save. */
function Preview({ src, version }: { src: string; version: number }) {
  const { t } = useT();
  const [device, setDevice] = useState<'phone' | 'computer'>('phone'); const [n, setN] = useState(0);
  const box = useRef<HTMLDivElement>(null); const [width, setWidth] = useState(800);
  useEffect(() => {
    const el = box.current; if (!el) return;
    const o = new ResizeObserver(([e]) => { if (e) setWidth(e.contentRect.width); }); o.observe(el);
    return () => o.disconnect();
  }, []);
  const size = device === 'phone' ? { w: 390, h: 760 } : { w: 1280, h: 800 };
  const scale = Math.min(1, width / size.w);
  return (
    <div className="card stack">
      <h3>{t('bp.preview')}</h3>
      <p className="muted small">{t('bp.previewHelp')}</p>
      <div className="row between">
        <div className="chips" role="group" aria-label={t('bp.preview')}>{(['phone', 'computer'] as const).map((x) => (
          <button key={x} className={`chip${device === x ? ' on' : ''}`} aria-pressed={device === x} onClick={() => setDevice(x)}>{t(x === 'phone' ? 'bp.phone' : 'bp.computer')}</button>))}</div>
        <button onClick={() => setN(n + 1)}>{t('bp.reload')}</button>
      </div>
      <div ref={box} className="bp-frame-box">
        <div dir="ltr" className="bp-frame-fit" style={{ width: size.w * scale, height: size.h * scale }}>
          <iframe key={`${device}:${version}:${n}`} src={src} title={t('bp.previewOf', { device: t(device === 'phone' ? 'bp.phone' : 'bp.computer') })}
            width={size.w} height={size.h} style={{ transform: `scale(${scale})` }} className="bp-frame" />
        </div>
      </div>
    </div>
  );
}

/** A whole booking made and undone on the server; each step said, with how long it took and, if it stopped, why. */
function TrialBox({ pid, payAtHotel, bankTransfer, locale, timeZone }: { pid: string; payAtHotel: boolean; bankTransfer: boolean; locale: Locale; timeZone: string }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ arrival: '', nights: '1', adults: '1', pay: '' as '' | 'AT_HOTEL' | 'TRANSFER' });
  const [r, setR] = useState<Trial | null>(null);
  const go = async () => {
    setR(null);
    const x = await run(() => api<Trial>('POST', `/v1/properties/${pid}/booking-page/trial`, { ...(f.arrival ? { arrival: f.arrival } : {}), nights: Number(f.nights) || 1, adults: Number(f.adults) || 1, ...(f.pay ? { pay: f.pay } : {}) }));
    if (x) setR(x);
  };
  const ok = !!r && r.steps.every((s) => s.ok) && r.steps.length === 5;
  const amount = (a: string, cur?: string) => money(a, cur);
  return (
    <div className="card stack">
      <h3>{t('bp.trial')}</h3>
      <p className="muted small">{t('bp.trialHelp')}</p>
      <div className="grid2">
        <label>{t('bp.trialArrival')}<input type="date" dir="ltr" value={f.arrival} onChange={(e) => setF({ ...f, arrival: e.target.value })} /><span className="muted small">{t('bp.trialArrivalHelp')}</span></label>
        <label>{t('bp.trialPay')}
          <select value={f.pay} onChange={(e) => setF({ ...f, pay: e.target.value as typeof f.pay })}>
            <option value="">{t('bp.trialPayAuto')}</option>
            {payAtHotel && <option value="AT_HOTEL">{t('bp.payAtHotel')}</option>}
            {bankTransfer && <option value="TRANSFER">{t('bp.bankTransfer')}</option>}
          </select>
        </label>
        <label>{t('bp.trialNights')}<input type="number" min={1} max={30} dir="ltr" value={f.nights} onChange={(e) => setF({ ...f, nights: e.target.value })} /></label>
        <label>{t('bp.trialAdults')}<input type="number" min={1} max={10} dir="ltr" value={f.adults} onChange={(e) => setF({ ...f, adults: e.target.value })} /></label>
      </div>
      <div className="actions"><button className="primary" disabled={busy} onClick={() => void go()}>{t('bp.trialRun')}</button></div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {r && (
        <div className="stack" role="status">
          <p><strong>{t(ok ? 'bp.trialOk' : 'bp.trialFailed')}</strong></p>
          <ol className="plain">{r.steps.map((s) => (
            <li key={s.step} className="row between small">
              <span className="row"><Icon name={s.ok ? 'check' : 'x'} size={18} /><span>{t(`bp.step.${s.step}` as Key)}{s.message ? <span className="muted"> — {s.message}</span> : null}</span></span>
              <span className="muted" dir="ltr">{t('bp.ms', { n: s.ms })}</span>
            </li>))}</ol>
          {r.stay && <p className="small">{t('bp.trialStay', { roomType: r.stay.roomType, price: r.stay.price, arrival: shortDate(r.stay.arrival, locale), departure: shortDate(r.stay.departure, locale), adults: r.stay.adults, total: r.stay.total ? amount(r.stay.total, r.stay.currency) : '—' })}</p>}
          {r.booked && <p className="small">{t('bp.trialBooked', { no: r.booked.confirmationNo, status: t(`bp.status.${r.booked.status}` as Key), pay: t(`bp.paid.${r.booked.pay}` as Key) })}</p>}
          {r.booked?.advance && <p className="small">{t('bp.trialAdvance', { amount: amount(r.booked.advance.amount, r.stay?.currency), by: r.booked.advance.payBy ? deadlineText(r.booked.advance.payBy, locale, timeZone) : '—' })}</p>}
        </div>)}
    </div>
  );
}
