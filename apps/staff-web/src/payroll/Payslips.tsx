import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { translate, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth } from '../state.js';
import { ErrorLine, Spinner } from '../ui/kit.js';
import { money } from './Payroll.js';
import './payslips.css';

interface Slip { id: string; number: string; name: string; jobTitle: string; joinedOn: string; company: string; branch: string; address: string | null; salary: string; days: number; earned: string; overtime: string; bonus: string; salesBonus: string; advance: string; tax: string; gross: string; net: string; paidOn: string | null; paidBy: 'CASH' | 'BANK'; bank: string | null; accountLast4: string | null; owes: string }
interface Slips { number: string; kind: 'MONTHLY' | 'EID' | 'BONUS'; title: string | null; month: string; bonusDate: string | null; currency: string; slips: Slip[] }
const monthIn = (locale: 'en' | 'ur', m: string) => new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${m}-01T00:00:00Z`));

/** One paper for each person, in English and in Urdu side by side, to print or save as a PDF. */
export function Payslips({ runId, only, onBack }: { runId: string; only: string | null; onBack: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const { problem, run } = useAction(); const [d, setD] = useState<Slips | null>(null);
  useEffect(() => { void run(() => api<Slips>('GET', `/v1/payroll/runs/${runId}/payslips`)).then((r) => r && setD(r)); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  const list = d ? d.slips.filter((s) => !only || s.id === only) : [];
  return (
    <section className="stack slips">
      <div className="no-print"><button className="link" onClick={onBack}>{t('pr.backToRun')}</button></div>
      <div className="row between wrap no-print"><h2>{t('pr.slips')}</h2><button className="primary" disabled={!list.length} onClick={() => window.print()}>{t('pr.slipsPrint')}</button></div>
      <p className="muted no-print">{t('pr.slipsHelp')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />{!d && !problem && <Spinner />}
      {d && list.map((s) => <SlipPaper key={s.id} d={d} s={s} today={property!.businessDate} />)}
    </section>
  );
}

function SlipPaper({ d, s, today }: { d: Slips; s: Slip; today: string }) {
  const en = (k: Key, v?: Record<string, string | number>) => translate('en', k, v); const ur = (k: Key, v?: Record<string, string | number>) => translate('ur', k, v); const some = (v: string) => Number(v) !== 0; const monthly = d.kind === 'MONTHLY';
  const row = (k: Key, v: string, cls = '', vars?: Record<string, string | number>) => <tr key={k} className={cls}><th scope="row">{en(k, vars)}</th><td dir="ltr">{v}</td><td className="ur" lang="ur" dir="rtl">{ur(k, vars)}</td></tr>;
  const how = (l: 'en' | 'ur') => <>{translate(l, `pr.${s.paidBy}`)}{s.accountLast4 && <> · <bdi>{s.bank}</bdi> <span dir="ltr">••{s.accountLast4}</span></>}{s.paidOn && <> · <span dir="ltr">{s.paidOn}</span></>}</>;
  return (
    <article className="slip" dir="ltr" lang="en" aria-label={en('pr.slipOf', { name: s.name })}>
      <header><div><strong>{s.company}</strong><span>{s.branch}{s.address && <> · {s.address}</>}</span></div><div className="slip-no">{d.number}<br />{s.number}</div></header>
      <div className="slip-title"><h3>{en('pr.slip')}: {monthly ? monthIn('en', d.month) : <><bdi>{d.title}</bdi>, {d.bonusDate}</>}</h3><h3 className="ur" lang="ur" dir="rtl">{ur('pr.slipTitle')}: {monthly ? monthIn('ur', d.month) : <><bdi>{d.title}</bdi>، <span dir="ltr">{d.bonusDate}</span></>}</h3></div>
      <p className="slip-who"><strong><bdi>{s.name}</bdi></strong> · <bdi>{s.jobTitle}</bdi></p>
      <table><tbody>
        {(!monthly || s.days < 30) && row('pr.s.monthly', money(s.salary), 'light')}
        {monthly && s.days < 30 && row('pr.s.days', `${s.days} / 30`, 'light')}
        {monthly && row('pr.s.earned', money(s.earned))}
        {some(s.overtime) && row('pr.f.overtime', money(s.overtime))}{some(s.bonus) && row(d.kind === 'EID' ? 'pr.kind.EID' : 'pr.f.bonus', money(s.bonus))}{some(s.salesBonus) && row('pr.f.salesBonus', money(s.salesBonus))}
        {(some(s.advance) || some(s.tax)) && row('pr.s.gross', money(s.gross), 'sum')}
        {some(s.advance) && row('pr.f.advance', `−${money(s.advance)}`)}{some(s.tax) && row('pr.f.tax', `−${money(s.tax)}`)}
        {row('pr.s.net', `${d.currency} ${money(s.net)}`, 'net')}
        <tr className="light"><th scope="row">{en(s.paidOn ? 'pr.paid' : 'pr.paidBy')}: {how('en')}</th><td /><td className="ur" lang="ur" dir="rtl">{ur(s.paidOn ? 'pr.paid' : 'pr.paidBy')}: {how('ur')}</td></tr>
        {some(s.owes) && row('pr.s.owes', money(s.owes), 'light', { d: today })}
      </tbody></table>
      <footer><span>{en('pr.s.sign')}</span><span className="line" /><span className="ur" lang="ur" dir="rtl">{ur('pr.s.sign')}</span></footer>
    </article>
  );
}
