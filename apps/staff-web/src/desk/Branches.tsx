import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { addDays, money } from '../lib/format.js';
import { navigate } from '../shell/router.js';
import { useAuth } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import type { ReservationDetail } from './types.js';
import { homeCountry } from '../lib/home.js';
import { useSourceCodes } from '../lib/sources.js';

/** Phase 1, work package A6: one screen that prices a stay at every branch and books any of them, and moving a booking to another branch (docs/opera-gap-analysis/01-phase-1-plan.md). */
interface Amount { amount: string; currency: string }
interface Option { roomType: { id: string; code: string; name: string }; plan: { id: string; code: string; name: string }; roomsLeft: number; bookable: boolean; totalExTax: Amount; quoteToken?: string; reasons: Array<{ code: string; message: string }> }
interface Branch { id: string; code: string; name: string; currency: string; businessDate: string; options: Option[]; problem: { code: string; message: string } | null }
interface GuestHit { id: string; fullName: string; phone: string | null }
const ik = () => ({ 'idempotency-key': `crs-${Math.random().toString(36).slice(2)}${Date.now()}` });

/** Open a booking at another branch: the app switches to that branch first, so the booking page reads from it. */
export function useOpenAt() {
  const { property, setPropertyId } = useAuth();
  return (propertyId: string, reservationId: string) => { if (property?.id !== propertyId) setPropertyId(propertyId); navigate(`/reservations/${reservationId}`); };
}

/** The "All branches" tab: the same stay priced at every branch the person may book at, side by side; book any of them here. */
export function AllBranches() {
  const { t, locale } = useT(); const { property } = useAuth();
  const today = property!.businessDate;
  const [f, setF] = useState({ arrival: today, nights: 1, adults: 2, children: 0, foreign: false });
  const [res, setRes] = useState<{ branches: Branch[]; withoutRights: number; arrival: string; departure: string } | null>(null);
  const [picked, setPicked] = useState<{ branch: Branch; option: Option } | null>(null);
  const [done, setDone] = useState<{ branch: Branch; id: string; conf: string } | null>(null);
  const a = useAction(); const openAt = useOpenAt();
  const search = async () => {
    setPicked(null); setDone(null);
    const x = await a.run(() => api<typeof res>('POST', '/v1/central/quotes', { arrival: f.arrival, departure: addDays(f.arrival, f.nights), adults: f.adults, children: f.children, residency: f.foreign ? 'NON_RESIDENT' : 'RESIDENT' }));
    if (x) setRes(x);
  };
  const cheapest = res ? res.branches.flatMap((b) => b.options.filter((o) => o.bookable).map((o) => BigInt(o.totalExTax.amount.replace('.', '')))).reduce<bigint | null>((m, v) => (m === null || v < m ? v : m), null) : null;
  return (
    <section className="card stack" aria-labelledby="h-crs">
      <h2 id="h-crs">{t('crs.title')}</h2>
      <p className="muted small">{t('crs.help')}</p>
      <div className="grid4">
        <label>{t('crs.arrival')}<input type="date" value={f.arrival} min={today} onChange={(e) => setF({ ...f, arrival: e.target.value })} /></label>
        <label>{t('crs.nights')}<input type="number" min={1} max={30} value={f.nights} onChange={(e) => setF({ ...f, nights: Math.max(1, Math.min(30, Number(e.target.value) || 1)) })} /></label>
        <label>{t('crs.adults')}<input type="number" min={1} max={20} value={f.adults} onChange={(e) => setF({ ...f, adults: Math.max(1, Number(e.target.value) || 1) })} /></label>
        <label>{t('crs.children')}<input type="number" min={0} max={20} value={f.children} onChange={(e) => setF({ ...f, children: Math.max(0, Number(e.target.value) || 0) })} /></label>
      </div>
      <label className="row"><input type="checkbox" checked={f.foreign} onChange={(e) => setF({ ...f, foreign: e.target.checked })} /> {t('crs.foreign')}</label>
      <div className="actions"><button className="primary" disabled={a.busy} onClick={search}>{t('crs.search')}</button></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {done && <p className="okbox" role="status">{t('crs.booked', { branch: done.branch.name, conf: done.conf })} <button className="link" onClick={() => openAt(done.branch.id, done.id)}>{t('crs.open', { branch: done.branch.name })}</button></p>}
      {res && (<>
        <p className="small">{t('crs.for', { from: new Date(`${res.arrival}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' }), nights: f.nights })}{res.withoutRights > 0 ? ` · ${t('crs.hidden', { n: res.withoutRights })}` : ''}</p>
        {res.branches.length === 0 && <p className="muted">{t('crs.none')}</p>}
        <div className="stack">{res.branches.map((b) => (
          <section key={b.id} className="card inner stack" aria-label={b.name}>
            <h3>{b.name} <span className="muted small">{b.code}</span></h3>
            {b.problem ? <p className="muted small">{t(`err.${b.problem.code}` as Key) === `err.${b.problem.code}` ? b.problem.message : t(`err.${b.problem.code}` as Key)}</p>
              : b.options.length === 0 ? <p className="muted small">{t('crs.full')}</p> : (
              <table className="tbl compact"><thead><tr><th>{t('crs.room')}</th><th>{t('crs.plan')}</th><th>{t('crs.left')}</th><th className="num">{t('crs.price')}</th><th /></tr></thead>
                <tbody>{b.options.map((o) => (
                  <tr key={`${o.roomType.id}:${o.plan.id}`}><td>{o.roomType.name}</td><td>{o.plan.name}</td><td>{o.bookable ? o.roomsLeft : t('crs.soldOut')}</td>
                    <td className="num" dir="ltr">{money(o.totalExTax)}{cheapest !== null && o.bookable && BigInt(o.totalExTax.amount.replace('.', '')) === cheapest ? <> <StatusBadge tone="ok" icon="check">{t('crs.cheapest')}</StatusBadge></> : null}</td>
                    <td>{o.bookable && o.quoteToken && <button className="small" aria-label={t('crs.bookAt', { room: o.roomType.name, branch: b.name })} onClick={() => { setPicked({ branch: b, option: o }); setDone(null); }}>{t('crs.book')}</button>}</td></tr>))}</tbody></table>)}
            {picked?.branch.id === b.id && <BookHere branch={b} option={picked.option} onClose={() => setPicked(null)} onDone={(id, conf) => { setPicked(null); setDone({ branch: b, id, conf }); }} />}
          </section>))}</div>
      </>)}
    </section>
  );
}

function BookHere({ branch, option, onClose, onDone }: { branch: Branch; option: Option; onClose: () => void; onDone: (id: string, conf: string) => void }) {
  const { t } = useT();
  const [q, setQ] = useState(''); const [hits, setHits] = useState<GuestHit[]>([]); const [guest, setGuest] = useState<GuestHit | null>(null);
  const [name, setName] = useState(''); const [phone, setPhone] = useState(''); const [source, setSource] = useState('PHONE'); const sourceCodes = useSourceCodes({ drop: ['WALK_IN', 'CRS'], ota: false });
  const a = useAction();
  useEffect(() => { if (q.trim().length < 3) { setHits([]); return; } const h = setTimeout(() => { api<{ items: GuestHit[] }>('GET', `/v1/guests/search?q=${encodeURIComponent(q.trim())}`).then((r) => setHits(r.items.slice(0, 5))).catch(() => setHits([])); }, 300); return () => clearTimeout(h); }, [q]);
  const ready = !!guest || name.trim().length >= 2;
  return (
    <fieldset className="stack"><legend>{t('crs.bookAt', { room: option.roomType.name, branch: branch.name })} · <span dir="ltr">{money(option.totalExTax)}</span></legend>
      {guest ? <p>{t('crs.guest')}: <strong>{guest.fullName}</strong>{guest.phone ? <> · <span dir="ltr">{guest.phone}</span></> : null} <button className="link small" onClick={() => setGuest(null)}>{t('crs.change')}</button></p> : (<>
        <label>{t('crs.find')}<input value={q} placeholder={t('crs.findHint')} onChange={(e) => setQ(e.target.value)} /></label>
        {hits.length > 0 && <ul className="plain small">{hits.map((h) => <li key={h.id}><button className="link" onClick={() => setGuest(h)}>{h.fullName}{h.phone ? ` · ${h.phone}` : ''}</button></li>)}</ul>}
        <p className="muted small">{t('crs.orNew')}</p>
        <div className="grid2">
          <label>{t('crs.name')}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
          <label>{t('crs.phone')}<input value={phone} inputMode="tel" dir="ltr" maxLength={20} onChange={(e) => setPhone(e.target.value)} /></label>
        </div></>)}
      <label>{t('crs.source')}<select value={source} onChange={(e) => setSource(e.target.value)}>{sourceCodes.map((s) => <option key={s} value={s}>{t(`src.${s}` as Key)}</option>)}</select></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={async () => {
        const who = guest ? { guestId: guest.id } : { guest: { fullName: name.trim(), ...(phone.trim() ? { phone: phone.trim() } : {}), nationality: homeCountry() } };
        const x = await a.run(() => api<{ id: string; confirmationNo: string }>('POST', `/v1/properties/${branch.id}/reservations`, { ...who, source, lines: [{ quoteToken: option.quoteToken }] }, ik()));
        if (x) onDone(x.id, x.confirmationNo);
      }}>{t('crs.confirm')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </fieldset>
  );
}

/** May this booking move to another branch? Only before the guests arrive, outside a group, for someone who may change bookings and works at more than one branch. */
export function mayMove(r: ReservationDetail, can: (p: string) => boolean, branches: number) {
  return can('reservation.modify') && branches > 1 && !r.group && r.lines.some((l) => l.status === 'CONFIRMED' || l.status === 'OPTION') && !r.lines.some((l) => l.status === 'CHECKED_IN' || l.status === 'CHECKED_OUT');
}

/** Move a booking to another branch: each room is priced there for the same dates and guests, the deposit goes along, and the booking here ends without a fee. */
export function MoveBranchSheet({ r, ours, onClose }: { r: ReservationDetail; /** The hotel has no room for the guest and moves them itself (05.09): no fee, and they pay no more than booked. */ ours?: boolean; onClose: () => void }) {
  const { t } = useT(); const { property, properties } = useAuth(); const openAt = useOpenAt();
  const others = properties.filter((p) => p.id !== property!.id && p.status === 'LIVE');
  const live = r.lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'OPTION');
  const [to, setTo] = useState(others[0]?.id ?? ''); const [opts, setOpts] = useState<Record<string, Option[]>>({}); const [pick, setPick] = useState<Record<string, string>>({});
  const [reason, setReason] = useState(ours ? t('ovs.reason0') : ''); const [done, setDone] = useState<{ id: string; conf: string; deposit: Amount | null; agentLeft: { name: string; amount: Amount } | null } | null>(null);
  const load = useAction(); const a = useAction(); const withStepUp = useStepUp();
  useEffect(() => {
    if (!to) return; setOpts({}); setPick({});
    void load.run(async () => {
      const all: Record<string, Option[]> = {}; const first: Record<string, string> = {};
      for (const l of live) {
        const q = await api<{ options: Option[] }>('POST', `/v1/properties/${to}/quotes`, { arrival: l.arrival, departure: l.departure, adults: l.adults, children: l.children, residency: r.residency, channel: r.channel });
        all[l.id] = q.options.filter((o) => o.bookable && o.quoteToken);
        const same = all[l.id]!.find((o) => o.roomType.code === l.roomType.code) ?? all[l.id]![0];
        if (same) first[l.id] = `${same.roomType.id}:${same.plan.id}`;
      }
      setOpts(all); setPick(first); return true;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [to]);
  const branch = others.find((p) => p.id === to);
  const ready = !!to && live.every((l) => pick[l.id]) && reason.trim().length >= 3;
  return (
    <Sheet title={t('mb.title', { conf: r.confirmationNo })} onClose={onClose}>
      {done ? (
        <div className="stack">
          <p className="okbox" role="status">{t('mb.done', { branch: branch?.name ?? '', conf: done.conf })}{done.deposit ? ` ${t('mb.depositMoved', { amount: money(done.deposit) })}` : ''}</p>
          {done.agentLeft && <p className="warnbox" role="note">{t('mb.agentLeft', { name: done.agentLeft.name, amount: money(done.agentLeft.amount) })}</p>}
          <div className="actions"><button className="primary" onClick={() => openAt(to, done.id)}>{t('crs.open', { branch: branch?.name ?? '' })}</button><button onClick={onClose}>{t('common.close')}</button></div>
        </div>
      ) : others.length === 0 ? <p className="muted">{t('mb.noBranch')}</p> : (
        <div className="stack">
          <p className="muted small">{t('mb.help')}</p>{ours && <p className="warnbox small">{t('ovs.branchHelp')}</p>}
          <label>{t('mb.to')}<select value={to} onChange={(e) => setTo(e.target.value)}>{others.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          <ErrorLine code={load.problem?.code} detail={load.problem?.detail} />
          {live.map((l) => (
            <label key={l.id}>{t('mb.room', { n: l.lineNo, type: l.roomType.name })}
              <select value={pick[l.id] ?? ''} onChange={(e) => setPick({ ...pick, [l.id]: e.target.value })}>
                <option value="">{load.busy ? t('mb.pricing') : (opts[l.id]?.length ? '—' : t('mb.noRoom'))}</option>
                {(opts[l.id] ?? []).map((o) => <option key={`${o.roomType.id}:${o.plan.id}`} value={`${o.roomType.id}:${o.plan.id}`}>{o.roomType.name} · {o.plan.name} · {money(o.totalExTax)}</option>)}
              </select>{ours && (() => { const o = (opts[l.id] ?? []).find((x) => `${x.roomType.id}:${x.plan.id}` === pick[l.id]); return o ? <span className="small">{t('ovs.bookedAt', { amount: money(l.total) })}{Number(o.totalExTax.amount) > Number(l.total.amount) ? ` ${t('ovs.takeOff', { amount: money({ amount: (Number(o.totalExTax.amount) - Number(l.total.amount)).toFixed(2), currency: l.total.currency }) })}` : ''}</span> : null; })()}</label>))}
          <label>{t('common.reason')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder={t('mb.reasonHint')} /></label>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={!ready || a.busy || load.busy} onClick={async () => {
            const lines = live.map((l) => ({ lineId: l.id, quoteToken: (opts[l.id] ?? []).find((o) => `${o.roomType.id}:${o.plan.id}` === pick[l.id])!.quoteToken! }));
            const x = await a.run(() => withStepUp(() => api<{ to: { reservationId: string; confirmationNo: string }; deposit: Amount | null; agentLeft: { name: string; amount: Amount } | null }>('POST', `/v1/properties/${property!.id}/reservations/${r.id}/move-branch`, { toPropertyId: to, lines, reason: reason.trim(), ...(ours ? { initiator: 'PROPERTY' } : {}) }, ik())));
            if (x) setDone({ id: x.to.reservationId, conf: x.to.confirmationNo, deposit: x.deposit, agentLeft: x.agentLeft ?? null });
          }}>{t('mb.move', { branch: branch?.name ?? '' })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
        </div>)}
    </Sheet>
  );
}
