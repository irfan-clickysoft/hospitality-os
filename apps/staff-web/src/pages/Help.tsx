import { useMemo, useState } from 'react';
import { useT } from '../i18n/index.js';
import { FAQ, START, TOPICS, type L, type Persona, type StartStep, type Topic } from '../lib/help-content.js';
import { useAuth } from '../state.js';
import { personaOf } from '../shell/sections.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';

const pick = (x: L, locale: string) => (locale === 'ur' ? x.ur : x.en);
const allowed = (needs: string[] | undefined, can: (p: string) => boolean) => !needs || needs.length === 0 || needs.some(can);
const store = (key: string): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, boolean>; } catch { return {}; } };
const save = (key: string, v: Record<string, boolean>) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* the checklist is a convenience; it still works for this visit */ } };

/** Which guide belongs to the screen a person is on (used by the "Help with this screen" link). */
export function helpTopicFor(section: string, tab: string | undefined): string {
  const m: Record<string, string> = { 'reservations/bookings': 'bookings', 'reservations/groups': 'groups', 'reservations/cashier': 'cashier', 'reservations/deposits': 'deposits', 'reservations/requests': 'requests', 'reservations/callbacks': 'callbacks', 'admin/bookingpage': 'bookingpage', 'reservations/quotes': 'quotes', 'housekeeping/mine': 'hk-mine', 'housekeeping/board': 'hk-board', 'tasks/maintenance': 'repairs', 'tasks/kitchen': 'kitchen', 'orders/orders': 'kitchen', 'menu/menus': 'menus', 'admin/menus': 'menus', 'tasks/gate': 'gate', 'reports/nightaudit': 'nightaudit', 'admin/staff': 'staff', 'admin/rates': 'rates', 'admin/tax': 'tax', 'finance/setup': 'setupcheck', 'finance/transfers': 'transfers', 'finance/bankbook': 'bankbook', 'finance/cardsettle': 'cardsettle', 'finance/cashbook': 'cashbook', 'reports/bankbook': 'bankbook', 'reports/cashbook': 'cashbook', 'finance/petty': 'pettycash', 'reports/pettyreport': 'pettycash' };
  const one: Record<string, string> = { calendar: 'rack', guests: 'guests', reports: 'reports', finance: 'finance', payroll: 'payroll', inbox: 'inbox', today: 'today' };
  return m[`${section}/${tab ?? ''}`] ?? one[section] ?? 'today';
}

/** Has this person dismissed the welcome card? (Kept in the browser: a convenience, never needed for anything to work.) */
export const welcomeKey = (userId: string) => `hos.welcome.${userId}`;

/** Help: a first-day checklist for the person's kind of work, a how-to for each screen they can open, and what to do when stuck. */
export function Help() {
  const { t, locale } = useT(); const { can, me } = useAuth(); const route = useRoute(); const setQuery = useSetQuery();
  const persona: Persona = personaOf(can); const uid = me?.user.id ?? 'x'; const key = `hos.help.${uid}`;
  const [done, setDone] = useState<Record<string, boolean>>(() => store(key)); const [q, setQ] = useState('');
  const steps = useMemo(() => START.filter((s: StartStep) => s.personas.includes(persona) && allowed(s.needs, can)), [persona, can]);
  const topics = useMemo(() => TOPICS.filter((x) => allowed(x.needs, can) && !x.not?.includes(persona)), [persona, can]);
  const shown = topics.filter((x) => !q.trim() || `${x.title.en} ${x.title.ur} ${x.what.en} ${x.what.ur} ${x.steps.map((s) => s.en + s.ur).join(' ')}`.toLowerCase().includes(q.trim().toLowerCase()));
  const open = route.query.get('topic');
  const tick = (id: string, v: boolean) => { const n = { ...done, [id]: v }; setDone(n); save(key, n); };
  const doneCount = steps.filter((s) => done[s.id]).length;
  try { localStorage.setItem(welcomeKey(uid), '1'); } catch { /* ignore */ }
  return (
    <div className="stack help">
      <div className="row between"><h1>{t('help.title')}</h1><Link className="button primary" to="/feedback?new=1">{t('shell.feedback')}</Link></div>
      <p className="muted">{t('help.intro', { role: t(`role.${persona}` as never) })}</p>

      <section className="card stack" aria-labelledby="h-start">
        <h2 id="h-start">{t('help.start')}</h2>
        <p className="muted small" role="status">{t('help.progress', { done: doneCount, total: steps.length })}</p>
        <progress max={steps.length} value={doneCount} aria-label={t('help.start')} />
        <ol className="plain">{steps.map((s, i) => (
          <li key={s.id} className="card inner stack">
            <label className="check"><input type="checkbox" checked={!!done[s.id]} onChange={(e) => tick(s.id, e.target.checked)} /> <strong>{i + 1}. {pick(s.title, locale)}</strong></label>
            <p>{pick(s.text, locale)}</p>
            <div><Link className="button" to={s.path}>{t('help.open')}</Link></div>
          </li>))}</ol>
      </section>

      <section className="stack" aria-labelledby="h-screens">
        <h2 id="h-screens">{t('help.screens')}</h2>
        <label>{t('help.search')}<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('help.searchHint')} /></label>
        {shown.length === 0 && <p className="muted">{t('help.noMatch')}</p>}
        {shown.map((x: Topic) => (
          <details key={x.id} open={open === x.id || undefined} onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open && open !== x.id) setQuery({ topic: x.id }); }} className="card inner">
            <summary><strong>{pick(x.title, locale)}</strong> <span className="muted small">{pick(x.what, locale)}</span></summary>
            <div className="stack">
              <ol>{x.steps.map((s, i) => <li key={i}>{pick(s, locale)}</li>)}</ol>
              {x.tips && x.tips.length > 0 && <div><strong>{t('help.tips')}</strong><ul>{x.tips.map((s, i) => <li key={i}>{pick(s, locale)}</li>)}</ul></div>}
              <div><Link className="button" to={x.path}>{t('help.open')}</Link></div>
            </div>
          </details>))}
      </section>

      <section className="stack" aria-labelledby="h-stuck">
        <h2 id="h-stuck">{t('help.stuck')}</h2>
        {FAQ.filter((f) => !f.not?.includes(persona)).map((f, i) => <details key={i} className="card inner"><summary><strong>{pick(f.q, locale)}</strong></summary><p>{pick(f.a, locale)}</p></details>)}
        <div className="card inner stack"><strong>{t('help.stillStuck')}</strong><p>{t('help.stillStuckText')}</p><div className="actions"><Link className="button primary" to="/feedback?new=1">{t('shell.feedback')}</Link><Link className="button" to="/feedback">{t('fbk.mine')}</Link></div></div>
      </section>
    </div>
  );
}

/** A one-time card on Today for someone who has never opened Help. */
export function Welcome() {
  const { t } = useT(); const { me } = useAuth(); const uid = me?.user.id ?? 'x';
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem(welcomeKey(uid)) === '1'; } catch { return false; } });
  if (hidden) return null;
  const close = () => { try { localStorage.setItem(welcomeKey(uid), '1'); } catch { /* ignore */ } setHidden(true); };
  return (
    <section className="card stack" role="region" aria-label={t('help.welcome')}>
      <h2>{t('help.welcomeTitle', { name: (me?.user.fullName ?? '').split(' ')[0] ?? '' })}</h2>
      <p>{t('help.welcomeText')}</p>
      <div className="actions"><Link className="button primary" to="/help" onClick={close}>{t('help.welcomeGo')}</Link><button onClick={close}>{t('help.welcomeLater')}</button></div>
    </section>
  );
}
