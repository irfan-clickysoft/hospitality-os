import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { Link } from '../shell/router.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet, Spinner } from '../ui/kit.js';

interface Amount { amount: string; currency: string }
interface Account { id: string; name: string; keeperName: string; keeperTitle: string | null; currency: string; version: number; balance: Amount; ledger: { code: string; name: string } | null; branches: Array<{ id: string; name: string; since: string }> }
interface BranchRow { id: string; name: string; currency: string; businessDate: string; accountId: string | null; firstHandover: string | null }
interface List { items: Account[]; branches: BranchRow[] }
interface Moved { count: number; amount: Amount }

/** Cash that goes to somebody other than head office: who keeps it, which branches hand theirs over there and from which day, and what it holds now. */
export function CashAccounts() {
  const { t } = useT(); const { can } = useAuth(); const { problem, run } = useAction(); const setup = can('finance.setup');
  const [list, setList] = useState<List | null>(null); const [edit, setEdit] = useState<Account | 'new' | null>(null);
  const load = () => run(() => api<List>('GET', '/v1/cash-accounts')).then((r) => { if (r) setList(r); });
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  return (
    <section className="stack">
      <h3>{t('ca.title')}</h3><p className="muted">{t('ca.help')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!list ? !problem && <Spinner /> : <>
        {list.items.length === 0 && <p className="muted">{t('ca.none')}</p>}
        {list.items.map((a) => (
          <div key={a.id} className="card inner stack">
            <div className="row between"><strong><bdi>{a.name}</bdi></strong><strong dir="ltr">{money(a.balance)}</strong></div>
            <p className="small">{t('ca.keeper')}: <bdi>{a.keeperName}{a.keeperTitle ? ` (${a.keeperTitle})` : ''}</bdi>{a.ledger ? ` · ${t('fin.ledgerIs')} ${a.ledger.code}` : ''}</p>
            <p className="small">{a.branches.length ? a.branches.map((b) => t('ca.fromSince', { b: b.name, d: b.since })).join(', ') : t('ca.noBranches')}</p>
            <div className="row wrap"><Link to={`/finance?tab=cashbook&account=${a.id}`}>{t('ca.openBook')}</Link>{setup && <button onClick={() => setEdit(a)}>{t('ca.change')}</button>}</div>
          </div>))}
        {setup && <div className="actions"><button onClick={() => setEdit('new')}>{t('ca.add')}</button></div>}
        {edit && <AccountSheet of={edit === 'new' ? null : edit} branches={list.branches} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); void load(); }} />}
      </>}
    </section>
  );
}

function AccountSheet({ of, branches, onClose, onSaved }: { of: Account | null; branches: BranchRow[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useT(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction(); const [closing, setClosing] = useState(false);
  const [f, setF] = useState({ name: of?.name ?? '', keeperName: of?.keeperName ?? '', keeperTitle: of?.keeperTitle ?? '' });
  const [since, setSince] = useState<Record<string, string>>(Object.fromEntries((of?.branches ?? []).map((b) => [b.id, b.since])));
  const [moved, setMoved] = useState<Record<string, { comes: Moved; back: Moved }>>({});
  const chosen = Object.entries(since); const free = branches.filter((b) => !b.accountId || b.accountId === of?.id);
  // what the date does to the handovers already recorded, said before it is saved
  useEffect(() => {
    let on = true;
    void Promise.all(chosen.filter(([, d]) => d).map(async ([id, d]) => [id, await api<{ comes: Moved; back: Moved }>('GET', `/v1/cash-accounts/earlier?branchId=${id}&since=${d}${of ? `&accountId=${of.id}` : ''}`)] as const)).then((r) => { if (on) setMoved(Object.fromEntries(r)); }).catch(() => { if (on) setMoved({}); });
    return () => { on = false; };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [JSON.stringify(since)]);
  const tick = (b: BranchRow) => { const { [b.id]: was, ...rest } = since; setSince(was === undefined ? { ...since, [b.id]: b.firstHandover ?? b.businessDate } : rest); };
  const valid = f.name.trim().length >= 2 && f.keeperName.trim().length >= 2 && chosen.every(([, d]) => d);
  const save = async () => {
    const body = { name: f.name, keeperName: f.keeperName, keeperTitle: f.keeperTitle, branches: chosen.map(([id, d]) => ({ id, since: d })) };
    if (await run(() => withStepUp(() => (of ? api('PUT', `/v1/cash-accounts/${of.id}`, { ...body, version: of.version }) : api('POST', '/v1/cash-accounts', body))))) onSaved();
  };
  return (
    <Sheet title={of ? of.name : t('ca.add')} onClose={onClose} sticky>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (valid) void save(); }}>
        <label>{t('ca.name')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} required placeholder={t('ca.nameEg')} /></label>
        <div className="grid2"><label>{t('ca.keeper')}<input value={f.keeperName} onChange={(e) => setF({ ...f, keeperName: e.target.value })} maxLength={120} required /></label>
          <label>{t('ca.keeperTitle')}<input value={f.keeperTitle} onChange={(e) => setF({ ...f, keeperTitle: e.target.value })} maxLength={80} /></label></div>
        <fieldset className="stack"><legend>{t('ca.which')}</legend>
          {free.map((b) => { const d = since[b.id]; const m = moved[b.id]; return (
            <div key={b.id} className="stack">
              <label className="check"><input type="checkbox" checked={d !== undefined} onChange={() => tick(b)} /> <bdi>{b.name}</bdi></label>
              {d !== undefined && <><label>{t('ca.since', { b: b.name })}<input type="date" value={d} max={b.businessDate} onChange={(e) => setSince({ ...since, [b.id]: e.target.value })} dir="ltr" required /></label>
                {m && m.comes.count > 0 && <p className="okbox">{t('ca.comes', { n: m.comes.count, a: money(m.comes.amount) })}</p>}
                {m && m.back.count > 0 && <p className="warnbox">{t('ca.back', { n: m.back.count, a: money(m.back.amount) })}</p>}</>}
            </div>); })}
          {branches.length > free.length && <p className="muted small">{t('ca.taken', { b: branches.filter((b) => !free.includes(b)).map((b) => b.name).join(', ') })}</p>}
        </fieldset>
        <p className="muted small">{t('ca.others')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
        {of && (closing
          ? <div className="card inner stack"><p>{t('ca.closeHelp')}</p><div className="actions"><button type="button" onClick={() => setClosing(false)}>{t('common.back')}</button><button type="button" className="danger" disabled={busy} onClick={async () => { if (await run(() => withStepUp(() => api('POST', `/v1/cash-accounts/${of.id}/close`, { version: of.version })))) onSaved(); }}>{t('ca.close')}</button></div></div>
          : <button type="button" className="link" onClick={() => setClosing(true)}>{t('ca.close')}</button>)}
      </form>
    </Sheet>
  );
}
