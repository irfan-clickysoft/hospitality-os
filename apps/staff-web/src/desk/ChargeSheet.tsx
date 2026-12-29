import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { lineTotal, readAmount, readQuantity } from '../lib/amount.js';
import { money, newKey, houseCurrency } from '../lib/format.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';

const CODES = ['FNB', 'FNB_DIGITAL', 'LAUNDRY', 'TRANSPORT_OWNED', 'TRANSPORT_THIRDPARTY', 'MINIBAR', 'MISC'] as const;
export function ChargeSheet({ folioId, currency = houseCurrency(), onDone, onClose }: { folioId: string; currency?: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const { property } = useAuth();
  const [code, setCode] = useState<(typeof CODES)[number]>('FNB'); const [amount, setAmount] = useState(''); const [qty, setQty] = useState('1'); const [desc, setDesc] = useState('');
  const { busy, problem, run } = useAction();
  const price = readAmount(amount); const n = readQuantity(qty);
  const body = { txnCode: code, amount: price, quantity: n, description: desc.trim() || t(`chg.${code}` as Key) };
  // one key for one charge: pressed again after the connection dropped, the server gives the first answer instead of adding it twice. Anything changed is another charge
  const [key, setKey] = useState({ k: newKey(), of: '' });
  const submit = async () => {
    const of = JSON.stringify(body); const k = key.of && key.of !== of ? newKey() : key.k; setKey({ k, of });
    const r = await run(() => api('POST', `/v1/properties/${property!.id}/folios/${folioId}/charges`, body, { 'idempotency-key': k }));
    if (r) { onDone(); onClose(); }
  };
  return (
    <Sheet title={t('chg.title')} onClose={onClose}>
      <label>{t('chg.kind')}<select value={code} onChange={(e) => setCode(e.target.value as typeof code)}>{CODES.map((c) => <option key={c} value={c}>{t(`chg.${c}` as Key)}</option>)}</select></label>
      <div className="grid2"><label>{t('chg.unit')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" autoFocus /></label><label>{t('chg.qty')}<input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} dir="ltr" /></label></div>
      {amount.trim() && !price ? <p className="error small" role="alert">{t('chg.badAmount')}</p> : null}
      {qty.trim() && n === null ? <p className="error small" role="alert">{t('chg.badQty')}</p> : null}
      <label>{t('chg.desc')}<input value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      {price && n !== null && <p className="row between" role="status"><span>{t('chg.total')}</span><strong className="big" dir="ltr">{money({ amount: lineTotal(price, n), currency })}</strong></p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !price || n === null} onClick={submit}>{t('chg.post')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}
