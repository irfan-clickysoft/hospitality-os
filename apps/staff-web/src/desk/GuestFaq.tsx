import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Faq { id: string; propertyId: string | null; questionEn: string; answerEn: string; questionUr: string | null; answerUr: string | null; tags: string[]; sortOrder: number; active: boolean }
/** Common questions to start from: shown in the screen's language, filled into the English question. */
const STARTERS: Array<{ k: Key; en: string }> = [{ k: 'fq.s.parking', en: 'Is there parking?' }, { k: 'fq.s.wifi', en: 'Is there Wi-Fi?' }, { k: 'fq.s.breakfast', en: 'Is breakfast included?' }, { k: 'fq.s.airport', en: 'Do you offer airport pickup?' },
  { k: 'fq.s.pets', en: 'Are pets allowed?' }, { k: 'fq.s.smoking', en: 'Can I smoke in the room?' }, { k: 'fq.s.pay', en: 'How can I pay?' }, { k: 'fq.s.family', en: 'Can families with children stay?' }];

/** Answers the voice agent reads out for common questions. Written by managers; the agent never makes one up. */
export function GuestFaq() {
  const { t } = useT(); const { properties } = useAuth();
  const list = useLive<{ items: Faq[] }>('/v1/faq', 120_000);
  const [edit, setEdit] = useState<Faq | 'new' | null>(null); const [start, setStart] = useState('');
  if (!list.data) return <Waiting on={list} />;
  const where = (id: string | null) => (id ? properties.find((p) => p.id === id)?.name ?? '?' : t('fq.all'));
  return (
    <section className="stack">
      <h2>{t('fq.title')}</h2>
      <p className="muted small">{t('fq.intro')}</p>
      <div className="actions"><button className="primary" onClick={() => { setStart(''); setEdit('new'); }}>{t('fq.add')}</button></div>
      <div className="chips" role="group" aria-label={t('fq.starters')}>{STARTERS.filter((s) => !list.data!.items.some((x) => x.questionEn === s.en)).map((s) => <button key={s.k} type="button" className="chip" onClick={() => { setStart(s.en); setEdit('new'); }}>+ {t(s.k)}</button>)}</div>
      {list.data.items.length === 0 ? <p className="muted center">{t('fq.none')}</p> : (
        <ul className="plain stack">{list.data.items.map((f) => (
          <li key={f.id} className="card inner stack">
            <div className="row between"><strong>{f.questionEn}</strong><span className="muted small">{where(f.propertyId)}{f.active ? '' : ` · ${t('fq.hidden')}`}</span></div>
            <span>{f.answerEn}</span>
            <div className="actions"><button onClick={() => setEdit(f)}>{t('fq.edit')}</button></div>
          </li>))}</ul>)}
      {edit && <Editor faq={edit === 'new' ? null : edit} start={start} onClose={() => setEdit(null)} onDone={() => { setEdit(null); list.reload(); }} />}
    </section>
  );
}

function Editor({ faq, start, onClose, onDone }: { faq: Faq | null; start: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { properties } = useAuth();
  const [f, setF] = useState({ propertyId: faq?.propertyId ?? '', questionEn: faq?.questionEn ?? start, answerEn: faq?.answerEn ?? '', questionUr: faq?.questionUr ?? '', answerUr: faq?.answerUr ?? '', tags: (faq?.tags ?? []).join(', '), active: faq?.active ?? true });
  const { busy, problem, run } = useAction();
  const ok = f.questionEn.trim().length >= 3 && f.answerEn.trim().length >= 2;
  const body = { propertyId: f.propertyId || null, questionEn: f.questionEn.trim(), answerEn: f.answerEn.trim(), questionUr: f.questionUr.trim() || null, answerUr: f.answerUr.trim() || null, tags: f.tags.split(',').map((x) => x.trim()).filter(Boolean).slice(0, 12), active: f.active, sortOrder: faq?.sortOrder ?? 0 };
  const save = async () => { if (await run(() => (faq ? api('PATCH', `/v1/faq/${faq.id}`, body) : api('POST', '/v1/faq', body)))) onDone(); };
  const remove = async () => { if (faq && window.confirm(t('fq.confirmDelete'))) { if (await run(() => api('DELETE', `/v1/faq/${faq.id}`))) onDone(); } };
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Sheet title={faq ? t('fq.edit') : t('fq.add')} onClose={onClose} wide>
      <div className="stack">
        <label>{t('fq.where')}<select value={f.propertyId} onChange={set('propertyId')}><option value="">{t('fq.all')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>{t('fq.q')}<input value={f.questionEn} onChange={set('questionEn')} maxLength={300} /></label>
        <label>{t('fq.a')}<textarea rows={3} value={f.answerEn} onChange={set('answerEn')} maxLength={1500} /></label>
        <label>{t('fq.qUr')}<input value={f.questionUr} onChange={set('questionUr')} dir="rtl" maxLength={300} /></label>
        <label>{t('fq.aUr')}<textarea rows={3} value={f.answerUr} onChange={set('answerUr')} dir="rtl" maxLength={1500} /></label>
        <label>{t('fq.tags')}<input value={f.tags} onChange={set('tags')} placeholder="car, parking" /></label>
        <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> {t('fq.active')}</label>
        <p className="muted small">{t('fq.note')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ok || busy} onClick={() => void save()}>{t('common.save')}</button>{faq && <button disabled={busy} onClick={() => void remove()}>{t('fq.delete')}</button>}<button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </Sheet>
  );
}
