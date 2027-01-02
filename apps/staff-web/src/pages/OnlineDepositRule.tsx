import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useLive } from '../state.js';
import { Field } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { SaveRow } from '../ui/SaveRow.js';
import { useSourceCodes } from '../lib/sources.js';

interface Rule { active: boolean; sources: string[]; email: boolean; remindHours: number | null }
interface Loaded { available: boolean; via: string | null; canEmail: boolean; rule: Rule | null }
const HOURS = [2, 4, 6, 12, 24, 48];
const START: Rule = { active: false, sources: ['PHONE', 'WHATSAPP', 'WEBSITE'], email: true, remindHours: 6 };

/** Asking for unpaid deposits without anyone at the desk doing it. Not there at all while guests of this branch cannot pay online, unless it was on before and may have to be switched off. */
export function OnlineDepositRule({ propertyId }: { propertyId: string }) {
  const d = useLive<Loaded>(`/v1/properties/${propertyId}/online-payments/rule`, 600_000);
  if (!d.data || (!d.data.available && !d.data.rule?.active)) return null;
  return <Form propertyId={propertyId} d={d.data} onSaved={d.reload} />;
}

function Form({ propertyId, d, onSaved }: { propertyId: string; d: Loaded; onSaved: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [r, setR] = useState<Rule>(d.rule ?? START); const [read, setRead] = useState(false); const [saved, setSaved] = useState(false);
  const plain = (x: Rule) => JSON.stringify([x.active, x.active ? [...x.sources].sort() : [], x.active && x.email, x.active ? x.remindHours : null]);
  const [kept, setKept] = useState(r); const set = (p: Partial<Rule>) => { setSaved(false); setR((x) => ({ ...x, ...p })); };
  const had = kept.active ? kept.sources : []; const newOta = r.sources.some((s) => s.startsWith('OTA_') && !had.includes(s));      // the server asks the same
  const direct = useSourceCodes({ drop: ['WALK_IN', 'CORPORATE', 'CRS'], ota: false }), otas = useSourceCodes({ ota: true });
  const box = (s: string) => <label key={s} className="check"><input type="checkbox" checked={r.sources.includes(s)} onChange={(e) => set({ sources: e.target.checked ? [...r.sources, s] : r.sources.filter((x) => x !== s) })} /> {t(`src.${s}` as Key)}</label>;
  const save = async () => { if (await run(() => api('PUT', `/v1/properties/${propertyId}/online-payments/rule`, { ...r, otaTermsRead: newOta && read }))) { setKept(r); setRead(false); setSaved(true); onSaved(); } };
  return (
    <fieldset className="guestcard stack"><legend>{t('odr.title')}</legend>
      <p className="hint">{t('odr.help')}</p>
      {!d.available && <p className="warnbox small">{t('odr.broken')}</p>}
      <label className="check"><input type="checkbox" checked={r.active} onChange={(e) => set({ active: e.target.checked })} /> {t('odr.on')}</label>
      {r.active && <>
        <div className="stack" role="group" aria-label={t('odr.which')}><strong>{t('odr.which')}</strong><div className="ticks">{direct.map(box)}</div></div>
        <div className="stack" role="group" aria-label={t('odr.ota')}><strong>{t('odr.ota')}</strong><p className="hint">{t('odr.otaHelp')}</p><div className="ticks">{otas.map(box)}</div>
          {newOta && <div className="warnbox"><label className="check"><input type="checkbox" checked={read} onChange={(e) => setRead(e.target.checked)} /> {t('odr.otaRead')}</label></div>}</div>
        <div><label className="check"><input type="checkbox" checked={r.email} onChange={(e) => set({ email: e.target.checked })} /> {t('odr.email')}</label>
          <p className="hint">{t(!r.email ? 'odr.noMail' : d.canEmail ? 'odr.emailHelp' : 'odr.mailOff')}</p></div>
        <Field label={t('odr.remind')} hint={t('odr.remindHelp')}>{(p) => (
          <select {...p} value={r.remindHours ?? ''} onChange={(e) => set({ remindHours: e.target.value ? Number(e.target.value) : null })}>
            <option value="">{t('odr.never')}</option>
            {[...new Set([...HOURS, ...(r.remindHours ? [r.remindHours] : [])])].sort((a, b) => a - b).map((h) => <option key={h} value={h}>{t('odr.before', { n: h })}</option>)}
          </select>)}</Field>
        <p className="muted small">{t('odr.who')}</p>
      </>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <SaveRow label={t('odr.save')} unsaved={plain(r) !== plain(kept)} saved={saved ? t('ps.saved') : null} busy={busy} disabled={r.active && (!r.sources.length || (newOta && !read))} onSave={() => void save()} />
    </fieldset>
  );
}
