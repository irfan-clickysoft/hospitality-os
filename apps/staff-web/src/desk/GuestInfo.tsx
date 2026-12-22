import { useRef, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { canShowMap, mapEmbedUrl, mapLink } from '../lib/maps.js';
import { useAuth, useLive } from '../state.js';
import { Field } from '../ui/ds.js';
import { ErrorLine, Spinner } from '../ui/kit.js';

interface Wifi { label: string; network: string; password: string }
interface Info { wifi: Wifi[]; whatsapp: string | null; mealTimes: string | null; houseRules: string | null; parking: string | null; goodToKnow: string | null;
  houseRulesFile: { pdf: boolean } | null;
  alsoShown: { name: string; city: string | null; phone: string | null; landline: string | null; address: string | null; terms: boolean; mapsUrl: string | null; checkInTime: string; checkOutTime: string } }

/** What this branch tells its guests on their booking page: Wi-Fi (shown once they have checked in), WhatsApp, meal times, parking, house rules. */
export function GuestInfo() {
  const { property } = useAuth();
  const info = useLive<Info>(`/v1/properties/${property!.id}/guest-info`, 300_000);
  if (!info.data) return <Spinner />;
  return <Form key={property!.id} pid={property!.id} start={info.data} onSaved={info.reload} />;
}

function Form({ pid, start, onSaved }: { pid: string; start: Info; onSaved: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const mine = can('property.guest_info');
  const [f, setF] = useState({ wifi: start.wifi, whatsapp: start.whatsapp ?? '', mealTimes: start.mealTimes ?? '', parking: start.parking ?? '', houseRules: start.houseRules ?? '', goodToKnow: start.goodToKnow ?? '' });
  const [saved, setSaved] = useState(false); const [show, setShow] = useState<Record<number, boolean>>({});
  const { busy, problem, run } = useAction();
  const edit = (p: Partial<typeof f>) => { setSaved(false); setF((x) => ({ ...x, ...p })); };
  const setWifi = (k: number, p: Partial<Wifi>) => edit({ wifi: f.wifi.map((w, i) => (i === k ? { ...w, ...p } : w)) });
  const ok = f.wifi.every((w) => w.network.trim().length > 0);
  const save = async () => {
    const body = { wifi: f.wifi.map((w) => ({ label: w.label.trim(), network: w.network.trim(), password: w.password.trim() })), whatsapp: f.whatsapp.trim() || null,
      mealTimes: f.mealTimes.trim() || null, parking: f.parking.trim() || null, houseRules: f.houseRules.trim() || null, goodToKnow: f.goodToKnow.trim() || null };
    if (await run(() => api('PUT', `/v1/properties/${pid}/guest-info`, body))) { setSaved(true); onSaved(); }
  };
  const a = start.alsoShown;
  const area = (k: 'mealTimes' | 'parking' | 'houseRules' | 'goodToKnow', rows: number, max: number) => (
    <Field label={t(`gi.${k}`)} hint={t(`gi.${k}.hint`)}>{(p) => <textarea {...p} rows={rows} maxLength={max} value={f[k]} disabled={!mine} onChange={(e) => edit({ [k]: e.target.value })} />}</Field>);
  return (
    <section className="stack">
      <h2>{t('gi.title')} · {property!.name}</h2>
      <p className="muted small">{t('gi.intro')}</p>
      {!mine && <p className="warnbox">{t('gi.readOnly')}</p>}

      <fieldset className="guestcard stack"><legend>{t('gi.wifi')}</legend>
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

      <fieldset className="guestcard stack"><legend>{t('gi.contact')}</legend>
        <label>{t('gi.whatsapp')}<input dir="ltr" inputMode="tel" maxLength={40} value={f.whatsapp} placeholder="+92 300 1234567" disabled={!mine} onChange={(e) => edit({ whatsapp: e.target.value })} /></label>
        <p className="muted small">{t('gi.alsoShown', { phone: a.phone ?? '—', landline: a.landline ?? '—', checkIn: a.checkInTime, checkOut: a.checkOutTime })}{!mapLink(a) ? ` ${t('gi.noMap')}` : ''}</p>
      </fieldset>

      <fieldset className="guestcard stack"><legend>{t('gi.map')}</legend>
        {canShowMap(a) ? <><p className="hint">{t('gi.mapHint')}</p>
          <iframe src={mapEmbedUrl(a, locale)} title={t('gk.mapOf', { place: a.name })} loading="lazy" referrerPolicy="no-referrer" style={{ border: 0, inlineSize: '100%', blockSize: 240, borderRadius: 12 }} />
          <p><a href={mapLink(a)!} target="_blank" rel="noreferrer">{t('gp.openMap')}</a></p></> : <p className="muted small">{t('gi.mapNone')}</p>}
      </fieldset>

      <fieldset className="guestcard stack"><legend>{t('gi.during')}</legend>
        {area('mealTimes', 2, 600)}
        {area('parking', 2, 600)}
        {area('goodToKnow', 4, 2000)}
      </fieldset>

      <fieldset className="guestcard stack"><legend>{t('gi.rules')}</legend>
        {area('houseRules', 5, 3000)}
        <RulesFile pid={pid} file={start.houseRulesFile} mine={mine} onSaved={onSaved} />
        {!a.terms && <p className="muted small">{t('gi.noTerms')}</p>}
      </fieldset>

      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {mine && <div className="actions"><button className="primary" disabled={busy || !ok} onClick={() => void save()}>{t('common.save')}</button>{saved && <span className="ok small" role="status">✓ {t('gi.saved')}</span>}</div>}
    </section>
  );
}

/** The house rules as a document, next to the written ones. Guests open it from their booking page. */
function RulesFile({ pid, file, mine, onSaved }: { pid: string; file: { pdf: boolean } | null; mine: boolean; onSaved: () => void }) {
  const { t } = useT(); const pick = useRef<HTMLInputElement>(null); const { busy, problem, run } = useAction(); const url = `/v1/properties/${pid}/guest-info/house-rules`;
  const send = async (files: FileList | null) => { const f = files?.[0]; if (!f) return; const fd = new FormData(); fd.append('file', f); if (await run(() => api('POST', url, fd))) onSaved(); };
  const drop = async () => { if (await run(() => api('DELETE', url))) onSaved(); };
  if (!mine && !file) return null;
  return (
    <div className="stack" role="group" aria-label={t('gi.rulesFile')}><strong>{t('gi.rulesFile')}</strong>
      <p className="hint">{t('gi.rulesFileHint')}</p>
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
