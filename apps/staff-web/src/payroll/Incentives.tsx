import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useRoute, useSetQuery } from '../shell/router.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { PrintButton, Printable } from '../ui/Printable.js';
import { clean, money } from './Payroll.js';

// Phase 3 G5 (docs/opera-gap-analysis/04-phase-3-plan.md): staff targets and incentives (31.17).
type Measure = 'UPSELL' | 'CLEANING' | 'GUEST_SCORE' | 'SALES' | 'ATTENDANCE'; type Pays = 'PERCENT' | 'EACH' | 'FIXED'; type Unit = 'MONEY' | 'COUNT' | 'SCORE' | 'DAYS'; type Score = 'OVERALL' | 'CLEANLINESS' | 'STAFF';
const MEASURES: Measure[] = ['UPSELL', 'CLEANING', 'GUEST_SCORE', 'SALES', 'ATTENDANCE'];
const WAYS: Record<Measure, Pays[]> = { UPSELL: ['PERCENT', 'EACH', 'FIXED'], CLEANING: ['EACH', 'FIXED'], GUEST_SCORE: ['FIXED'], SALES: ['PERCENT', 'FIXED'], ATTENDANCE: ['FIXED'] };
const CLEANS = ['CHECKOUT_CLEAN', 'STAYOVER', 'ARRIVAL_PREP', 'DEEP_CLEAN', 'ON_DEMAND'] as const;
interface Terms { name: string; measure: Measure; pays: Pays; unit: Unit; jobTitles: string[]; percent: string | null; amount: string | null; target: string | null; aboveOnly: boolean; cap: string | null; cleanMinutes: number | null; cleanTypes: string[]; passedOnly: boolean; score: Score | null; minCount: number | null; fromMonth: string; toMonth: string | null }
interface Rule extends Terms { id: string; branchId: string | null; branch: string | null; usedUpTo: string | null }
interface Rules { currency: string; jobs: string[]; items: Rule[] }
interface Line extends Terms { ruleId: string; value: string | null; outOf: number; reached: boolean; reason: 'NO_LOGIN' | 'PART_MONTH' | 'NOT_MARKED' | 'FEW_ANSWERS' | null; earned: string }
interface Person { employeeId: string; number: string; name: string; jobTitle: string; login: string | null; total: string; gone: boolean; lines: Line[] }
interface BranchMonth { branchId: string; branch: string; currency: string; monthOver: boolean; payMonths: Array<{ month: string; closedBy: string | null }>; payMonth: string | null; total: string; people: Person[];
  statement: { id: string; status: 'SUBMITTED' | 'APPROVED' | 'RETURNED' | 'REVERSED'; submittedBy: string | null; decidedBy: string | null; note: string | null; mine: boolean; earnsHere: boolean; changed: boolean } | null }
type T = ReturnType<typeof useT>['t'];
const zero = (v: string) => Number(v) === 0;
const ltr = (v: string) => `\u2066${v}\u2069`;
const before = (m: string, n = 1) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 - n, 1)).toISOString().slice(0, 7);
const amountOk = (v: string) => /^\d{1,11}(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0;
const unitOf = (m: Measure, p: Pays): Unit => (m === 'SALES' ? 'MONEY' : m === 'UPSELL' ? (p === 'EACH' ? 'COUNT' : 'MONEY') : m === 'CLEANING' ? 'COUNT' : m === 'GUEST_SCORE' ? 'SCORE' : 'DAYS');
const shown = (v: string, u: Unit, cur: string) => ltr(u === 'MONEY' ? `${cur} ${money(v)}` : v);
const useMonthName = () => { const { locale } = useT(); return (m: string) => new Intl.DateTimeFormat(intlTag(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${m}-01T00:00:00Z`)); };

/** What a rule pays and for what, in one or two short sentences. */
function say(r: Terms, cur: string, t: T): string {
  const u = r.unit; const a = r.amount ? shown(r.amount, 'MONEY', cur) : ''; const x = r.target === null ? '' : shown(r.target, u, cur);
  const parts = [r.pays === 'PERCENT' ? t(r.measure === 'SALES' ? 'inc.d.percentSales' : 'inc.d.percentUpsell', { p: ltr(`${r.percent}%`) }) : r.pays === 'EACH' ? t(r.measure === 'CLEANING' ? 'inc.d.eachClean' : 'inc.d.eachUpsell', { a }) : t(`inc.d.fixed.${r.measure}`, { a, x })];
  if (r.pays !== 'FIXED' && r.target !== null) parts.push(t(r.aboveOnly ? 'inc.d.above' : 'inc.d.from', { x }));
  if (r.measure === 'CLEANING') { parts.push(t('inc.d.minutes', { n: r.cleanMinutes!, k: r.cleanTypes.map((c) => t(`task.${c}` as Key)).join(t('inc.comma')) })); if (r.passedOnly) parts.push(t('inc.d.passed')); }
  if (r.measure === 'GUEST_SCORE') parts.push(t('inc.d.answers', { s: t(`inc.s.${r.score!}`), n: r.minCount! }));
  if (r.cap) parts.push(t('inc.d.cap', { a: shown(r.cap, 'MONEY', cur) }));
  return parts.join(' ');
}
/** What one person reached. */
function reached(l: Line, cur: string, t: T): string {
  if (l.value === null) return ''; const v = shown(l.value, l.unit, cur);
  return l.measure === 'UPSELL' ? (l.unit === 'COUNT' ? t('inc.r.upsells', { n: l.value }) : t('inc.r.upsell', { v, n: l.outOf })) : l.measure === 'CLEANING' ? t('inc.r.cleans', { v: l.value, n: l.outOf }) : l.measure === 'GUEST_SCORE' ? t('inc.r.score', { v, n: l.outOf }) : l.measure === 'SALES' ? t('inc.r.sales', { v, n: l.outOf }) : t('inc.r.days', { v });
}

export function Incentives() {
  const { t } = useT(); const { can, property } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp(); const route = useRoute(); const setQuery = useSetQuery(); const name = useMonthName();
  const now = property!.businessDate.slice(0, 7); const month = route.query.get('month') ?? before(now); const pick = route.query.get('branch');
  const [d, setD] = useState<BranchMonth[] | null>(null); const [rules, setRules] = useState<Rules | null>(null); const [form, setForm] = useState<{ from: Rule | null } | null>(null); const [ending, setEnding] = useState<Rule | null>(null);
  const load = async () => { const r = await run(() => Promise.all([api<{ branches: BranchMonth[] }>('GET', `/v1/payroll/incentives?month=${month}`), api<Rules>('GET', '/v1/payroll/incentives/rules')])); if (r) { setD(r[0].branches); setRules(r[1]); } };
  useEffect(() => { setD(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [month]);
  const b = d?.find((x) => x.branchId === pick) ?? d?.find((x) => x.branchId === property!.id) ?? d?.[0];
  const act = async (fn: () => Promise<unknown>, secret = false) => { const ok = await run(async () => { await (secret ? withStepUp(fn) : fn()); return true; }); if (ok) await load(); return !!ok; };
  const owner = can('payroll.approve');
  return (
    <section className="stack">
      <h2>{t('inc.title')}</h2><p className="muted">{t('inc.help')}</p>
      <div className="row wrap"><label>{t('pr.month')}<input type="month" value={month} max={now} onChange={(e) => e.target.value && setQuery({ month: e.target.value })} dir="ltr" /></label>
        {d && d.length > 1 && <label>{t('pr.branch')}<select value={b?.branchId} onChange={(e) => setQuery({ branch: e.target.value })}>{d.map((x) => <option key={x.branchId} value={x.branchId}>{x.branch}{x.statement ? ` · ${t(`inc.st.${x.statement.status}`)}` : ''}</option>)}</select></label>}</div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!d || !rules ? !problem && <Spinner /> : b && <Month key={`${b.branchId}${month}${b.statement?.id}${b.statement?.status}`} b={b} month={month} busy={busy} none={!rules.items.length} act={act} />}
      {rules && <section className="stack"><div className="row between wrap"><h3>{t('inc.rules')}</h3>{owner && <button onClick={() => setForm({ from: null })}>{t('inc.addRule')}</button>}</div>
        {rules.items.length === 0 ? <p className="muted">{t(owner ? 'inc.noRulesOwner' : 'inc.noRules')}</p> : <ul className="plain stack">{rules.items.map((r) => { const over = !!r.toMonth && r.toMonth < now; return (
          <li key={r.id} className={`card inner stack${over ? ' muted' : ''}`}><div className="row between wrap"><strong><bdi>{r.name}</bdi></strong>{r.toMonth ? <Badge tone="neutral">{t(over ? 'inc.ended' : 'inc.ends', { m: name(r.toMonth) })}</Badge> : r.fromMonth > now && <Badge tone="neutral">{t('inc.starts', { m: name(r.fromMonth) })}</Badge>}</div>
            <div>{say(r, rules.currency, t)}</div><div className="muted small"><bdi>{r.branch ?? t('pr.allBranches')}</bdi> · <bdi>{r.jobTitles.length ? r.jobTitles.join(t('inc.comma')) : t('inc.everyJob')}</bdi> · {t('inc.since', { m: name(r.fromMonth) })}</div>
            {owner && !r.toMonth && <div className="row wrap"><button className="link" aria-label={t('inc.changeOf', { n: r.name })} onClick={() => setForm({ from: r })}>{t('pr.edit')}</button><button className="link" aria-label={t('inc.endOf', { n: r.name })} onClick={() => setEnding(r)}>{t('inc.end')}</button></div>}</li>); })}</ul>}</section>}
      {form && rules && <RuleSheet of={form.from} rules={rules} now={now} onClose={() => setForm(null)} onDone={() => { setForm(null); void load(); }} />}
      {ending && <EndSheet of={ending} now={now} onClose={() => setEnding(null)} onDone={() => { setEnding(null); void load(); }} />}
    </section>
  );
}

/** One branch's month: what each person reached and earned, and what happens with it next. */
function Month({ b, month, busy, none, act }: { b: BranchMonth; month: string; busy: boolean; none: boolean; act: (fn: () => Promise<unknown>, secret?: boolean) => Promise<boolean> }) {
  const { t } = useT(); const { can, property } = useAuth(); const name = useMonthName(); const s = b.statement; const live = s?.status === 'SUBMITTED' || s?.status === 'APPROVED';
  const [who, setWho] = useState(''); const [pay, setPay] = useState(b.payMonth ?? ''); const [ask, setAsk] = useState<'return' | 'reverse' | null>(null); const [why, setWhy] = useState(''); const [sure, setSure] = useState(false);
  const people = b.people.filter((p) => !who || p.employeeId === who); const noLogin = b.people.filter((p) => p.lines.some((l) => l.reason === 'NO_LOGIN')); const gone = b.people.filter((p) => p.gone); const title = t('inc.statement', { m: name(month), b: b.branch });
  const next: Key = !b.people.length ? 'inc.n.none' : s?.status === 'SUBMITTED' ? 'inc.n.SUBMITTED' : s?.status === 'APPROVED' ? 'inc.n.APPROVED' : !b.monthOver ? 'inc.n.running' : zero(b.total) ? 'inc.n.nobody' : 'inc.n.ready';
  const send = !live && b.monthOver && !zero(b.total) && can('payroll.prepare'); const decide = s?.status === 'SUBMITTED' && can('payroll.approve'); const url = (w: string) => `/v1/payroll/incentives/statements/${s!.id}/${w}`;
  const closed = b.payMonths.find((m) => m.month === b.payMonth)?.closedBy;
  return (
    <section className="stack">
      <div className="row between wrap"><div className="row wrap"><h3>{name(month)} · <bdi>{b.branch}</bdi></h3>{s && <Badge tone={s.status === 'APPROVED' ? 'clean' : s.status === 'SUBMITTED' ? 'warn' : 'urgent'}>{t(`inc.st.${s.status}`)}</Badge>}</div><strong dir="ltr">{b.currency} {money(b.total)}</strong></div>
      {!(none && !b.people.length) && <p>{t(next, { m: b.payMonth ? name(b.payMonth) : '' })}</p>}
      {s && <p className="muted small">{t('inc.sentBy', { n: s.submittedBy ?? '' })}{s.decidedBy && <> · {t(s.status === 'RETURNED' ? 'inc.returnedBy' : 'pr.approvedBy', { n: s.decidedBy })}</>}</p>}
      {s?.note && s.status !== 'APPROVED' && <p className="warnbox"><bdi>{s.note}</bdi></p>}
      {s?.changed && <p className="warnbox">{t('inc.changed')}</p>}
      {noLogin.length > 0 && !live && <p className="warnbox">{t('inc.noLogin', { n: noLogin.map((p) => p.name).join(t('inc.comma')) })}</p>}
      {gone.length > 0 && <p className="warnbox">{t('inc.gone', { n: gone.map((p) => p.name).join(t('inc.comma')), m: name(b.payMonth!) })}</p>}
      {b.people.length > 0 && <div className="row wrap no-print"><label>{t('inc.show')}<select value={who} onChange={(e) => setWho(e.target.value)}><option value="">{t('inc.everyone')}</option>{b.people.map((p) => <option key={p.employeeId} value={p.employeeId}>{p.name}</option>)}</select></label><PrintButton /></div>}
      {b.people.length > 0 && <Printable title={title} scope={b.branchId === property!.id ? undefined : b.branch} className="beo-doc">
        <h3 className="prn-only">{title}</h3>{!live && <p className="prn-only">{t('inc.notFinal')}</p>}
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('pr.name')}</th><th scope="col">{t('inc.reached')}</th><th scope="col" className="num">{t('inc.earned')}</th></tr></thead>
          <tbody>{people.map((p) => <tr key={p.employeeId}><th scope="row"><bdi>{p.name}</bdi><br /><span className="muted"><bdi>{p.jobTitle}</bdi></span></th>
            <td><ul className="plain stack">{p.lines.map((l) => <li key={l.ruleId}><div className="row between"><strong><bdi>{l.name}</bdi></strong>{zero(l.earned) ? <span className="muted">{t('inc.nothing')}</span> : <span dir="ltr">{money(l.earned)}</span>}</div>
              <div>{l.reason === 'NO_LOGIN' ? t('inc.w.NO_LOGIN') : <>{reached(l, b.currency, t)}{l.target !== null && <> · {t(l.measure === 'ATTENDANCE' ? 'inc.atMost' : 'inc.target', { x: shown(l.target, l.unit, b.currency) })}</>}{l.reason && <> · {t(`inc.w.${l.reason}`, { n: l.minCount ?? 0 })}</>}</>}</div><div className="muted">{say(l, b.currency, t)}</div></li>)}</ul></td>
            <td className="num" dir="ltr"><strong>{money(p.total)}</strong></td></tr>)}</tbody>
          {!who && <tfoot><tr><th scope="row" colSpan={2}>{t('inc.total')}</th><td className="num" dir="ltr"><strong>{b.currency} {money(b.total)}</strong></td></tr></tfoot>}</table></div>
        {who && <p className="prn-only">{t('inc.sign')} ______________________</p>}
      </Printable>}
      {send && <div className="row wrap no-print"><label>{t('inc.payWith')}<select value={pay} onChange={(e) => setPay(e.target.value)}>{!pay && <option value="">{t('inc.choose')}</option>}{b.payMonths.map((m) => <option key={m.month} value={m.month} disabled={!!m.closedBy}>{name(m.month)}{m.closedBy ? ` (${t('inc.closed', { n: m.closedBy })})` : ''}</option>)}</select></label>
        <button className="primary" disabled={busy || !pay} onClick={() => void act(() => api('POST', '/v1/payroll/incentives/statements', { month, branchId: b.branchId, payMonth: pay }))}>{t('pr.submit')}</button></div>}
      {decide && (s!.mine || s!.earnsHere) && <p className="warnbox">{t(s!.mine ? 'inc.notYou' : 'inc.notYours')}</p>}
      {decide && closed && <p className="warnbox">{t('inc.payClosed', { n: closed, m: name(b.payMonth!) })}</p>}
      {sure ? <div className="inlineconfirm stack" role="alertdialog" aria-label={t('pr.approve')}><p>{t('inc.sure', { a: ltr(`${b.currency} ${money(b.total)}`), m: name(b.payMonth!) })}</p><div className="actions"><button onClick={() => setSure(false)}>{t('common.back')}</button><button className="primary" disabled={busy} onClick={() => void act(() => api('POST', url('decide'), { approve: true }), true).then((ok) => !ok && setSure(false))}>{t('pr.approveGo')}</button></div></div>
        : <div className="actions no-print">{decide && !s!.mine && !s!.earnsHere && <><button disabled={busy} onClick={() => setAsk('return')}>{t('pr.return')}</button><button className="primary" disabled={busy || s!.changed || !!closed} onClick={() => setSure(true)}>{t('pr.approve')}</button></>}
          {s?.status === 'APPROVED' && can('payroll.approve') && !closed && <button disabled={busy} onClick={() => setAsk('reverse')}>{t('inc.reverse')}</button>}</div>}
      {ask && <Sheet title={t(ask === 'return' ? 'pr.return' : 'inc.reverse')} onClose={() => setAsk(null)}><form className="stack" onSubmit={(e) => { e.preventDefault(); if (why.trim().length < 3) return; void act(() => api('POST', url(ask === 'return' ? 'decide' : 'reverse'), ask === 'return' ? { approve: false, note: why.trim() } : { reason: why.trim() }), true).then(() => setAsk(null)); }}>
        <p>{t(ask === 'return' ? 'inc.askReturn' : 'inc.askReverse')}</p><label>{t('pr.why')}<input value={why} onChange={(e) => setWhy(e.target.value)} maxLength={300} /></label>
        <div className="actions"><button type="button" onClick={() => setAsk(null)}>{t('common.back')}</button><button className={ask === 'return' ? 'primary' : 'danger'} type="submit" disabled={busy || why.trim().length < 3}>{t(ask === 'return' ? 'pr.return' : 'inc.reverse')}</button></div></form></Sheet>}
    </section>
  );
}

/** A new rule, or what takes the place of one from a month on. */
function RuleSheet({ of, rules, now, onClose, onDone }: { of: Rule | null; rules: Rules; now: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { properties } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp(); const plain = (v: string | null | undefined) => (v ?? '').replace(/\.00$/, ''); const name = useMonthName();
  // a rule that was used goes on from the month after; one that was not is replaced from where it starts
  const earliest = of ? (of.usedUpTo ? before(of.usedUpTo, -1) : of.fromMonth) : null;
  const [f, setF] = useState({ name: of?.name ?? '', measure: of?.measure ?? 'UPSELL' as Measure, branchId: of?.branchId ?? '', jobs: of?.jobTitles ?? [] as string[], pays: of?.pays ?? 'PERCENT' as Pays, percent: of?.percent ?? '', amount: plain(of?.amount), target: plain(of?.target), above: of?.aboveOnly ?? false, cap: plain(of?.cap),
    minutes: of?.cleanMinutes ? String(of.cleanMinutes) : '40', types: of?.measure === 'CLEANING' ? of.cleanTypes : ['CHECKOUT_CLEAN', 'STAYOVER'], passed: of?.passedOnly ?? false, score: of?.score ?? 'OVERALL' as Score, min: of?.minCount ? String(of.minCount) : '5', from: earliest && earliest > now ? earliest : now });
  const unit = unitOf(f.measure, f.pays); const fixed = f.pays === 'FIXED'; const target = f.target.trim(); const tv = Number(target); const jobs = [...new Map([...rules.jobs, ...f.jobs].map((j) => [j.toLowerCase(), j])).values()];
  const targetOk = target === '' ? !fixed && !f.above : unit === 'DAYS' ? tv >= 0 && tv <= 31 && Number.isInteger(tv * 2) : unit === 'SCORE' ? tv >= 1 && tv <= 5 : unit === 'COUNT' ? Number.isInteger(tv) && tv > 0 : amountOk(target);
  const ok = f.name.trim().length >= 3 && !!f.from && (!earliest || f.from >= earliest) && targetOk && (f.pays === 'PERCENT' ? Number(f.percent) >= 0.01 && Number(f.percent) <= 100 : amountOk(f.amount)) && (!f.cap || amountOk(f.cap)) && (f.measure !== 'CLEANING' || (Number(f.minutes) >= 1 && Number(f.minutes) <= 600 && f.types.length > 0)) && (f.measure !== 'GUEST_SCORE' || (Number(f.min) >= 1 && Number(f.min) <= 1000));
  const toggle = (xs: string[], x: string) => (xs.includes(x) ? xs.filter((y) => y !== x) : [...xs, x]);
  const save = () => run(async () => { await withStepUp(() => api('POST', '/v1/payroll/incentives/rules', { name: f.name.trim(), measure: f.measure, branchId: f.branchId || null, jobTitles: f.jobs, pays: f.pays, ...(f.pays === 'PERCENT' ? { percent: f.percent } : { amount: f.amount }), target: target || null, aboveOnly: !fixed && f.above, cap: !fixed && f.cap ? f.cap : null,
    ...(f.measure === 'CLEANING' ? { cleanMinutes: Number(f.minutes), cleanTypes: f.types, passedOnly: f.passed } : {}), ...(f.measure === 'GUEST_SCORE' ? { score: f.score, minCount: Number(f.min) } : {}), fromMonth: f.from, ...(of ? { replaces: of.id } : {}) })); return true; });
  return (
    <Sheet sticky title={of ? t('inc.changeOf', { n: of.name }) : t('inc.addRule')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (ok && (await save())) onDone(); }}>
        {of && <p className="muted small">{t('inc.replaceHelp')}</p>}
        <label>{t('inc.f.measure')}<select value={f.measure} onChange={(e) => { const measure = e.target.value as Measure; setF({ ...f, measure, pays: WAYS[measure].includes(f.pays) ? f.pays : WAYS[measure][0]!, target: '', above: false }); }}>{MEASURES.map((m) => <option key={m} value={m}>{t(`inc.m.${m}`)}</option>)}</select></label>
        <p className="muted small">{t(`inc.mh.${f.measure}`)}</p>
        <label>{t('inc.f.name')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} placeholder={t('inc.f.namePh')} autoComplete="off" /></label>
        {f.measure === 'CLEANING' && <><label>{t('inc.f.minutes')}<input inputMode="numeric" value={f.minutes} onChange={(e) => setF({ ...f, minutes: e.target.value.replace(/\D/g, '').slice(0, 3) })} dir="ltr" /></label>
          <fieldset className="stack"><legend>{t('inc.f.cleans')}</legend><div className="row wrap">{CLEANS.map((c) => <label key={c} className="check"><input type="checkbox" checked={f.types.includes(c)} onChange={() => setF({ ...f, types: toggle(f.types, c) })} /> {t(`task.${c}`)}</label>)}</div></fieldset>
          <label className="check"><input type="checkbox" checked={f.passed} onChange={(e) => setF({ ...f, passed: e.target.checked })} /> {t('inc.f.passed')}</label></>}
        {f.measure === 'GUEST_SCORE' && <div className="grid2"><label>{t('inc.f.score')}<select value={f.score} onChange={(e) => setF({ ...f, score: e.target.value as Score })}>{(['OVERALL', 'CLEANLINESS', 'STAFF'] as const).map((s) => <option key={s} value={s}>{t(`inc.s.${s}`)}</option>)}</select></label><label>{t('inc.f.min')}<input inputMode="numeric" value={f.min} onChange={(e) => setF({ ...f, min: e.target.value.replace(/\D/g, '').slice(0, 4) })} dir="ltr" /></label></div>}
        {WAYS[f.measure].length > 1 && <label>{t('inc.f.pays')}<select value={f.pays} onChange={(e) => setF({ ...f, pays: e.target.value as Pays, target: '', above: false })}>{WAYS[f.measure].map((p) => <option key={p} value={p}>{t(p === 'EACH' && f.measure === 'CLEANING' ? 'inc.p.EACH_CLEAN' : `inc.p.${p}`)}</option>)}</select></label>}
        <div className="grid2">{f.pays === 'PERCENT' ? <label>{t('inc.f.percent')}<input inputMode="decimal" value={f.percent} onChange={(e) => setF({ ...f, percent: clean(e.target.value) })} dir="ltr" /></label> : <label>{t(fixed ? 'inc.f.fixed' : 'inc.f.each', { c: rules.currency })}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label>}
          <label>{t(`inc.f.target.${unit}`, { c: rules.currency })}{!fixed && ` (${t('common.optional')})`}<input inputMode="decimal" value={f.target} onChange={(e) => setF({ ...f, target: clean(e.target.value) })} dir="ltr" /></label></div>
        {!fixed && target !== '' && <label className="check"><input type="checkbox" checked={f.above} onChange={(e) => setF({ ...f, above: e.target.checked })} /> {t('inc.f.above')}</label>}
        {!fixed && <label>{t('inc.f.cap', { c: rules.currency })} ({t('common.optional')})<input inputMode="decimal" value={f.cap} onChange={(e) => setF({ ...f, cap: clean(e.target.value) })} dir="ltr" /></label>}
        <div className="grid2"><label>{t('pr.branch')}<select value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}><option value="">{t('pr.allBranches')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <label>{t('inc.f.from')}<input type="month" value={f.from} min={earliest ?? undefined} onChange={(e) => setF({ ...f, from: e.target.value })} dir="ltr" /></label></div>
        {earliest && f.from < earliest && <p className="error" role="alert">{t('inc.notBefore', { m: name(earliest) })}</p>}
        {jobs.length > 0 && <fieldset className="stack"><legend>{t('inc.f.jobs')}</legend><div className="row wrap">{jobs.map((j) => <label key={j} className="check"><input type="checkbox" checked={f.jobs.some((x) => x.toLowerCase() === j.toLowerCase())} onChange={() => setF({ ...f, jobs: f.jobs.some((x) => x.toLowerCase() === j.toLowerCase()) ? f.jobs.filter((x) => x.toLowerCase() !== j.toLowerCase()) : [...f.jobs, j] })} /> <bdi>{j}</bdi></label>)}</div><p className="muted small">{t('inc.f.jobsHelp')}</p></fieldset>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

function EndSheet({ of, now, onClose, onDone }: { of: Rule; now: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp(); const name = useMonthName(); const least = of.usedUpTo ?? before(of.fromMonth); const [last, setLast] = useState(now > least ? now : least);
  return (
    <Sheet title={t('inc.endOf', { n: of.name })} onClose={onClose}><form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(async () => { await withStepUp(() => api('POST', `/v1/payroll/incentives/rules/${of.id}/end`, { lastMonth: last })); return true; })) onDone(); }}>
      <label>{t('inc.last')}<input type="month" value={last} min={least} onChange={(e) => setLast(e.target.value)} dir="ltr" /></label><p className="muted small">{last < of.fromMonth ? t('inc.neverCounts') : t('inc.lastHelp', { m: last ? name(last) : '' })}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} /><div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="danger" type="submit" disabled={busy || !last || last < least}>{t('inc.end')}</button></div></form></Sheet>
  );
}
