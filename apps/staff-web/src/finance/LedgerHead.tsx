import { useState, type ReactNode } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { Link } from '../shell/router.js';
import { ErrorLine } from '../ui/kit.js';

export interface LedgerAcct { id: string; code: string; name: string; type: string }
/** What the entry screens get from the server while ledger posting is on (null while it is off). */
export interface Ledger { from: string; expense: LedgerAcct[]; other: LedgerAcct[]; defaults: { EXPENSE: string | null; RECEIPT: string | null } }
/** Where one entry stands in the ledger. */
export interface LedgerInfo { voucher: { id: string; number: string | null } | null; account: { id: string; code: string; name: string } | null; waiting: boolean }

const ORDER: Record<'EXPENSE' | 'RECEIPT', string[]> = { EXPENSE: ['EXPENSE', 'ASSET', 'LIABILITY', 'EQUITY', 'REVENUE'], RECEIPT: ['REVENUE', 'EQUITY', 'LIABILITY', 'ASSET', 'EXPENSE'] };
/** Posting is on for this date: the entry needs its ledger account. */
export const postsOn = (l: Ledger | null | undefined, date: string): l is Ledger => !!l && date >= l.from;
/** The account preselected: the one named like the category typed before, else the default. */
export function headDefault(l: Ledger, kind: 'EXPENSE' | 'RECEIPT', category?: string | null) {
  const all = [...l.expense, ...l.other]; const c = category?.trim().toLowerCase();
  return (c && all.find((a) => a.name.toLowerCase() === c)?.id) || l.defaults[kind] || (kind === 'EXPENSE' ? l.expense[0]?.id : l.other[0]?.id) || '';
}
export const headName = (l: Ledger, id: string) => [...l.expense, ...l.other].find((a) => a.id === id)?.name;

/** The expense head (for an expense) or what the money was for (for a receipt): the ledger accounts, grouped, names first. */
export function HeadPicker({ ledger, kind, value, onChange, label }: { ledger: Ledger; kind: 'EXPENSE' | 'RECEIPT'; value: string; onChange: (id: string) => void; label?: string }) {
  const { t } = useT();
  const all = [...ledger.expense, ...ledger.other];
  return (
    <label>{label ?? (kind === 'EXPENSE' ? t('led.head') : t('led.receivedFor'))}
      <select value={value} onChange={(e) => onChange(e.target.value)} required>
        {ORDER[kind].map((g) => { const rows = all.filter((a) => a.type === g); return rows.length ? <optgroup key={g} label={t(`led.grp.${g}` as Key)}>{rows.map((a) => <option key={a.id} value={a.id}>{a.name} · {a.code}</option>)}</optgroup> : null; })}
      </select>
      <small className="muted">{kind === 'EXPENSE' ? t('led.headHelp') : t('led.receivedForHelp')}</small>
    </label>
  );
}

const Fact = ({ k, children }: { k: string; children: ReactNode }) => <div><dt>{k}</dt><dd>{children}</dd></div>;
/** On an entry's sheet: its ledger account and voucher, whether it is still waiting to post, and correcting the head. */
export function LedgerFacts({ info, ledger, kind, entryId, canFix, canSeeVouchers, onDone }: { info: LedgerInfo | null | undefined; ledger: Ledger | null | undefined; kind: 'EXPENSE' | 'RECEIPT' | 'TRANSFER'; entryId: string; canFix: boolean; canSeeVouchers: boolean; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [to, setTo] = useState(info?.account?.id ?? ''); const [open, setOpen] = useState(false);
  if (!info) return null;
  const v = info.voucher;
  return (
    <>
      {(info.account || v) && (
        <dl className="summary">
          {info.account && <Fact k={t('led.account')}>{info.account.name} <span className="muted" dir="ltr">({info.account.code})</span></Fact>}
          {v && <Fact k={t('led.voucher')}>{canSeeVouchers ? <Link to={`/finance?tab=vouchers&open=${v.id}`} dir="ltr">{v.number}</Link> : <span dir="ltr">{v.number}</span>}</Fact>}
        </dl>)}
      {info.waiting && <p className="warnbox small">{t('led.waiting')}</p>}
      {canFix && ledger && kind !== 'TRANSFER' && (open
        ? <form className="card inner stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('PUT', `/v1/books/entries/${entryId}/account`, { accountId: to }))) onDone(); }}>
            <h3>{t('led.change')}</h3><p className="muted small">{v ? t('led.changeHelpPosted') : t('led.changeHelp')}</p>
            <HeadPicker ledger={ledger} kind={kind} value={to} onChange={setTo} />
            <ErrorLine code={problem?.code} detail={problem?.detail} />
            <div className="actions"><button type="button" onClick={() => setOpen(false)}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !to || to === info.account?.id}>{t('led.changeSave')}</button></div>
          </form>
        : <div className="actions"><button type="button" onClick={() => { setTo(info.account?.id ?? headDefault(ledger, kind)); setOpen(true); }}>{t('led.change')}</button></div>)}
    </>
  );
}
