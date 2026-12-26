import { useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { GIcon } from './guest/icons.js';
import { Section } from './guest/kit.js';

export interface PreGuestView { fullName: string; ageGroup: 'ADULT' | 'CHILD'; nationality: string | null; idType: string | null; idMasked: string | null; idExpiry: string | null; relationship: string | null }
export interface PreState {
  canSend: boolean; checkedIn: boolean; maxGuests: number; maxFiles: number;
  sent: { at: string; agreedAt?: string | null; guests: PreGuestView[]; arrivalTime: string | null; purposeOfVisit: string | null; note: string | null } | null;
  files: Array<{ id: string; guestIndex: number | null; side: 'FRONT' | 'BACK' | 'PAGE' | 'OTHER'; kind: 'IMAGE' | 'PDF' }>;
}
interface Row { fullName: string; ageGroup: 'ADULT' | 'CHILD'; nationality: string; idType: string; idNumber: string; keepId: boolean; idMasked: string | null; relationship: string }

const ID_TYPES = ['CNIC', 'NICOP', 'PASSPORT', 'DRIVING_LICENSE', 'OTHER'] as const;
/** The same wording the desk's purpose field uses, so what the guest picks prints as is on the registration card. */
const PURPOSES: Array<[string, Key]> = [['Leisure', 'rc.p.leisure'], ['Business', 'rc.p.business'], ['Family visit', 'rc.p.family'], ['Medical', 'rc.p.medical'], ['Event / wedding', 'rc.p.event'], ['Transit', 'rc.p.transit'], ['Other', 'rc.p.other']];
/** ISO 3166 country codes; names come from the browser in the guest's language. Pakistan first. */
const COUNTRIES = 'PK AE AF AL AM AO AR AT AU AZ BA BD BE BG BH BN BR BY CA CH CL CN CO CY CZ DE DK DZ EE EG ES ET FI FR GB GE GH GR HK HR HU ID IE IL IN IQ IR IS IT JO JP KE KG KR KW KZ LB LK LT LU LV LY MA MM MT MU MV MX MY NG NL NO NP NZ OM PE PH PL PS PT QA RO RS RU SA SD SE SG SI SK SO SY TH TJ TM TN TR TW TZ UA UG US UZ VN YE ZA ZW'.split(' ');
const errText = (t: (k: Key) => string, e: unknown) => {
  if (!(e instanceof ApiError)) return t('err.generic');
  if (['ID_INVALID', 'ID_NOT_KEPT', 'TOO_MANY_GUESTS'].includes(e.code) && e.message) return e.message;          // the server names the person and what is wrong
  const k = `err.${e.code}` as Key; const own = t(k);
  return own !== k ? own : (e.message || t('err.generic'));
};

/** Before arriving, the guest says who is coming and sends their ID details (and, if they like, photos of the cards), so check-in at the desk is quick. */
export function PreCheckinBlock({ token, pre, guestName, onChange, onReadRules }: { token: string; pre: PreState; guestName: string; onChange: (p: PreState) => void; onReadRules?: () => void }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  if (pre.checkedIn || (!pre.canSend && !pre.sent)) return null;
  return (
    <Section id="bk-pre" icon="id" title={t('gp.pre.title')} lead={pre.sent ? undefined : t('gk.preLead')} noprint>
      {editing && pre.canSend
        ? <PreForm token={token} pre={pre} guestName={guestName} onReadRules={onReadRules} onSaved={(p) => { onChange(p); setEditing(false); }} onCancel={() => setEditing(false)} />
        : pre.sent && <PreSummary token={token} pre={pre} onEdit={pre.canSend ? () => setEditing(true) : undefined} onChange={onChange} />}
      {!editing && !pre.sent && <div className="actions bk-oneline"><button type="button" className="primary" onClick={() => setEditing(true)}><GIcon name="id" size={20} />{t('gk.preStart')}</button></div>}
    </Section>
  );
}

function PreForm({ token, pre, guestName, onSaved, onCancel, onReadRules }: { token: string; pre: PreState; guestName: string; onSaved: (p: PreState) => void; onCancel?: () => void; onReadRules?: () => void }) {
  const { t, locale } = useT();
  const names = useMemo(() => { try { return new Intl.DisplayNames([locale === 'ur' ? 'ur' : 'en'], { type: 'region' }); } catch { return null; } }, [locale]);
  const country = (c: string) => names?.of(c) ?? c;
  const fromSent = (g: PreGuestView): Row => ({ fullName: g.fullName, ageGroup: g.ageGroup, nationality: g.nationality ?? '', idType: g.idType ?? 'CNIC', idNumber: '', keepId: !!g.idMasked, idMasked: g.idMasked, relationship: g.relationship ?? '' });
  const blank = (name = ''): Row => ({ fullName: name, ageGroup: 'ADULT', nationality: 'PK', idType: 'CNIC', idNumber: '', keepId: false, idMasked: null, relationship: '' });
  const [rows, setRows] = useState<Row[]>(() => (pre.sent ? pre.sent.guests.map(fromSent) : [blank(guestName)]));
  const [arrival, setArrival] = useState(pre.sent?.arrivalTime ?? ''); const [purpose, setPurpose] = useState(PURPOSES.some(([v]) => v === pre.sent?.purposeOfVisit) ? pre.sent!.purposeOfVisit! : '');
  const [agree, setAgree] = useState(false); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const set = (k: number, p: Partial<Row>) => setRows((x) => x.map((r, i) => (i === k ? { ...r, ...p } : r)));
  const ready = agree && rows.every((r) => r.fullName.trim().length >= 2) && (rows[0]!.keepId || rows[0]!.idNumber.trim().length >= 5);
  const send = async () => {
    setBusy(true); setErr(null);
    try {
      const guests = rows.map((r, k) => ({ fullName: r.fullName.trim(), ageGroup: k === 0 ? 'ADULT' : r.ageGroup, nationality: r.nationality || null,
        ...(r.keepId ? { keepId: true, idType: r.idType } : r.idNumber.trim() ? { idType: r.idType, idNumber: r.idNumber.trim() } : {}), ...(k > 0 && r.relationship.trim() ? { relationship: r.relationship.trim() } : {}) }));
      onSaved(await api<PreState>('PUT', `/v1/guest/booking/${token}/pre-checkin`, { guests, arrivalTime: arrival || null, purposeOfVisit: purpose || null, agree: true }));
    } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      <p className="muted small">{t('gp.pre.intro')}</p>
      {rows.map((r, k) => (
        <fieldset key={k} className="guestcard stack"><legend>{k === 0 ? t('gp.pre.main') : t('gp.pre.person', { n: k + 1 })}</legend>
          <label>{t('gp.pre.name')}<input value={r.fullName} maxLength={160} autoComplete="name" onChange={(e) => set(k, { fullName: e.target.value })} /></label>
          {k > 0 && <div className="grid2">
            <label>{t('gp.pre.age')}<select value={r.ageGroup} onChange={(e) => set(k, { ageGroup: e.target.value as Row['ageGroup'] })}><option value="ADULT">{t('gp.pre.adult')}</option><option value="CHILD">{t('gp.pre.child')}</option></select></label>
            <label>{t('gp.pre.relationship')}<input value={r.relationship} maxLength={40} placeholder={t('gp.pre.relationshipHint')} onChange={(e) => set(k, { relationship: e.target.value })} /></label>
          </div>}
          <label>{t('gp.pre.nationality')}<select value={r.nationality} onChange={(e) => set(k, { nationality: e.target.value, ...(r.keepId ? {} : { idType: e.target.value && e.target.value !== 'PK' ? 'PASSPORT' : r.idType }) })}>
            <option value="">{t('gp.pre.choose')}</option>{COUNTRIES.map((c) => <option key={c} value={c}>{country(c)}</option>)}</select></label>
          {r.keepId ? (
            <p className="row between wrap"><span>✓ {t(`ci.id.${r.idType}` as Key)} <span dir="ltr">{r.idMasked}</span></span><button type="button" className="link" onClick={() => set(k, { keepId: false, idNumber: '' })}>{t('gp.pre.changeId')}</button></p>
          ) : (
            <div className="grid2">
              <label>{t('gp.pre.idType')}<select value={r.idType} onChange={(e) => set(k, { idType: e.target.value })}>{ID_TYPES.map((x) => <option key={x} value={x}>{t(`ci.id.${x}` as Key)}</option>)}</select></label>
              <label>{t('gp.pre.idNumber')}<input dir="ltr" value={r.idNumber} maxLength={40} autoComplete="off" inputMode={r.idType === 'CNIC' || r.idType === 'NICOP' ? 'numeric' : 'text'}
                placeholder={r.idType === 'CNIC' || r.idType === 'NICOP' ? '35202-1234567-1' : ''} onChange={(e) => set(k, { idNumber: e.target.value })} /></label>
            </div>)}
          {k > 0 && !r.keepId && <p className="muted small">{r.ageGroup === 'CHILD' ? t('gp.pre.childNoId') : t('gp.pre.sharedId')}</p>}
          {k > 0 && <button type="button" className="link" onClick={() => setRows((x) => x.filter((_, i) => i !== k))}>{t('gp.pre.remove')}</button>}
        </fieldset>))}
      {rows.length < pre.maxGuests && <button type="button" onClick={() => setRows((x) => [...x, blank()])}>{t('gp.pre.add')}</button>}
      <div className="grid2">
        <label>{t('gp.pre.arrival')}<input type="time" dir="ltr" value={arrival} onChange={(e) => setArrival(e.target.value)} /></label>
        <label>{t('gp.pre.purpose')}<select value={purpose} onChange={(e) => setPurpose(e.target.value)}>
          <option value="">{t('gp.pre.choose')}</option>{PURPOSES.map(([v, k]) => <option key={v} value={v}>{t(k)}</option>)}</select></label>
      </div>
      <label className="check"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} /> {t('gp.pre.agree')}</label>
      {onReadRules && <button type="button" className="link bk-inline" onClick={onReadRules}>{t('gk.readRules')}</button>}
      <p className="muted small">{t('gp.pre.privacy')}</p>
      {err && <p className="warnbox" role="alert">{err}</p>}
      <div className="actions"><button className="primary" disabled={!ready || busy} onClick={() => void send()}>{busy ? t('common.loading') : t('gp.pre.send')}</button>{onCancel && <button type="button" onClick={onCancel}>{t('common.cancel')}</button>}</div>
    </div>
  );
}

/** What was sent, with ID numbers masked; then the photos of the cards, which are optional. */
function PreSummary({ token, pre, onEdit, onChange }: { token: string; pre: PreState; onEdit?: () => void; onChange: (p: PreState) => void }) {
  const { t } = useT();
  const s = pre.sent!;
  const pick = useRef<HTMLInputElement>(null); const [target, setTarget] = useState<{ guestIndex: number; side: 'FRONT' | 'BACK' } | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const upload = async (files: FileList | null) => {
    const file = files?.[0]; if (!file || !target) return;
    setBusy(true); setErr(null);
    try {
      const fd = new FormData(); fd.append('guestIndex', String(target.guestIndex)); fd.append('side', target.side); fd.append('file', file);      // the details go first, so the server has them when the file arrives
      onChange(await api<PreState>('POST', `/v1/guest/booking/${token}/pre-checkin/files`, fd));
    } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); setTarget(null); }
  };
  const remove = async (id: string) => { setBusy(true); setErr(null); try { onChange(await api<PreState>('DELETE', `/v1/guest/booking/${token}/pre-checkin/files/${id}`)); } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); } };
  const choose = (guestIndex: number, side: 'FRONT' | 'BACK') => { setTarget({ guestIndex, side }); setTimeout(() => pick.current?.click(), 0); };
  return (
    <div className="stack">
      <p className="okbox">{t('gp.pre.sent')}</p>
      <ul className="plain stack">{s.guests.map((g, k) => {
        const mine = pre.files.filter((f) => f.guestIndex === k);
        return (
          <li key={k} className="gb-wifi"><strong>{g.fullName}</strong>
            <span className="muted small">{[g.ageGroup === 'CHILD' ? t('gp.pre.child') : null, g.relationship, g.idType ? `${t(`ci.id.${g.idType}` as Key)} ` : null].filter(Boolean).join(' · ')}{g.idMasked && <span dir="ltr">{g.idMasked}</span>}</span>
            {g.idType && pre.canSend && <span className="row wrap">
              {(['FRONT', 'BACK'] as const).map((side) => { const f = mine.find((x) => x.side === side); return f
                ? <span key={side} className="small">✓ {t(`gp.pre.side.${side}` as Key)} <button className="link" disabled={busy} onClick={() => void remove(f.id)}>{t('gp.pre.remove')}</button></span>
                : <button key={side} type="button" disabled={busy || pre.files.length >= pre.maxFiles} onClick={() => choose(k, side)}>{t(`gp.pre.add.${side}` as Key)}</button>; })}
            </span>}
          </li>);
      })}</ul>
      {s.arrivalTime && <p>{t('gp.pre.arrivingAt', { time: s.arrivalTime })}</p>}
      {pre.canSend && <p className="muted small">{t('gp.pre.photosHint')}</p>}
      <input ref={pick} type="file" hidden accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
      {busy && <p className="muted small" role="status">{t('ps.uploading')}</p>}
      {err && <p className="warnbox" role="alert">{err}</p>}
      {onEdit && <div className="actions"><button type="button" onClick={onEdit}>{t('gp.pre.edit')}</button></div>}
    </div>
  );
}
