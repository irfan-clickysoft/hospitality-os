import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { homeCountry } from '../lib/home.js';
import { navigate } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Banner, Field, SidePanel } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { AddressFields, addressBody, addressForm } from './AddressFields.js';
import { nameIn, useGuestLists } from './GuestExtras.js';

interface Hit { id: string; fullName: string; phone: string | null; email: string | null; vip: boolean; stays?: number }

/** What was searched for, put in the field it belongs to. */
export const fromSearch = (text: string): { fullName: string; phone: string; email: string } => {
  const s = text.trim(); const phone = /^[+(\d][\d\s\-()+.]*$/.test(s), email = s.includes('@');
  return { fullName: phone || email ? '' : s, phone: phone ? s : '', email: email ? s : '' };
};

/** A guest with no booking yet: look for them first, then a name and a phone or e-mail is enough. Afterwards the desk goes on to a booking, to check-in, or is done. */
export function NewGuest({ initial, onOpen, onClose }: { initial: string; onOpen: (id: string) => void; onClose: () => void }) {
  const { t, locale } = useT(); const { can } = useAuth(); const { busy, problem, run, clear } = useAction();
  const [step, setStep] = useState<'find' | 'form' | 'saved'>('find');
  const [q, setQ] = useState(initial); const [hits, setHits] = useState<Hit[] | null>(null);
  const [f, setF] = useState({ fullName: '', phone: '', email: '', nationality: homeCountry(), companyId: '', address: addressForm(null) });
  const [prefs, setPrefs] = useState<Set<string>>(new Set()); const [tried, setTried] = useState(false);
  const [shared, setShared] = useState<Hit[] | null>(null); const [saved, setSaved] = useState<{ id: string; fullName: string; prefsFailed: boolean } | null>(null);
  const companies = useLive<{ items: Array<{ id: string; name: string; status: string }> }>(can('company.view') ? '/v1/companies' : null, 300_000);
  const lists = useGuestLists();
  const text = q.trim();
  useEffect(() => {
    setHits(null); if (text.length < 2) return;
    let dead = false;
    const h = setTimeout(() => void run(() => api<{ items: Hit[] }>('GET', `/v1/guests/search?q=${encodeURIComponent(text)}`)).then((r) => { if (!dead && r) setHits(r.items); }), 300);
    return () => { dead = true; clearTimeout(h); };
  }, [text]);   // eslint-disable-line react-hooks/exhaustive-deps
  const edit = (patch: Partial<typeof f>) => { setF((x) => ({ ...x, ...patch })); setShared(null); clear(); };
  const nameBad = f.fullName.trim().length < 2, contactBad = !f.phone.trim() && !f.email.trim();
  const save = async (allowDuplicate: boolean) => {
    setTried(true); if (nameBad || contactBad) return;
    let others: Hit[] | null = null;
    const made = await run(async () => {
      try {
        return await api<Hit>('POST', '/v1/guests', { fullName: f.fullName.trim(), ...(f.phone.trim() ? { phone: f.phone.trim() } : {}), ...(f.email.trim() ? { email: f.email.trim() } : {}), ...(f.nationality.length === 2 ? { nationality: f.nationality } : {}),
          ...(f.companyId ? { companyId: f.companyId } : {}), ...(addressBody(f.address) ? { address: addressBody(f.address) } : {}), allowDuplicate });
      } catch (e) { if (e instanceof ApiError && e.code === 'DUPLICATE_GUEST') { others = (e.body.candidates as Hit[] | undefined) ?? []; return undefined; } throw e; }
    });
    if (others) { setShared(others); return; }
    if (!made) return;
    // the guest exists from here on: preferences that cannot be saved are told, and never make a second guest
    const prefsFailed = prefs.size > 0 && await api('PUT', `/v1/guests/${made.id}/preferences`, { items: [...prefs].map((optionId) => ({ optionId })) }).then(() => false, () => true);
    setSaved({ id: made.id, fullName: made.fullName, prefsFailed }); setStep('saved');
  };
  const people = (list: Hit[]) => <ul className="plain queue">{list.map((g) => (
    <li key={g.id}><button className="qrow" onClick={() => onOpen(g.id)}><span className="q-main"><strong>{g.fullName}{g.vip && <span className="vip"> ★</span>}</strong><span className="muted small" dir="ltr">{[g.phone, g.email].filter(Boolean).join(' · ')}</span></span>{!!g.stays && <span className="muted small">{t('wi.stays', { n: g.stays })}</span>}</button></li>))}</ul>;
  const options = (lists.data?.preferences ?? []).filter((o) => o.active);
  return (
    <SidePanel title={t('nwg.new')} onClose={onClose}>
      {step === 'find' && (<div className="stack">
        <p className="muted small">{t('nwg.findFirst')}</p>
        <input type="search" autoFocus value={q} placeholder={t('guests.search')} aria-label={t('guests.search')} onChange={(e) => setQ(e.target.value)} />
        <div role="status">{hits && (hits.length ? <p>{t('nwg.onFile')}</p> : <p>{t('nwg.none')}</p>)}</div>
        {hits && hits.length > 0 && people(hits.slice(0, 8))}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!hits} onClick={() => { setF((x) => ({ ...x, ...fromSearch(text) })); clear(); setStep('form'); }}>{t('nwg.add')}</button></div>
      </div>)}
      {step === 'form' && (<form className="stack" onSubmit={(e) => { e.preventDefault(); if (!busy) void save(false); }}>
        <Field label={t('ci.name')} required error={tried && nameBad ? t('ci.e.name') : undefined}>{(p) => <input {...p} autoFocus value={f.fullName} maxLength={160} autoComplete="off" onChange={(e) => edit({ fullName: e.target.value })} />}</Field>
        <Field label={t('ci.phone')} error={tried && contactBad ? t('nwg.phoneOrEmail') : undefined}>{(p) => <input {...p} type="tel" dir="ltr" value={f.phone} autoComplete="off" onChange={(e) => edit({ phone: e.target.value })} />}</Field>
        <Field label={t('gp.email')} hint={tried && contactBad ? undefined : t('nwg.phoneOrEmail')}>{(p) => <input {...p} type="email" dir="ltr" value={f.email} autoComplete="off" onChange={(e) => edit({ email: e.target.value })} />}</Field>
        <Field label={t('ci.nationality')}>{(p) => <input {...p} dir="ltr" value={f.nationality} maxLength={2} autoComplete="off" onChange={(e) => edit({ nationality: e.target.value.toUpperCase() })} />}</Field>
        <details><summary>{t('nwg.more')}</summary><div className="stack">
          <AddressFields value={f.address} onChange={(a) => edit({ address: { ...f.address, ...a } })} />
          {companies.data && <Field label={t('gp.company')} hint={t('gp.companyHint')}>{(p) => <select {...p} value={f.companyId} onChange={(e) => edit({ companyId: e.target.value })}><option value="">{t('gp.noCompany')}</option>{companies.data!.items.filter((c) => c.status !== 'ARCHIVED').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>}</Field>}
          {options.length > 0 && <fieldset className="stack"><legend>{t('gx.prefs')}</legend>{[...new Set(options.map((o) => o.category))].map((c) => (
            <div key={c}><strong className="small">{t(`gx.c.${c}` as Key)}</strong><div className="row wrap">{options.filter((o) => o.category === c).map((o) => <label key={o.id} className="check"><input type="checkbox" checked={prefs.has(o.id)} onChange={(e) => setPrefs((s) => { const n = new Set(s); if (e.target.checked) n.add(o.id); else n.delete(o.id); return n; })} /> {nameIn(o, locale)}</label>)}</div></div>))}</fieldset>}
        </div></details>
        {shared && <Banner level="ACTION" title={t('nwg.sharedTitle')}><div className="stack"><p>{t('nwg.sharedText')}</p>{people(shared)}<button type="button" disabled={busy} onClick={() => void save(true)}>{t('nwg.different')}</button></div></Banner>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {!shared && <div className="actions"><button className="primary" disabled={busy}>{busy ? t('nwg.saving') : t('nwg.save')}</button><button type="button" onClick={() => { setShared(null); clear(); setStep('find'); }}>{t('common.back')}</button></div>}
      </form>)}
      {step === 'saved' && saved && (<div className="stack">
        <p className="ok big" role="status">✓ {t('nwg.saved', { name: saved.fullName })}</p>
        {saved.prefsFailed && <p className="warnbox small">{t('nwg.prefsFailed')}</p>}
        <p>{t('nwg.next')}</p>
        <div className="actions">
          {can('reservation.create') && <button className="primary" onClick={() => navigate(`/reservations?tab=bookings&new=1&guest=${saved.id}`)}>{t('nwg.reserve')}</button>}
          {can('reservation.create') && can('frontdesk.check_in') && <button onClick={() => navigate(`/reservations?tab=bookings&new=walkin&guest=${saved.id}`)}>{t('nwg.checkIn')}</button>}
          <button onClick={() => onOpen(saved.id)}>{t('nwg.openProfile')}</button>
          <button onClick={onClose}>{t('nwg.done')}</button>
        </div>
      </div>)}
    </SidePanel>
  );
}
