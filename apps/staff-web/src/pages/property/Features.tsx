import { useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import { useAction } from '../../lib/action.js';
import { useLive } from '../../state.js';
import { Field, InlineConfirm, SidePanel, StatusBadge } from '../../ui/ds.js';
import { Icon } from '../../ui/icons.js';
import { ErrorLine } from '../../ui/kit.js';
import { amenityIcon, GIcon } from '../guest/icons.js';
import { Pictures, type Media } from './Pictures.js';
import { PictureCount } from './RoomPanel.js';
import { Waiting } from '../../ui/Waiting.js';

interface Feature { id: string; name: string; nameUr: string | null; description: string | null; capacity: number | null; hours: string | null; shown: boolean; version: number; media: Media[] }
type Start = Pick<Feature, 'name' | 'nameUr'>;
/** What hotels like these often have, to save typing. The branch changes the words as it likes. */
const COMMON: Array<[string, string]> = [['Meeting room', 'میٹنگ روم'], ['Study corner', 'مطالعے کا گوشہ'], ['Library', 'لائبریری'], ['Lounge', 'لاؤنج'], ['Dining area', 'کھانے کی جگہ'], ['Rooftop', 'چھت'], ['Garden', 'باغیچہ'], ['Prayer area', 'نماز کی جگہ'], ['Parking', 'پارکنگ'], ['Laundry', 'لانڈری'], ['Gym', 'جم']];

/** The branch's own pictures, then its common areas and features. Each branch has its own list: nothing here is shared with another. */
export function FeaturesPart({ id, name }: { id: string; name: string }) {
  const { t, locale } = useT(); const base = `/v1/properties/${id}`;
  const list = useLive<{ items: Feature[] }>(`${base}/features`, 60_000); const { busy, problem, run } = useAction();
  const [open, setOpen] = useState<string | null>(null); const [start, setStart] = useState<Start | null>(null); const [made, setMade] = useState<Feature | null>(null);
  const items = list.data?.items ?? []; const current = items.find((x) => x.id === open) ?? (made && made.id === open ? made : null);
  const has = (en: string) => items.some((x) => x.name.trim().toLowerCase() === en.toLowerCase());
  const up = async (i: number) => { const ids = items.map((x) => x.id); [ids[i - 1], ids[i]] = [ids[i]!, ids[i - 1]!]; if (await run(() => api('PUT', `${base}/features/order`, { ids }))) list.reload(); };
  return (
    <>
      <div className="branchpics"><Pictures base={`${base}/media/branch/${id}`} title={t('ps.branchPics', { name })} hint={t('ps.branchPicsHint')} /></div>
      <section className="block" aria-labelledby="h-feat"><div className="block-head"><h3 id="h-feat">{t('ps.features')}</h3><button className="primary" onClick={() => setStart({ name: '', nameUr: null })}>{t('ps.addFeature')}</button></div>
        <p className="muted small">{t('ps.featuresHint', { name })}</p>
        {!list.data ? <Waiting on={list} rows={2} /> : items.length === 0 ? <p className="muted">{t('ps.noFeatures')}</p> : (
          <ul className="plain queue">{items.map((x, i) => { const cover = x.media.find((m) => m.kind === 'IMAGE'); return (
            <li key={x.id} className="feat-row"><button className="qrow" onClick={() => setOpen(x.id)} aria-haspopup="dialog">
              <span className="feat-pic" aria-hidden="true">{cover ? <img src={`${cover.url}?w=480`} alt="" loading="lazy" /> : <GIcon name={amenityIcon(x.name, 'star')} />}</span>
              <span className="q-main"><strong>{locale === 'ur' && x.nameUr ? x.nameUr : x.name}</strong><span className="muted small">{[x.capacity ? t('ps.upTo', { n: x.capacity }) : null, x.hours, x.description].filter(Boolean).join(' · ')}</span></span>
              <span className="q-badges">{!x.shown && <StatusBadge tone="neutral" icon="x">{t('ps.hidden')}</StatusBadge>}<PictureCount n={x.media.length} /></span><span className="q-next"><Icon name="chevron" size={18} /></span></button>
              {items.length > 1 && <button className="icon" disabled={busy || i === 0} onClick={() => void up(i)} aria-label={t('ps.moveUp', { name: x.name })}><Icon name="arrowUp" size={18} /></button>}</li>); })}</ul>)}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {list.data && COMMON.some(([en]) => !has(en)) && <div><p className="muted small" id="feat-quick">{t('ps.quickAdd')}</p><div className="chips wrap" role="group" aria-labelledby="feat-quick">{COMMON.filter(([en]) => !has(en)).map(([en, ur]) => <button key={en} type="button" className="chip" onClick={() => setStart({ name: en, nameUr: ur })}><Icon name="plus" size={14} /> {locale === 'ur' ? ur : en}</button>)}</div></div>}
      </section>
      {(current || start) && <FeaturePanel key={current?.id ?? 'new'} base={base} branch={name} f={current} start={start} onPictures={list.reload}
        onMade={(x) => { setMade({ ...x, media: [] }); setStart(null); setOpen(x.id); list.reload(); }} onDone={() => { setOpen(null); setStart(null); list.reload(); }} onClose={() => { setOpen(null); setStart(null); }} />}
    </>
  );
}

function FeaturePanel({ base, branch, f, start, onPictures, onMade, onDone, onClose }: { base: string; branch: string; f: Feature | null; start: Start | null; onPictures: () => void; onMade: (x: Feature) => void; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const del = useAction();
  const [v, setV] = useState({ name: f?.name ?? start?.name ?? '', nameUr: f?.nameUr ?? start?.nameUr ?? '', description: f?.description ?? '', capacity: f?.capacity ? String(f.capacity) : '', hours: f?.hours ?? '', shown: f?.shown ?? true });
  const set = (p: Partial<typeof v>) => setV((x) => ({ ...x, ...p })); const cap = v.capacity.trim() ? Number(v.capacity) : null; const badCap = cap !== null && !(Number.isInteger(cap) && cap >= 1 && cap <= 2000);
  const save = async () => {
    const body = { name: v.name.trim(), nameUr: v.nameUr.trim() || null, description: v.description.trim() || null, capacity: cap, hours: v.hours.trim() || null, shown: v.shown };
    if (f) { if (await run(() => api('PATCH', `${base}/features/${f.id}`, { ...body, version: f.version }))) onDone(); return; }
    const made = await run(() => api<Feature>('POST', `${base}/features`, body)); if (made) onMade(made);            // stays open: its pictures come next
  };
  return (
    <SidePanel title={f ? f.name : t('ps.addFeature')} subtitle={t('ps.featureOf', { name: branch })} onClose={onClose}
      footer={<div className="actions"><button className="primary" disabled={busy || v.name.trim().length < 2 || badCap} onClick={() => void save()}>{f ? t('common.save') : t('ps.saveThenPics')}</button><button onClick={onClose}>{f ? t('common.close') : t('common.cancel')}</button></div>}>
      <Field label={t('ps.name')} required>{(p) => <input {...p} data-autofocus maxLength={80} value={v.name} placeholder={t('ps.featureEx')} onChange={(e) => set({ name: e.target.value })} />}</Field>
      <Field label={t('ps.nameUr')} hint={t('ps.nameUrHint')}>{(p) => <input {...p} dir="rtl" lang="ur" maxLength={80} value={v.nameUr} onChange={(e) => set({ nameUr: e.target.value })} />}</Field>
      <Field label={t('ps.desc')}>{(p) => <textarea {...p} rows={3} maxLength={600} value={v.description} placeholder={t('ps.featureDescEx')} onChange={(e) => set({ description: e.target.value })} />}</Field>
      <div className="grid2">
        <Field label={t('ps.capacity')} hint={t('ps.capacityHint')} error={badCap ? t('ps.capacityErr') : undefined}>{(p) => <input {...p} inputMode="numeric" dir="ltr" value={v.capacity} placeholder="10" onChange={(e) => set({ capacity: e.target.value })} />}</Field>
        <Field label={t('ps.hours')}>{(p) => <input {...p} maxLength={80} value={v.hours} placeholder={t('ps.hoursEx')} onChange={(e) => set({ hours: e.target.value })} />}</Field>
      </div>
      <label className="check"><input type="checkbox" checked={v.shown} onChange={(e) => set({ shown: e.target.checked })} /> {t('ps.shown')}</label>
      {f ? <Pictures base={`${base}/media/feature/${f.id}`} hint={t('ps.featureMediaHint')} onChange={onPictures} /> : <p className="muted small">{t('ps.featureMediaLater')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {f && <InlineConfirm trigger={t('ps.removeFeature')} consequence={t('ps.removeFeatureNote', { name: f.name })} confirmLabel={t('ps.removeFeature')} tone="danger" busy={del.busy} error={<ErrorLine code={del.problem?.code} detail={del.problem?.detail} />}
        onConfirm={() => void del.run(() => api('DELETE', `${base}/features/${f.id}`).then(() => true)).then((ok) => { if (ok) onDone(); })} />}
    </SidePanel>
  );
}
