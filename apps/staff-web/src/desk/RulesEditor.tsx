import { useEffect, useRef, useState } from 'react';
import { useT } from '../i18n/index.js';
import { fits, LIMITS, rulesFromText, signed, SIGNS, type HouseRule } from '../lib/house-rules.js';
import type { GuestIcon } from '../pages/guest/icons.js';
import { Field } from '../ui/ds.js';
import { HouseRulesView, RuleSign } from '../ui/HouseRules.js';
import { Icon } from '../ui/icons.js';
import { ErrorLine } from '../ui/kit.js';

const NEW: HouseRule = { sign: null, no: null, title: '', text: '' };
export const badRule = (rules: HouseRule[]): boolean => rules.length > LIMITS.rules || rules.some((r) => !fits(r));

/** The branch's house rules, one by one or pasted as a list, each with its sign. Kept with the rest of the page's Save. */
export function RulesEditor({ rules, onChange, mine }: { rules: HouseRule[]; onChange: (r: HouseRule[]) => void; mine: boolean }) {
  const { t } = useT(); const [open, setOpen] = useState<number | null>(null); const [paste, setPaste] = useState<string | null>(null); const [look, setLook] = useState(false); const list = useRef<HTMLUListElement>(null);
  const set = (i: number, p: Partial<HouseRule>) => onChange(rules.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const add = () => { onChange([...rules, NEW]); setOpen(rules.length); };
  const up = (i: number) => { const next = [...rules]; [next[i - 1], next[i]] = [next[i]!, next[i - 1]!]; onChange(next); setOpen(open === i ? i - 1 : open === i - 1 ? i : open); };
  const drop = (i: number) => { onChange(rules.filter((_, k) => k !== i)); setOpen(null); };
  const found = paste === null ? [] : rulesFromText(paste); const room = LIMITS.rules - rules.length; const tooLong = found.filter((r) => !fits(r)).length;
  useEffect(() => { if (open !== null) list.current?.querySelector<HTMLInputElement>('.rule-edit input')?.focus(); }, [open]);
  const done = rules.filter(fits).map(signed);
  return (
    <div className="stack" role="group" aria-label={t('gi.houseRules')}>
      <div className="row between"><strong>{rules.length > 0 && t('hr.count', { n: rules.length })}</strong>
        {done.length > 0 && <button type="button" className="link" aria-expanded={look} onClick={() => setLook(!look)}>{t(look ? 'hr.hideLook' : 'hr.look')}</button>}</div>
      <p className="hint">{t('hr.hint')}</p>
      {look ? <div className="card inner rule-look"><HouseRulesView rules={done} /></div> : (
        <ul className="plain rule-list" ref={list}>{rules.map((r, i) => { const s = signed(r); const name = r.title || r.text || t('hr.newRule'); return (
          <li key={i} className={open === i ? 'open' : ''}>
            <div className="rule-row"><RuleSign name={s.sign} no={s.no} size={40} />
              {mine ? <button type="button" className="rule-name" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}><strong><bdi>{r.title || (r.text ? '' : t('hr.newRule'))}</bdi></strong>{r.text && <span className="muted small"><bdi>{r.text}</bdi></span>}</button>
                : <div className="rule-name"><strong><bdi>{r.title}</bdi></strong><span className="muted small"><bdi>{r.text}</bdi></span></div>}
              {mine && <button type="button" className="icon rule-up" disabled={i === 0} onClick={() => up(i)} aria-label={t('ps.moveUp', { name })}><Icon name="arrowUp" size={18} /></button>}</div>
            {!fits(r) && open !== i && <ErrorLine code="RULE_EMPTY" detail={t(r.title.trim() || r.text.trim() ? 'hr.tooLong' : 'hr.empty')} />}
            {mine && open === i && <div className="rule-edit stack">
              <Field label={t('hr.title')}>{(p) => <input {...p} maxLength={LIMITS.title} value={r.title} placeholder={t('hr.titleEx')} onChange={(e) => set(i, { title: e.target.value })} />}</Field>
              <Field label={t('hr.text')}>{(p) => <textarea {...p} rows={3} maxLength={LIMITS.text} value={r.text} placeholder={t('hr.textEx')} onChange={(e) => set(i, { text: e.target.value })} />}</Field>
              <label className="check"><input type="checkbox" checked={s.no} onChange={(e) => set(i, { no: e.target.checked })} /> {t('hr.isNo')}</label>
              <div role="radiogroup" aria-label={t('hr.sign')} className="rule-signs">{SIGNS.map((k: GuestIcon) => <button key={k} type="button" role="radio" aria-checked={s.sign === k} aria-label={t(`hr.s.${k}` as 'hr.s.smoke')} title={t(`hr.s.${k}` as 'hr.s.smoke')} onClick={() => set(i, { sign: k })}><RuleSign name={k} no={s.no} size={40} /></button>)}</div>
              <div className="row"><button type="button" onClick={() => setOpen(null)}>{t('hr.doneOne')}</button><button type="button" disabled={i === 0} onClick={() => up(i)}><Icon name="arrowUp" size={18} /> {t('hr.up')}</button><button type="button" className="link danger" onClick={() => drop(i)}>{t('hr.remove')}</button></div>
            </div>}
          </li>); })}</ul>)}
      {rules.length === 0 && paste === null && <p className="muted small">{t('hr.none')}</p>}
      {mine && !look && (paste === null ? <div className="actions"><button type="button" disabled={room < 1} onClick={add}>{t('hr.add')}</button><button type="button" disabled={room < 1} onClick={() => { setPaste(''); setOpen(null); }}>{t('hr.paste')}</button></div>
        : <div className="card inner stack"><Field label={t('hr.pasteLabel')} hint={t('hr.pasteHint')}>{(p) => <textarea {...p} rows={8} autoFocus value={paste} onChange={(e) => setPaste(e.target.value)} />}</Field>
          {found.length > 0 && <p role="status" className="small">{t('hr.found', { n: found.length })}{found.length > room ? ` ${t('hr.full', { max: LIMITS.rules })}` : ''}{tooLong > 0 ? ` ${t('hr.someLong', { n: tooLong })}` : ''}</p>}
          <div className="actions"><button type="button" className="primary" disabled={found.length === 0 || found.length > room} onClick={() => { onChange([...rules, ...found]); setPaste(null); }}>{t('hr.addAll')}</button><button type="button" onClick={() => setPaste(null)}>{t('common.cancel')}</button></div></div>)}
    </div>
  );
}
