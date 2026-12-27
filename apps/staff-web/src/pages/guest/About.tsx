import { useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { GIcon } from './icons.js';
import { clock, datePart, errText, Own, scrollToId, Section } from './kit.js';
import type { About, Departure, Page } from './types.js';

/**
 * Phase 2, work package D3, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md).
 * - "About you": where the branch asks, the guest ticks what they like (pillows, floor, food, room) and gives the dates they celebrate; it goes straight
 *   onto their profile, where the desk and room choice see it (22.05, 14.10).
 * - "Before you leave": from the day before departure, what the branch writes for leaving, with the check-out time and what is left to pay (14.08).
 */
const CATS = ['PILLOW', 'FLOOR', 'DIET', 'ROOM', 'OTHER'] as const;
const KINDS = ['BIRTHDAY', 'ANNIVERSARY', 'OTHER'] as const;
const LAST = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
type Day = About['occasions'][number];

export function AboutSection({ token, about, onChange }: { token: string; about: About; onChange: (a: About) => void }) {
  const { t, locale } = useT();
  const [chosen, setChosen] = useState<string[]>(about.chosen);
  const [days, setDays] = useState<Day[]>(about.occasions);
  const [adding, setAdding] = useState<Day | null>(null);
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [saved, setSaved] = useState(false);
  const name = (o: About['options'][number]) => (locale === 'ur' && o.nameUr ? o.nameUr : o.name);
  const monthName = (m: number) => datePart(`2024-${String(m).padStart(2, '0')}-01`, locale, { month: 'long' });
  const when = (d: Day) => datePart(`2024-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`, locale, { day: 'numeric', month: 'long' });
  const touch = () => { setSaved(false); setErr(null); };
  const toggle = (id: string) => { touch(); setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id])); };
  const save = async () => {
    setBusy(true); setErr(null);
    try {
      const out = await api<About>('PUT', `/v1/guest/booking/${token}/about`, { preferences: chosen, occasions: days.map((d) => ({ kind: d.kind, month: d.month, day: d.day, ...(d.note ? { note: d.note } : {}) })) });
      setChosen(out.chosen); setDays(out.occasions); onChange(out); setSaved(true);
    } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  const groups = CATS.map((c) => ({ c, items: about.options.filter((o) => o.category === c) })).filter((g) => g.items.length);
  return (
    <Section id="bk-about" icon="heart" title={t('gab.title')} lead={t('gab.lead')} noprint>
      <div className="bk-form">
        {groups.map((g) => (
          <fieldset key={g.c} className="bk-choose"><legend>{t(`gab.cat.${g.c}` as Key)}</legend>
            {g.items.map((o) => <label key={o.id} className="check"><input type="checkbox" checked={chosen.includes(o.id)} onChange={() => toggle(o.id)} /> {name(o)}</label>)}
          </fieldset>))}
        <fieldset className="bk-choose"><legend>{t('gab.days')}</legend>
          <p className="muted">{t('gab.daysHelp')}</p>
          {days.length > 0 && <ul className="bk-list" aria-label={t('gab.days')}>{days.map((d, k) => (
            <li key={`${d.kind}-${d.month}-${d.day}`} className="row between">
              <span>{t(`gab.kind.${d.kind}` as Key)}: {when(d)}{d.note ? ` · ${d.note}` : ''}</span>
              <button type="button" className="link" aria-label={t('gab.removeOf', { what: `${t(`gab.kind.${d.kind}` as Key)} ${when(d)}` })} onClick={() => { touch(); setDays(days.filter((_, i) => i !== k)); }}>{t('gab.remove')}</button>
            </li>))}</ul>}
          {adding ? (
            <div className="bk-form" role="group" aria-label={t('gab.addDay')}>
              <label>{t('gab.which')}<select value={adding.kind} onChange={(e) => setAdding({ ...adding, kind: e.target.value as Day['kind'] })}>{KINDS.map((k) => <option key={k} value={k}>{t(`gab.kind.${k}` as Key)}</option>)}</select></label>
              <div className="grid2">
                <label>{t('gab.day')}<select value={adding.day} onChange={(e) => setAdding({ ...adding, day: Number(e.target.value) })}>{Array.from({ length: LAST[adding.month - 1]! }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
                <label>{t('gab.month')}<select value={adding.month} onChange={(e) => { const m = Number(e.target.value); setAdding({ ...adding, month: m, day: Math.min(adding.day, LAST[m - 1]!) }); }}>{LAST.map((_, i) => <option key={i} value={i + 1}>{monthName(i + 1)}</option>)}</select></label>
              </div>
              <label>{t('gab.note')}<input value={adding.note ?? ''} maxLength={100} placeholder={t('gab.notePh')} onChange={(e) => setAdding({ ...adding, note: e.target.value })} /></label>
              <div className="actions">
                <button type="button" onClick={() => setAdding(null)}>{t('common.cancel')}</button>
                <button type="button" className="primary" disabled={days.some((d) => d.kind === adding.kind && d.month === adding.month && d.day === adding.day)}
                  onClick={() => { touch(); setDays([...days, { ...adding, note: adding.note?.trim() || null }]); setAdding(null); }}>{t('gab.addIt')}</button>
              </div>
            </div>
          ) : days.length < 5 && <div><button type="button" onClick={() => setAdding({ kind: 'BIRTHDAY', month: 1, day: 1, note: null })}><GIcon name="plus" size={18} />{t('gab.addDay')}</button></div>}
        </fieldset>
        {err && <p className="warnbox" role="alert">{err}</p>}
        {saved && <p className="bk-note ok" role="status"><GIcon name="tick" /><span>{t('gab.saved')}</span></p>}
        <div className="actions"><button type="button" className="primary" disabled={busy || !!adding} onClick={() => void save()}>{t('gab.save')}</button></div>
      </div>
    </Section>
  );
}

export function DepartureSection({ d, page, owes }: { d: Departure; page: Page; owes: boolean }) {
  const { t, locale } = useT();
  return (
    <Section id="bk-leave" icon="sunset" title={t('gab.leaveTitle')}>
      <p className="bk-hint"><GIcon name="clock" size={20} /><span>{t('gab.leaveBy', { date: datePart(d.date, locale, { weekday: 'long', day: 'numeric', month: 'long' }), time: clock(d.time, locale) })}</span></p>
      {d.text && <Own text={d.text} />}
      {owes ? <p className="bk-note warn"><GIcon name="card" /><span>{t('gab.leaveOwes')} <button type="button" className="link" onClick={() => scrollToId('bk-pay')}>{t('gab.leaveSeeBill')}</button></span></p>
        : page.pricing && <p className="bk-note ok"><GIcon name="tick" /><span>{t('gab.leavePaid')}</span></p>}
    </Section>
  );
}
