import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { ErrorLine } from '../ui/kit.js';

interface Amount { amount: string; currency: string }
export interface Rate { pct: string; fixed: Amount }
export interface Rates { card: Rate | null; wallet: Rate | null }

const pctRe = /^\d{1,2}(\.\d{1,3})?$/;
const amountRe = /^\d{1,13}(\.\d{1,2})?$/;
const plain = (a: Amount) => a.amount.replace(/\.00$/, '');

/** One rate in words: "1.93%", "1% + PKR 5 a payment", or "not set". */
export function rateText(r: Rate | null, t: ReturnType<typeof useT>['t']): string {
  if (!r) return t('stl.rateNone');
  return Number(r.fixed.amount) > 0 ? t('stl.ratePlus', { p: r.pct, a: `${r.fixed.currency} ${plain(r.fixed)}` }) : `${r.pct}%`;
}

/**
 * What the bank or gateway keeps of each payment into a card machine, gateway or wallet account: a percentage and an optional fixed amount per payment,
 * one pair for cards and one for wallets and bank accounts (a gateway charges them differently). Settling a deposit checks the fee kept against these.
 */
export function FeeRates({ accountId, onSaved }: { accountId: string; onSaved?: (r: Rates) => void }) {
  const { t } = useT(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction();
  const [rates, setRates] = useState<(Rates & { currency: string }) | null>(null);
  const [f, setF] = useState({ cardPct: '', cardFixed: '', walletPct: '', walletFixed: '' });
  const [saved, setSaved] = useState(false);
  const fill = (r: Rates & { currency: string }) => { setRates(r); setF({ cardPct: r.card?.pct ?? '', cardFixed: r.card && Number(r.card.fixed.amount) > 0 ? plain(r.card.fixed) : '', walletPct: r.wallet?.pct ?? '', walletFixed: r.wallet && Number(r.wallet.fixed.amount) > 0 ? plain(r.wallet.fixed) : '' }); };
  useEffect(() => { void run(() => api<Rates & { currency: string }>('GET', `/v1/card-settlements/fees/${accountId}`)).then((r) => r && fill(r)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [accountId]);
  const one = (pct: string, fixed: string) => (pct.trim() ? { pct: pct.trim(), fixed: fixed.trim() || '0' } : null);
  const bad = (pct: string, fixed: string) => (!!pct.trim() && (!pctRe.test(pct.trim()) || Number(pct) >= 100)) || (!!fixed.trim() && !amountRe.test(fixed.trim())) || (!pct.trim() && !!fixed.trim());
  const invalid = bad(f.cardPct, f.cardFixed) || bad(f.walletPct, f.walletFixed);
  const save = async () => {
    setSaved(false);
    const r = await run(() => withStepUp(() => api<Rates & { currency: string }>('PUT', `/v1/card-settlements/fees/${accountId}`, { card: one(f.cardPct, f.cardFixed), wallet: one(f.walletPct, f.walletFixed) })));
    if (r) { fill(r); setSaved(true); onSaved?.(r); }
  };
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => { setSaved(false); setF({ ...f, [k]: e.target.value }); };
  const mayEdit = useAuth().can('finance.setup');
  return (
    <fieldset className="guestcard stack"><legend>{t('stl.fees')}</legend>
      <p className="muted small">{t('stl.feesHelp')}</p>
      {!rates ? null : mayEdit ? (<>
        <div className="grid2">
          <label>{t('stl.cardPct')}<input inputMode="decimal" dir="ltr" value={f.cardPct} onChange={set('cardPct')} placeholder="1.93" /></label>
          <label>{t('stl.fixed', { c: rates.currency })}<input inputMode="decimal" dir="ltr" value={f.cardFixed} onChange={set('cardFixed')} placeholder="0" /></label>
        </div>
        <div className="grid2">
          <label>{t('stl.walletPct')}<input inputMode="decimal" dir="ltr" value={f.walletPct} onChange={set('walletPct')} placeholder="1.5" /></label>
          <label>{t('stl.fixed', { c: rates.currency })}<input inputMode="decimal" dir="ltr" value={f.walletFixed} onChange={set('walletFixed')} placeholder="0" /></label>
        </div>
        <p className="muted small">{t('stl.feesBlank')}</p>
        {invalid && <p className="error small">{t('stl.feesBad')}</p>}
        <div className="actions"><button type="button" disabled={busy || invalid} onClick={() => void save()}>{t('stl.saveFees')}</button>{saved && <span className="muted small" role="status">{t('stl.feesSaved')}</span>}</div>
      </>) : (
        <dl className="summary"><div><dt>{t('stl.cardRate')}</dt><dd>{rateText(rates.card, t)}</dd></div><div><dt>{t('stl.walletRate')}</dt><dd>{rateText(rates.wallet, t)}</dd></div></dl>
      )}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </fieldset>
  );
}
