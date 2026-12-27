import { useState, type CSSProperties } from 'react';
import '../house-rules.css';
import { useT } from '../i18n/index.js';
import { dirOf } from '../lib/own-words.js';
import type { SignedRule } from '../lib/house-rules.js';
import { GIcon, type GuestIcon } from '../pages/guest/icons.js';

/** A sign as on the wall of a building: a red ring and bar for what is not allowed, a solid disc in the hotel's colour for what is asked. The words beside it say the same. */
export function RuleSign({ name, no, size = 48 }: { name: GuestIcon; no: boolean; size?: number }) {
  return <span className={`sign ${no ? 'sign-no' : 'sign-do'}`} style={{ '--sign': `${size}px` } as CSSProperties} aria-hidden="true"><GIcon name={name} size={Math.round(size * .52)} />
    {no && <svg viewBox="0 0 56 56"><circle cx="28" cy="28" r="25.2" /><path d="M10.2 10.2l35.6 35.6" /></svg>}</span>;
}

const LONG = 240;
function RuleText({ text }: { text: string }) {
  const { t } = useT(); const [all, setAll] = useState(false); const long = text.length > LONG || text.split('\n').length > 5;
  return <><p dir={dirOf(text)} className={`hr-text${long && !all ? ' cut' : ''}`}>{text}</p>{long && <button type="button" className="link hr-more noprint" aria-expanded={all} onClick={() => setAll(!all)}>{t(all ? 'hr.less' : 'hr.more')}</button>}</>;
}
const Row = ({ r, later }: { r: SignedRule; later?: boolean }) => <li className={`hr-row${later ? ' later' : ''}`}><RuleSign name={r.sign} no={r.no} size={44} />{r.title ? <div><h4><bdi>{r.title}</bdi></h4>{r.text && <RuleText text={r.text} />}</div> : <div><RuleText text={r.text} /></div>}</li>;

/** The house rules as guests read them: what is not allowed first, as a board of signs, then the rest. With `fold`, everything not allowed shows, and a long rest waits behind a button; on paper it is whole. */
export function HouseRulesView({ rules, fold }: { rules: SignedRule[]; fold?: boolean }) {
  const { t } = useT(); const no = rules.filter((r) => r.no); const other = rules.filter((r) => !r.no); const [all, setAll] = useState(false);
  const first = Math.max(3, 8 - no.length), cut = !!fold && !all && other.length > first + 1;
  const board = no.length > 1 && no.every((r) => r.title && r.title.length <= 44 && !r.text);         // short bans read at a glance; with details they need a line each
  return (
    <div className="hr">
      {no.length > 0 && <section className="hr-board" aria-label={t('hr.no')}><h3>{t('hr.no')}</h3>
        {board ? <ul className="hr-signs">{no.map((r, i) => <li key={i}><RuleSign name={r.sign} no size={64} /><h4><bdi>{r.title}</bdi></h4></li>)}</ul> : <ul className="hr-rows">{no.map((r, i) => <Row key={i} r={r} />)}</ul>}</section>}
      {other.length > 0 && <section aria-label={t('hr.ask')}>{no.length > 0 && <h3>{t('hr.ask')}</h3>}<ul className="hr-rows">{other.map((r, i) => <Row key={i} r={r} later={cut && i >= first} />)}</ul>
        {fold && other.length > first + 1 && <button type="button" className="hr-all noprint" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('hr.less') : t('hr.showAll', { n: rules.length })}</button>}</section>}
    </div>
  );
}
