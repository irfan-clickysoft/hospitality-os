import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { Chip } from '../ui/kit.js';

const KINDS = ['AC', 'WATER', 'POWER', 'TV_WIFI', 'LOCK', 'CLEANING', 'SUPPLIES', 'NOISE', 'OTHER'] as const;
type Kind = (typeof KINDS)[number];
export interface ProblemItem {
  id: string; ref: string; kind: Kind; room: string | null; description: string; urgent: boolean; status: 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';
  reportedAt: string; resolvedAt: string | null; message: string | null; messageAt: string | null; canSayStillWrong: boolean;
}
export interface ProblemsState { canReport: boolean; rooms: Array<{ id: string; roomNumber: string }>; items: ProblemItem[] }

const errText = (t: (k: Key) => string, e: unknown) => {
  if (!(e instanceof ApiError)) return t('err.generic');
  const k = `pr.err.${e.code}` as Key; const own = t(k);
  return own !== k ? own : (e.message || t('err.generic'));
};

/**
 * "Something not right?" on the guest's booking page. While they are checked in the guest says what is wrong, in which room, and whether it is
 * urgent; the front desk is told at once. Their reports stay listed with where each one stands and what the hotel has written back, and one
 * marked resolved can be sent back as still not right.
 */
export function ProblemsBlock({ token, data, onChange }: { token: string; data: ProblemsState; onChange: (x: ProblemsState) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false); const [done, setDone] = useState<{ ref?: string; again?: boolean } | null>(null);
  const base = `/v1/guest/booking/${token}/problems`;
  const waiting = data.items.some((x) => x.status !== 'RESOLVED');
  useEffect(() => {                                                                 // while something is being looked at, check for the hotel's reply now and then
    if (!waiting) return undefined;
    const id = setInterval(() => { api<{ items: ProblemItem[] }>('GET', base).then((r) => onChange({ ...data, items: r.items })).catch(() => undefined); }, 30_000);
    return () => clearInterval(id);
  }, [waiting, base, data, onChange]);
  return (
    <section className="gb-block noprint" aria-labelledby="gb-pr"><h2 id="gb-pr">{t('pr.title')}</h2>
      {done && <p className="okbox" role="status">{done.ref ? t('pr.sent', { ref: done.ref }) : t('pr.reopened')}</p>}
      {data.canReport && (open
        ? <ReportForm base={base} rooms={data.rooms} onClose={() => setOpen(false)} onSent={(ref, items) => { setOpen(false); setDone({ ref }); onChange({ ...data, items }); }} />
        : <div className="stack"><p className="muted">{t('pr.intro')}</p><div className="actions"><button className="primary" onClick={() => { setDone(null); setOpen(true); }}>{t('pr.report')}</button></div></div>)}
      {data.items.length > 0 && (
        <div className="stack" aria-labelledby="gb-pr-mine"><h3 id="gb-pr-mine">{t('pr.yours')}</h3>
          {data.items.map((x) => <ReportCard key={x.id} base={base} x={x} onChange={(items) => { setDone({ again: true }); onChange({ ...data, items }); }} />)}
        </div>)}
    </section>
  );
}

function ReportForm({ base, rooms, onSent, onClose }: { base: string; rooms: ProblemsState['rooms']; onSent: (ref: string, items: ProblemItem[]) => void; onClose: () => void }) {
  const { t } = useT();
  const [kind, setKind] = useState<Kind | null>(null); const [room, setRoom] = useState(rooms.length === 1 ? rooms[0]!.id : '');
  const [text, setText] = useState(''); const [urgent, setUrgent] = useState(false); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const send = async () => {
    setBusy(true); setErr(null);
    try {
      const r = await api<{ ref: string; items: ProblemItem[] }>('POST', base, { kind, description: text.trim(), urgent, ...(rooms.length > 1 ? { reservationRoomId: room } : {}) });
      onSent(r.ref, r.items);
    } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  return (
    <div className="card inner stack">
      <fieldset className="stack"><legend>{t('pr.what')}</legend>
        <div className="chips" role="group" aria-label={t('pr.what')}>{KINDS.map((k) => <Chip key={k} active={kind === k} onClick={() => setKind(k)}>{t(`pr.k.${k}` as Key)}</Chip>)}</div>
      </fieldset>
      {rooms.length > 1 && <label>{t('pr.room')}<select value={room} onChange={(e) => setRoom(e.target.value)}><option value="">—</option>{rooms.map((r) => <option key={r.id} value={r.id}>{t('pr.roomN', { n: r.roomNumber })}</option>)}</select></label>}
      <label>{t('pr.describe')}<textarea rows={3} maxLength={1000} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <label className="row"><input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} /> {t('pr.urgent')}</label>
      {err && <p className="warnbox" role="alert">{err}</p>}
      <div className="actions">
        <button className="primary" disabled={busy || !kind || text.trim().length < 3 || (rooms.length > 1 && !room)} onClick={send}>{t('pr.send')}</button>
        <button onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </div>
  );
}

function ReportCard({ base, x, onChange }: { base: string; x: ProblemItem; onChange: (items: ProblemItem[]) => void }) {
  const { t, locale } = useT();
  const [again, setAgain] = useState<string | null>(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const when = (iso: string) => new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const tone = x.status === 'RESOLVED' ? 'ok' : 'badge warn';
  const send = async () => {
    if (again === null) return;
    setBusy(true); setErr(null);
    try { const r = await api<{ items: ProblemItem[] }>('POST', `${base}/${x.id}/still-wrong`, { note: again.trim() }); setAgain(null); onChange(r.items); } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  return (
    <div className="card inner stack small" data-report={x.ref}>
      <div className="row between"><strong>{t(`pr.k.${x.kind}` as Key)}{x.urgent ? ` · ${t('pr.urgentTag')}` : ''}</strong><span className={tone} role="status">{t(`pr.s.${x.status}` as Key)}</span></div>
      <span className="muted"><span dir="ltr">{x.ref}</span> · {when(x.reportedAt)}{x.room ? ` · ${t('pr.roomN', { n: x.room })}` : ''}</span>
      <p>{x.description}</p>
      {x.message && <p className="okbox"><strong>{t('pr.fromHotel')}:</strong> {x.message}</p>}
      {err && <p className="warnbox" role="alert">{err}</p>}
      {x.canSayStillWrong && (again === null
        ? <div className="actions"><button onClick={() => setAgain('')}>{t('pr.stillWrong')}</button></div>
        : (<><label>{t('pr.stillWrongLabel')}<textarea rows={2} maxLength={500} value={again} onChange={(e) => setAgain(e.target.value)} /></label>
          <div className="actions"><button className="primary" disabled={busy || again.trim().length < 3} onClick={send}>{t('pr.stillWrongSend')}</button><button onClick={() => setAgain(null)}>{t('common.cancel')}</button></div></>))}
    </div>
  );
}
