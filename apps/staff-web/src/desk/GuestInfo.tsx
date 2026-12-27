import { useRef, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { rulesFromText, type HouseRule } from '../lib/house-rules.js';
import { canShowMap, mapEmbedUrl, mapLink } from '../lib/maps.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Field, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { SaveRow } from '../ui/SaveRow.js';
import { badRule, RulesEditor } from './RulesEditor.js';
import { Waiting } from '../ui/Waiting.js';

interface Wifi { label: string; network: string; password: string }
interface Info { wifi: Wifi[]; whatsapp: string | null; mealTimes: string | null; houseRules: string | null; parking: string | null; goodToKnow: string | null; departure?: string | null; departureEmail?: boolean; askPreferences?: boolean; selfCheckIn?: boolean; selfCheckOut?: boolean;
  rules: HouseRule[]; terms: string | null; version: number; houseRulesFile: { pdf: boolean } | null; page: { photos: boolean; areas: boolean; roomTypesWithoutPhotos: string[] };
  alsoShown: { name: string; city: string | null; phone: string | null; landline: string | null; address: string | null; terms: boolean; mapsUrl: string | null; checkInTime: string; checkOutTime: string } }

/** What this branch tells its guests on their booking page: Wi-Fi (shown once they have checked in), WhatsApp, meal times, parking, house rules and terms. */
export function GuestInfo() {
  const { property } = useAuth();
  const info = useLive<Info>(`/v1/properties/${property!.id}/guest-info`, 300_000);
  if (!info.data) return <Waiting on={info} />;
  return <Form key={property!.id} pid={property!.id} start={info.data} onSaved={info.reload} />;
}

function Form({ pid, start, onSaved }: { pid: string; start: Info; onSaved: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const mine = can('property.guest_info');
  const [f, setF] = useState({ wifi: start.wifi, whatsapp: start.whatsapp ?? '', mealTimes: start.mealTimes ?? '', parking: start.parking ?? '', goodToKnow: start.goodToKnow ?? '', departure: start.departure ?? '', departureEmail: !!start.departureEmail, askPreferences: !!start.askPreferences, selfCheckIn: !!start.selfCheckIn, selfCheckOut: !!start.selfCheckOut,
    rules: start.rules.length ? start.rules : rulesFromText(start.houseRules ?? ''), terms: start.terms ?? '' }); const [kept, setKept] = useState(f); const [termsKept, setTermsKept] = useState(start.terms ?? '');
  const [saved, setSaved] = useState(false); const [show, setShow] = useState<Record<number, boolean>>({});
  const { busy, problem, run } = useAction();
  const edit = (p: Partial<typeof f>) => { setSaved(false); setF((x) => ({ ...x, ...p })); };
  const setWifi = (k: number, p: Partial<Wifi>) => edit({ wifi: f.wifi.map((w, i) => (i === k ? { ...w, ...p } : w)) });
  const mayTerms = can('property.manage'); const unsaved = f !== kept;
  const ok = f.wifi.every((w) => w.network.trim().length > 0) && !badRule(f.rules);
  const save = async () => {
    const body = { wifi: f.wifi.map((w) => ({ label: w.label.trim(), network: w.network.trim(), password: w.password.trim() })), whatsapp: f.whatsapp.trim() || null,
      mealTimes: f.mealTimes.trim() || null, parking: f.parking.trim() || null, goodToKnow: f.goodToKnow.trim() || null,
      departure: f.departure.trim() || null, departureEmail: f.departureEmail, askPreferences: f.askPreferences, selfCheckIn: f.selfCheckIn, selfCheckOut: f.selfCheckOut,
      rules: f.rules.map((r) => ({ ...r, title: r.title.trim(), text: r.text.trim() })) };
    const done = await run(async () => {
      if (mayTerms && f.terms.trim() !== termsKept.trim()) { const now = await api<Info>('GET', `/v1/properties/${pid}/guest-info`); if ((now.terms ?? '').trim() !== termsKept.trim()) throw new ApiError(409, 'VERSION_CONFLICT', ''); /* changed by a colleague since this page was opened */
        await api('PATCH', `/v1/properties/${pid}`, { terms: f.terms.trim() || null, version: now.version }); setTermsKept(f.terms); }
      return api('PUT', `/v1/properties/${pid}/guest-info`, body);
    });
    if (done) { setKept(f); setSaved(true); onSaved(); }
  };
  const a = start.alsoShown;
  const area = (k: 'mealTimes' | 'parking' | 'goodToKnow' | 'departure', rows: number, max: number) => (
    <Field label={t(`gi.${k}`)} hint={t(`gi.${k}.hint`)}>{(p) => <textarea {...p} rows={rows} maxLength={max} value={f[k]} disabled={!mine} onChange={(e) => edit({ [k]: e.target.value })} />}</Field>);
  return (
    <section className="stack">
      <h2>{t('gi.title')} · {property!.name}</h2>
      <p className="muted small">{t('gi.intro')} <Link to="/admin?tab=guesturdu">{t('gu.nav')}</Link></p>
      {!mine && <p className="warnbox">{t('gi.readOnly')}</p>}
      <Missing pid={pid} info={start} f={f} />

      <fieldset id="gi-wifi" className="guestcard stack"><legend>{t('gi.wifi')}</legend>
        <p className="hint">{t('gi.wifiHint')}</p>
        {f.wifi.length === 0 && <p className="muted small">{t('gi.noWifi')}</p>}
        {f.wifi.map((w, k) => (
          <div key={k} className="grid3">
            <label>{t('gi.wifiLabel')}<input value={w.label} maxLength={60} placeholder={t('gi.wifiLabelHint')} disabled={!mine} onChange={(e) => setWifi(k, { label: e.target.value })} /></label>
            <label>{t('gi.wifiNetwork')}<input dir="ltr" value={w.network} maxLength={64} disabled={!mine} onChange={(e) => setWifi(k, { network: e.target.value })} /></label>
            <label>{t('gi.wifiPassword')}<span className="row"><input dir="ltr" type={show[k] ? 'text' : 'password'} autoComplete="off" value={w.password} maxLength={64} disabled={!mine} onChange={(e) => setWifi(k, { password: e.target.value })} />
              <button type="button" className="link" onClick={() => setShow({ ...show, [k]: !show[k] })}>{show[k] ? t('gi.hide') : t('gi.show')}</button>
              {mine && <button type="button" className="link" onClick={() => edit({ wifi: f.wifi.filter((_, i) => i !== k) })}>{t('gi.remove')}</button>}</span></label>
          </div>))}
        {mine && f.wifi.length < 5 && <div className="actions"><button type="button" onClick={() => edit({ wifi: [...f.wifi, { label: '', network: '', password: '' }] })}>{t('gi.addWifi')}</button></div>}
      </fieldset>

      <fieldset id="gi-contact" className="guestcard stack"><legend>{t('gi.contact')}</legend>
        <label>{t('gi.whatsapp')}<input dir="ltr" inputMode="tel" maxLength={40} value={f.whatsapp} placeholder="+92 300 1234567" disabled={!mine} onChange={(e) => edit({ whatsapp: e.target.value })} /></label>
        <p className="muted small">{t('gi.alsoShown', { phone: a.phone ?? '—', landline: a.landline ?? '—', checkIn: a.checkInTime, checkOut: a.checkOutTime })}{!mapLink(a) ? ` ${t('gi.noMap')}` : ''}</p>
      </fieldset>

      <fieldset className="guestcard stack"><legend>{t('gi.map')}</legend>
        {canShowMap(a) ? <><p className="hint">{t('gi.mapHint')}</p>
          <iframe src={mapEmbedUrl(a, locale)} title={t('gk.mapOf', { place: a.name })} loading="lazy" referrerPolicy="no-referrer" style={{ border: 0, inlineSize: '100%', blockSize: 240, borderRadius: 12 }} />
          <p><a href={mapLink(a)!} target="_blank" rel="noreferrer">{t('gp.openMap')}</a></p></> : <p className="muted small">{t('gi.mapNone')}</p>}
      </fieldset>

      <fieldset id="gi-during" className="guestcard stack"><legend>{t('gi.during')}</legend>
        {area('mealTimes', 2, 600)}
        {area('parking', 2, 600)}
        {area('goodToKnow', 4, 2000)}
      </fieldset>

      {/* Phase 2, D3 slice 1: what the page tells a guest before they leave, and whether it asks them about themselves */}
      <fieldset id="gi-leaving" className="guestcard stack"><legend>{t('gi.leaving')}</legend>
        {area('departure', 4, 2000)}
        <label className="check"><input type="checkbox" checked={f.departureEmail} disabled={!mine} onChange={(e) => edit({ departureEmail: e.target.checked })} /> {t('gi.departureEmail')}</label>
        <p className="hint">{t('gi.departureEmail.hint')}</p>
      </fieldset>
      <fieldset id="gi-asking" className="guestcard stack"><legend>{t('gi.asking')}</legend>
        <label className="check"><input type="checkbox" checked={f.askPreferences} disabled={!mine} onChange={(e) => edit({ askPreferences: e.target.checked })} /> {t('gi.askPreferences')}</label>
        <p className="hint">{t('gi.askPreferences.hint')}</p>
      </fieldset>
      {/* Phase 2, D3 slice 2: guests check themselves in and out on the booking page */}
      <fieldset id="gi-self" className="guestcard stack"><legend>{t('gi.self')}</legend>
        <label className="check"><input type="checkbox" checked={f.selfCheckIn} disabled={!mine} onChange={(e) => edit({ selfCheckIn: e.target.checked })} /> {t('gi.selfCheckIn')}</label>
        <p className="hint">{t('gi.selfCheckIn.hint')}</p>
        <label className="check"><input type="checkbox" checked={f.selfCheckOut} disabled={!mine} onChange={(e) => edit({ selfCheckOut: e.target.checked })} /> {t('gi.selfCheckOut')}</label>
        <p className="hint">{t('gi.selfCheckOut.hint')}</p>
      </fieldset>

      <fieldset id="gi-rules" className="guestcard stack"><legend>{t('gi.houseRules')}</legend>
        <RulesEditor rules={f.rules} mine={mine} onChange={(rules) => edit({ rules })} />
        <RulesFile pid={pid} file={start.houseRulesFile} mine={mine} onSaved={onSaved} />
      </fieldset>

      <fieldset id="gi-terms" className="guestcard stack"><legend>{t('ps.terms')}</legend>
        <Field label={t('gi.termsOf', { name: property!.name })} hint={t(mayTerms ? 'gi.termsHint' : 'gi.termsReadOnly')}>{(p) => <textarea {...p} rows={12} maxLength={20000} value={f.terms} disabled={!mine || !mayTerms} onChange={(e) => edit({ terms: e.target.value })} />}</Field>
      </fieldset>

      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {mine && <SaveRow className="savebar" primary label={t('gi.saveAll')} unsaved={unsaved} saved={saved ? t('gi.saved') : null} busy={busy} disabled={!ok} onSave={() => void save()} />}
    </section>
  );
}

/** What a guest of this branch would look for and not find, each with the way to where it is filled in. */
function Missing({ pid, info, f }: { pid: string; info: Info; f: { wifi: Wifi[]; whatsapp: string; mealTimes: string; parking: string; goodToKnow: string; rules: HouseRule[]; terms: string } }) {
  const { t } = useT(); const { can } = useAuth(); const a = info.alsoShown; const n = info.page.roomTypesWithoutPhotos.length;
  const here = ([['gi-rules', 'gi.houseRules', !f.rules.length && !info.houseRulesFile], ['gi-terms', 'ps.terms', !f.terms.trim()], ['gi-wifi', 'gi.wifi', !f.wifi.length], ['gi-contact', 'gi.whatsapp', !f.whatsapp.trim()], ['gi-during', 'gi.mealTimes', !f.mealTimes.trim()], ['gi-during', 'gi.parking', !f.parking.trim()], ['gi-during', 'gi.goodToKnow', !f.goodToKnow.trim()]] as const).filter((x) => x[2]);
  const there = ([['details', t('doc.phone'), !a.phone], ['details', t('doc.address'), !a.address], ['details', t('gi.map'), !canShowMap(a)], ['areas', t('gi.m.photos'), !info.page.photos], ['areas', t('ps.features'), !info.page.areas], ['rooms', t('gi.m.rooms', { n }), n > 0]] as const).filter((x) => x[2]);
  if (!here.length && !there.length) return <p className="okbox"><StatusBadge tone="ok" icon="check">{t('gi.m.none')}</StatusBadge></p>;
  const go = (id: string) => { const el = document.getElementById(id); el?.scrollIntoView({ block: 'start' }); el?.querySelector<HTMLElement>('input, textarea, button')?.focus({ preventScroll: true }); };
  return <section className="card inner stack" aria-labelledby="gi-m"><strong id="gi-m">{t('gi.m.title')}</strong>
    <div className="chips wrap">{here.map(([id, k]) => <button key={k} type="button" className="chip" onClick={() => go(id)}>{t(k)}</button>)}
      {there.map(([part, words]) => (can('property.manage') ? <Link key={words} className="chip" to={`/admin?tab=properties&p=${pid}${part === 'details' ? '' : `&part=${part}`}`}>{words}</Link> : <span key={words} className="chip">{words}</span>))}</div></section>;
}

/** The house rules as a designed sheet or a document. Guests see a picture on their page, and open a PDF from it. */
function RulesFile({ pid, file, mine, onSaved }: { pid: string; file: { pdf: boolean } | null; mine: boolean; onSaved: () => void }) {
  const { t } = useT(); const pick = useRef<HTMLInputElement>(null); const [shown, setShown] = useState(0); const { busy, problem, run } = useAction(); const url = `/v1/properties/${pid}/guest-info/house-rules`;
  const send = async (files: FileList | null) => { const f = files?.[0]; if (!f) return; const fd = new FormData(); fd.append('file', f); if (await run(() => api('POST', url, fd))) { setShown((n) => n + 1); onSaved(); } };
  const drop = async () => { if (await run(() => api('DELETE', url))) onSaved(); };
  if (!mine && !file) return null;
  return (
    <div className="stack" role="group" aria-label={t('gi.rulesFile')}><strong>{t('gi.rulesFile')}</strong>
      <p className="hint">{t('gi.rulesFileHint')}</p>
      {file && !file.pdf && <img className="rule-sheet" src={`${url}?v=${shown}`} alt={t('gi.rulesFile')} />}
      <div className="row">
        {file ? <a href={url} target="_blank" rel="noreferrer">{t(file.pdf ? 'gi.openPdf' : 'gi.openPicture')}</a> : <span className="muted small">{t('gi.noRulesFile')}</span>}
        {mine && <><input ref={pick} type="file" hidden accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => { void send(e.target.files); e.target.value = ''; }} />
          <button type="button" disabled={busy} onClick={() => pick.current?.click()}>{t(file ? 'gi.replaceFile' : 'gi.addFile')}</button>
          {file && <button type="button" className="link" disabled={busy} onClick={() => void drop()}>{t('gi.remove')}</button>}</>}
      </div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>
  );
}
