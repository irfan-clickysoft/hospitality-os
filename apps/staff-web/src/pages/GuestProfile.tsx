import { CompanyOptions, useCompanyNames } from '../desk/CompanyPicker.js';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, NetworkError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAuth, useLive, useWork } from '../state.js';
import { Banner, Field, SaveState, SidePanel, StatusBadge, type SaveStatus } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { AddressFields, addressBody, addressForm, type Address, type AddressForm } from '../desk/AddressFields.js';
import { GuestExtras } from '../desk/GuestExtras.js';
import { GuestLinks } from '../desk/GuestLinks.js';
import { GuestOccasions } from '../desk/GuestOccasions.js';
import { GuestLoyalty } from '../desk/Loyalty.js';

interface Guest { id: string; fullName: string; phone: string | null; email: string | null; nationality: string | null; residency: string; vip: boolean; doNotRent: boolean; notes: string | null; companyId: string | null; designation: string | null; address: Address | null; version: number }
type Form = { phone: string; email: string; notes: string; companyId: string; designation: string; address: AddressForm };
const JOBS = ['Owner', 'Chairman', 'CEO', 'Managing Director', 'CFO', 'COO', 'CTO', 'Director', 'General Manager', 'Manager'];
const formOf = (g: Guest): Form => ({ phone: g.phone ?? '', email: g.email ?? '', notes: g.notes ?? '', companyId: g.companyId ?? '', designation: g.designation ?? '', address: addressForm(g.address) });

/** A guest's record beside the list: contact details and notes, then stays and spending, VIP level, preferences, consent and possible duplicates (A4); saved as you type (saving / saved / could not save / offline / changed by someone else). */
export function GuestProfile({ id, stays, onClose, onOpen }: { id: string; stays: React.ReactNode; onClose: () => void; onOpen?: (id: string) => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const work = useWork();
  const g = useLive<Guest>(`/v1/guests/${id}`, 60_000);
  const editable = can('guest.manage');
  const companies = useCompanyNames();
  const gone = g.data?.companyId && companies && !companies.some((c) => c.id === g.data!.companyId) ? { id: g.data.companyId, name: t('bkc.gone') } : null;      // archived since: kept, not offered
  const [saves, setSaves] = useState(0);      // the rest of the profile shows the designation too: it is read again once a change is saved
  const [f, setF] = useState<Form | null>(null); const [save, setSave] = useState<SaveStatus>({ kind: 'idle' }); const [err, setErr] = useState<string>();
  const version = useRef(0); const dirty = useRef(false); const timer = useRef<number>(); const latest = useRef<Form | null>(null); latest.current = f;
  useEffect(() => { if (g.data && !dirty.current) { setF(formOf(g.data)); version.current = g.data.version; } }, [g.data]);
  const flush = async () => {
    if (!latest.current) return;
    if (!work.online) { setSave({ kind: 'offline' }); return; }
    setSave({ kind: 'saving' }); setErr(undefined);
    const v = latest.current;
    try {
      const out = await api<Guest>('PATCH', `/v1/guests/${id}`, { phone: v.phone.trim() || null, email: v.email.trim() || null, notes: v.notes.trim() || null, companyId: v.companyId || null, address: addressBody(v.address), ...(v.designation.trim().length === 1 ? {} : { designation: v.designation.trim() || null }), version: version.current });
      version.current = out.version; dirty.current = false; setSaves((n) => n + 1); setSave({ kind: 'saved', at: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) });
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'VERSION_CONFLICT' || e.status === 412)) { setSave({ kind: 'conflict' }); return; }
      if (e instanceof ApiError && e.status < 500) { setErr(e.code); setSave({ kind: 'failed' }); return; }
      setSave(e instanceof NetworkError ? { kind: 'offline' } : { kind: 'failed' });
    }
  };
  const edit = (patch: Partial<Form>, now = false) => { setF((x) => (x ? { ...x, ...patch } : x)); dirty.current = true; setSave({ kind: 'saving' }); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => void flush(), now ? 50 : 900); };
  useEffect(() => { if (work.online && save.kind === 'offline' && dirty.current) void flush(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [work.online]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const keepMine = async () => { try { const fresh = await api<Guest>('GET', `/v1/guests/${id}`); version.current = fresh.version; await flush(); } catch { setSave({ kind: 'failed' }); } };

  return (
    <SidePanel title={g.data?.fullName ?? t('common.loading')} subtitle={g.data?.nationality ?? undefined} onClose={onClose}>
      {!g.data || !f ? <Waiting on={g} rows={4} /> : (<>
        <div className="row between"><span>{g.data.doNotRent && <StatusBadge tone="danger" icon="stop">{t('bl.GUEST_FLAGGED')}</StatusBadge>}</span>{editable && <SaveState s={save} onRetry={() => void flush()} />}</div>
        {save.kind === 'conflict' && <Banner level="BLOCKER" title={t('gp.conflictTitle')} action={<span className="actions"><button onClick={() => { dirty.current = false; setSave({ kind: 'idle' }); g.reload(); }}>{t('save.useTheirs')}</button><button className="primary" onClick={() => void keepMine()}>{t('save.keepMine')}</button></span>}>{t('save.conflictText')}</Banner>}
        <Field label={t('ci.phone')}>{(p) => <input {...p} type="tel" dir="ltr" value={f.phone} disabled={!editable} onChange={(e) => edit({ phone: e.target.value })} />}</Field>
        <Field label={t('gp.email')}>{(p) => <input {...p} type="email" dir="ltr" value={f.email} disabled={!editable} onChange={(e) => edit({ email: e.target.value })} />}</Field>
        <AddressFields value={f.address} disabled={!editable} onChange={(a) => edit({ address: { ...f.address, ...a } })} />
        {companies && (companies.length > 0 || gone) && <Field label={t('gp.company')} hint={t('gp.companyHint')}>{(p) => (
          <select {...p} value={f.companyId} disabled={!editable} onChange={(e) => edit({ companyId: e.target.value }, true)}>
            <option value="">{t('gp.noCompany')}</option>
            <CompanyOptions items={companies} current={gone} />
          </select>)}</Field>}
        <Field label={t('gp.designation')}>{(p) => <input {...p} list="gp-jobs" value={f.designation} maxLength={80} disabled={!editable} onChange={(e) => edit({ designation: e.target.value })} />}</Field>
        <datalist id="gp-jobs">{JOBS.map((j) => <option key={j} value={j} />)}</datalist>
        <Field label={t('gp.notes')} hint={t('gp.notesHint')}>{(p) => <textarea {...p} value={f.notes} maxLength={2000} disabled={!editable} onChange={(e) => edit({ notes: e.target.value })} />}</Field>
        <ErrorLine code={err} />
        {!editable && <p className="muted small">{t('perm.readOnly')}</p>}
        {g.data.doNotRent && <p className="muted small">{t('gp.dnrNote')}</p>}
        <GuestLoyalty guestId={id} editable={editable} />
        <GuestExtras id={id} saves={saves} editable={editable} onOpen={onOpen} onChanged={() => { if (!dirty.current) g.reload(); }} />
        <GuestLinks guestId={id} editable={editable} onOpen={onOpen} />
        <GuestOccasions guestId={id} editable={editable} />
        <h3>{t('gp.stays')}</h3>
        {stays}
      </>)}
    </SidePanel>
  );
}
