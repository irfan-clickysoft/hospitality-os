import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import type { Amount } from './types.js';
import { Waiting } from '../ui/Waiting.js';

/** The person who keeps this branch's cash, if finance set one up; otherwise its cash goes to head office. */
interface Place { id: string; name: string; keeper: string; title: string | null }
interface Safe {
  goesTo: Place | null; balance: Amount; collected: Amount; handedOver: Amount;
  envelopes: Array<{ date: string; register: string; sessions: number; amount: Amount; variance: Amount }>;
  handovers: Array<{ id: string; date: string; amount: Amount; difference: Amount; receivedBy: string; receivedByTitle: string | null; to: string | null; note: string | null }>;
}

/** The property's safe: daily envelopes from the closed registers, what is still in it, and the handover to head office, or to whoever keeps this branch's cash. */
export function CashSafe() {
  const { t } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}/cash-safe`;
  const safe = useLive<Safe>(can('cashier.review') ? base : null, 60_000);
  const [dlg, setDlg] = useState(false);
  if (!can('cashier.review')) return null;
  if (!safe.data) return <Waiting on={safe} />;
  const s = safe.data;
  return (
    <div className="card stack">
      <div className="row between"><strong>{t(s.goesTo ? 'safe.titleOther' : 'safe.title')}</strong><strong>{money(s.balance)}</strong></div>
      <p className="muted small">{t('safe.help')}</p>
      {can('cashier.handover') && <div className="actions"><button disabled={s.balance.amount === '0.00'} onClick={() => setDlg(true)}>{t(s.goesTo ? 'safe.handoverOther' : 'safe.handover')}</button></div>}
      <h3>{t('safe.envelopes')}</h3>
      {s.envelopes.length === 0 ? <p className="muted small">{t('common.none')}</p> : (
        <ul className="plain small">{s.envelopes.slice(0, 14).map((e, i) => <li key={`${e.date}${e.register}${i}`} className="row between"><span>{e.date} · {e.register}</span><span>{money(e.amount)}{e.variance.amount !== '0.00' ? <span className="muted"> ({t('safe.variance')} {money(e.variance)})</span> : null}</span></li>)}</ul>)}
      <h3>{t('safe.handovers')}</h3>
      {s.handovers.length === 0 ? <p className="muted small">{t('common.none')}</p> : (
        <ul className="plain small">{s.handovers.map((h) => <li key={h.id} className="stack"><div className="row between"><span>{h.date} · {h.receivedBy}{h.receivedByTitle ? ` (${h.receivedByTitle})` : ''}</span><strong>{money(h.amount)}</strong></div>{(s.goesTo || h.to) && <span className="muted">{t('safe.wentTo')}: <bdi>{h.to ?? t('bk.headOffice')}</bdi></span>}{h.note && <span className="muted">{h.note}</span>}<a className="link" href={`${base}/handovers/${h.id}/print`} target="_blank" rel="noreferrer">{t('safe.print')}</a></li>)}</ul>)}
      {dlg && <Handover base={base} place={s.goesTo} balance={s.balance} office={lastOffice(s.handovers)} onDone={() => { setDlg(false); safe.reload(); }} onClose={() => setDlg(false)} />}
    </div>
  );
}

/** Who received head office's cash the last time this branch handed it over there, if it ever did (the latest handover is first). */
const lastOffice = (hs: Safe['handovers']) => { const h = hs.find((x) => x.to === null); return { who: h?.receivedBy ?? '', title: h?.receivedByTitle ?? '' }; };
/** Who receives it is filled in: the person who keeps the cash account's cash, or whoever received head office's cash last time. */
function Handover({ base, place, balance, office: OFFICE, onDone, onClose }: { base: string; place: Place | null; balance: Amount; office: { who: string; title: string }; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const withStepUp = useStepUp();
  const keeper = place ? { who: place.keeper, title: place.title ?? '' } : OFFICE;
  const [amount, setAmount] = useState(balance.amount); const [there, setThere] = useState(!!place); const [who, setWho] = useState(keeper.who); const [title, setTitle] = useState(keeper.title); const [note, setNote] = useState('');
  const { busy, problem, run } = useAction();
  const choose = (v: boolean) => { const was = there ? keeper : OFFICE, now = v ? keeper : OFFICE; setThere(v); if (who === was.who && title === was.title) { setWho(now.who); setTitle(now.title); } };
  const partial = amount.trim() !== balance.amount;
  const go = async () => { if (await run(() => withStepUp(() => api('POST', `${base}/handovers`, { amount: amount.trim(), safeBefore: balance.amount, receivedByName: who.trim(), receivedByTitle: title.trim() || null, note: note.trim() || null, cashAccountId: there && place ? place.id : null, goesTo: place?.id ?? null })))) onDone(); };
  return (
    <Sheet title={t(place ? 'safe.handoverOther' : 'safe.handover')} onClose={onClose}>
      <p>{t('safe.inSafe')}: <strong>{money(balance)}</strong></p>
      {place && <fieldset className="stack"><legend>{t('safe.where')}</legend>
        <label className="check"><input type="radio" name="place" checked={there} onChange={() => choose(true)} /> <bdi>{place.name}</bdi></label>
        <label className="check"><input type="radio" name="place" checked={!there} onChange={() => choose(false)} /> {t('bk.headOffice')}</label></fieldset>}
      <label>{t('safe.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" /></label>
      <div className="grid2"><label>{t('safe.receivedBy')}<input value={who} onChange={(e) => setWho(e.target.value)} /></label><label>{t('safe.title2')}<input value={title} onChange={(e) => setTitle(e.target.value)} /></label></div>
      {partial && <label>{t('safe.why')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>}
      <p className="muted small">{t('safe.count')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || who.trim().length < 2 || !/^\d{1,9}(\.\d{1,2})?$/.test(amount.trim()) || (partial && note.trim().length < 3)} onClick={go}>{t('safe.confirm')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}
