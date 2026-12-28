import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money } from '../lib/format.js';
import { bookingLink } from '../lib/booking-link.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Badge, Chip, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { Amount } from './types.js';

/**
 * Phase 2 D4 slice 5 (18.18): the income audit. The morning after, finance or a manager goes through the closed day: the figures, and the lines that
 * deserve a second look. Each line is marked as checked, or as corrected with what was done (the correction itself is made on the open day, the usual way).
 * When nothing is left, the day is signed off. A day reopened and closed again is gone through again.
 */
const KINDS = ['REVERSALS', 'ADJUSTMENTS', 'DISCOUNTS', 'FREE_NIGHTS', 'NO_ROOM_CHARGE', 'PAID_OUTS', 'PENDING_PAYMENTS', 'CASHIER_VARIANCE', 'OPEN_BALANCES'] as const;
interface MarkV { outcome: 'CHECKED' | 'CORRECTED'; note: string | null; by: string | null; at: string }
interface Line { ref: string; title: string; code: string | null; amount: Amount | null; detail: string | null; by: string | null; reservationId: string | null; confirmationNo: string | null; guest: string | null; room: string | null; mark: MarkV | null }
interface Check { kind: (typeof KINDS)[number]; whole: MarkV | null; items: Line[]; open: number }
interface SignV { by: string | null; at: string; note: string | null; flagged: number; corrected: number }
interface Day {
  businessDate: string; closedAt: string; closedBy: string | null; closedAutomatically: boolean; flagged: number; open: number; canSignOff: boolean; signedOff: SignV | null; earlierSignOffs: SignV[]; checks: Check[];
  figures: { occupancy: { roomsAvailable: number; roomsSold: number; occupancyPct: number }; revenue: { room: Amount; fees: Amount; other: Amount; adr: Amount; revPar: Amount }; tax: Amount;
    movement: { arrivals: number; departures: number; inHouse: number; noShows: number; cancellations: number }; ledger: { guestLedger: Amount; advanceDeposits: Amount }; paymentsByTender: Record<string, Amount>; cashierVariance: Amount };
}
interface Days { items: Array<{ businessDate: string; signedOff: { at: string; by: string | null; flagged: number; corrected: number } | null }> }

export function IncomeAudit() {
  const { t } = useT();
  const { property } = useAuth();
  const base = `/v1/properties/${property!.id}/income-audit`;
  const days = useLive<Days>(base, 60_000);
  const [date, setDate] = useState<string | null>(null);
  useEffect(() => { if (!date && days.data?.items.length) setDate((days.data.items.find((d) => !d.signedOff) ?? days.data.items[0]!).businessDate); }, [days.data, date]);
  if (!days.data) return <Waiting on={days} />;
  return (
    <section>
      <h2>{t('ia.title')}</h2>
      <p className="muted small">{t('ia.help')}</p>
      {days.data.items.length === 0 ? <p className="muted">{t('ia.none')}</p> : (
        <div className="chips" role="group" aria-label={t('ia.days')}>
          {days.data.items.map((d) => (
            <Chip key={d.businessDate} active={d.businessDate === date} onClick={() => setDate(d.businessDate)}>{d.businessDate} · {d.signedOff ? t('ia.signedShort') : t('ia.waitingShort')}</Chip>
          ))}
        </div>
      )}
      {date && <DayView key={date} base={base} date={date} onSigned={() => days.reload()} />}
    </section>
  );
}

function DayView({ base, date, onSigned }: { base: string; date: string; onSigned: () => void }) {
  const { t, locale } = useT();
  const { property } = useAuth();
  const live = useLive<Day>(`${base}/${date}`, 120_000);
  const [day, setDay] = useState<Day | null>(null);
  const [edit, setEdit] = useState<{ kind: string; ref: string } | null>(null); const [note, setNote] = useState(''); const [signNote, setSignNote] = useState('');
  const a = useAction();
  useEffect(() => { if (live.data) setDay(live.data); }, [live.data]);
  if (!day) return <Waiting on={live} />;
  const when = (iso: string) => dateTime(iso, locale, property!.timezone);
  const mark = async (kind: string, ref: string, outcome: 'CHECKED' | 'CORRECTED', why?: string) => {
    const r = await a.run(() => api<Day>('POST', `${base}/${date}/marks`, { kind, ref, outcome, ...(why?.trim() ? { note: why.trim() } : {}) }));
    if (r) { setDay(r); setEdit(null); setNote(''); }
  };
  const sign = async () => { const r = await a.run(() => api<Day>('POST', `${base}/${date}/sign-off`, signNote.trim() ? { note: signNote.trim() } : {})); if (r) { setDay(r); onSigned(); } };
  const done = !!day.signedOff;
  const f = day.figures;
  const row = (k: string, v: string) => <div className="row between" key={k}><span>{k}</span><strong>{v}</strong></div>;
  const codeName = (c: Check, l: Line) => {
    if (!l.code) return null;
    if (c.kind === 'PENDING_PAYMENTS') { const [m, rej] = l.code.split(':'); return `${t(`pay.m.${m}` as Key) === `pay.m.${m}` ? m : t(`pay.m.${m}` as Key)}${rej ? ` · ${t('ia.rejected')}` : ` · ${t('ia.toVerify')}`}`; }
    if (l.code === 'DAY_USE') return t('ia.dayUse');
    if (l.code === 'REVIEWED') return t('ia.reviewed');
    return null;
  };
  const clean = day.checks.filter((c) => c.items.length === 0);
  return (
    <div className="stack">
      <div className="card stack">
        <div className="row between"><strong className="big">{day.businessDate}</strong>{done ? <Badge tone="clean">{t('ia.signedShort')}</Badge> : <Badge tone="warn">{t('ia.left', { n: day.open })}</Badge>}</div>
        <p className="muted small">{t(day.closedAutomatically ? 'ia.closedAuto' : 'ia.closed', { when: when(day.closedAt), name: day.closedBy ?? '' })}</p>
      </div>
      <details className="card inner"><summary><strong>{t('ia.figures')}</strong></summary>
        <div className="stack small">
          {row(t('au.occupancy'), `${f.occupancy.occupancyPct}% (${f.occupancy.roomsSold}/${f.occupancy.roomsAvailable})`)}
          {row(t('au.roomRevenue'), money(f.revenue.room))}{row(t('au.adr'), money(f.revenue.adr))}{row(t('au.fees'), money(f.revenue.fees))}{row(t('au.other'), money(f.revenue.other))}
          {row(t('ia.tax'), money(f.tax))}{row(t('au.guestLedger'), money(f.ledger.guestLedger))}{row(t('au.deposits'), money(f.ledger.advanceDeposits))}{row(t('cash.variance'), money(f.cashierVariance))}
          {Object.entries(f.paymentsByTender).map(([k, v]) => row(t(`au.tender.${k}` as Key) === `au.tender.${k}` ? k : t(`au.tender.${k}` as Key), money(v)))}
        </div>
      </details>
      {clean.length > 0 && <p className="ok small">✓ {t('ia.clean')} {clean.map((c) => t(`ia.k.${c.kind}` as Key)).join(' · ')}</p>}
      {day.checks.filter((c) => c.items.length > 0).map((c) => (
        <section key={c.kind} className={`card stack${c.open ? ' blocking' : ''}`} aria-label={t(`ia.k.${c.kind}` as Key)}>
          <div className="row between"><h3>{t(`ia.k.${c.kind}` as Key)}</h3><Badge tone={c.open ? 'warn' : 'clean'}>{c.open ? t('ia.left', { n: c.open }) : t('ia.allChecked')}</Badge></div>
          <p className="muted small">{t(`ia.h.${c.kind}` as Key)}</p>
          {c.whole && <p className="small ok">{t('ia.wholeChecked', { name: c.whole.by ?? '' })}{c.whole.note ? ` “${c.whole.note}”` : ''}</p>}
          {!done && !c.whole && c.open > 1 && <div className="actions"><button className="small" disabled={a.busy} onClick={() => mark(c.kind, '*', 'CHECKED')}>{t('ia.checkAll', { n: c.items.length })}</button></div>}
          <ul className="plain rows">{c.items.map((l) => {
            const m = l.mark ?? c.whole;
            const editing = edit?.kind === c.kind && edit.ref === l.ref;
            return (
              <li key={l.ref} className="stack small" aria-label={`${t(`ia.k.${c.kind}` as Key)}: ${l.title}`}>
                <div className="row between">
                  <span>
                    <strong>{l.title}</strong>{l.room ? ` · ${t('ia.room', { room: l.room })}` : ''}
                    {l.reservationId && l.confirmationNo && <> · <Link to={bookingLink(l.reservationId)}>{l.confirmationNo}</Link></>}
                    {codeName(c, l) && <span className="muted"> · {codeName(c, l)}</span>}
                  </span>
                  {l.amount && <strong>{money(l.amount)}</strong>}
                </div>
                {(l.detail || l.by) && <span className="muted">{[l.detail, l.by ? t('ia.by', { name: l.by }) : null].filter(Boolean).join(' · ')}</span>}
                {m && <span className={m.outcome === 'CORRECTED' ? 'warnbox' : 'ok'}>{t(m.outcome === 'CORRECTED' ? 'ia.wasCorrected' : 'ia.wasChecked', { name: m.by ?? '' })}{m.note && m !== c.whole ? ` “${m.note}”` : ''}</span>}
                {!done && !editing && (!l.mark || l.mark.outcome !== 'CHECKED' || c.whole) && (
                  <div className="actions">
                    {!l.mark && <button className="small" disabled={a.busy} onClick={() => mark(c.kind, l.ref, 'CHECKED')}>{t('ia.markChecked')}</button>}
                    <button className="small" disabled={a.busy} onClick={() => { setEdit({ kind: c.kind, ref: l.ref }); setNote(''); }}>{t('ia.markCorrected')}</button>
                  </div>
                )}
                {editing && (
                  <div className="stack">
                    <label>{t('ia.whatDone')}<input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('ia.whatDoneEg')} /></label>
                    <div className="actions">
                      <button className="primary small" disabled={a.busy || note.trim().length < 3} onClick={() => mark(c.kind, l.ref, 'CORRECTED', note)}>{t('ia.saveCorrection')}</button>
                      <button className="small" onClick={() => setEdit(null)}>{t('common.cancel')}</button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}</ul>
        </section>
      ))}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {done ? (
        <div className="card ok stack" role="status">
          <strong>{t('ia.signed', { name: day.signedOff!.by ?? '', when: when(day.signedOff!.at) })}</strong>
          <span>{t('ia.signedCounts', { n: day.signedOff!.flagged, c: day.signedOff!.corrected })}</span>
          {day.signedOff!.note && <span>“{day.signedOff!.note}”</span>}
        </div>
      ) : (
        <div className="card stack">
          <strong>{t('ia.signOff')}</strong>
          <p className="small muted">{day.open ? t('ia.signNotYet', { n: day.open }) : day.flagged ? t('ia.signReady', { n: day.flagged }) : t('ia.signNothing')}</p>
          <label>{t('ia.signNote')}<input value={signNote} onChange={(e) => setSignNote(e.target.value)} /></label>
          <div className="actions"><button className="primary" disabled={a.busy || !day.canSignOff} onClick={sign}>{t('ia.signButton')}</button></div>
        </div>
      )}
      {day.earlierSignOffs.length > 0 && <p className="muted small">{t('ia.earlier')} {day.earlierSignOffs.map((s) => t('ia.earlierOne', { name: s.by ?? '', when: when(s.at) })).join(' · ')}</p>}
    </div>
  );
}
