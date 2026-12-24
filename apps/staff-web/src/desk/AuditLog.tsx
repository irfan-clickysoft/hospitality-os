import { useState } from 'react';
import { useT } from '../i18n/index.js';
import { useLive } from '../state.js';
import { Empty } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Entry { id: string; at: string; actor: string | null; actorType: string; action: string; resourceType: string; property: string | null; reasonCode: string | null; note: string | null }
const GROUPS = ['', 'staff.', 'payment', 'folio.', 'tax.', 'company.', 'ar.', 'ota.', 'invoice.', 'compliance.', 'payment_account.'];

/** Who did what, newest first. Reading it needs the second factor. */
export function AuditLog() {
  const { t, locale } = useT();
  const [g, setG] = useState('');
  const [limit, setLimit] = useState(50);
  // reading the trail needs a fresh second factor. Waiting asks for the code on the page itself, or offers to set the app up when the account has
  // none, and the list loads once it is given. (Asked for in a sheet as the screen opened, the prompt stayed over every screen after it.)
  const live = useLive<{ items: Entry[] }>(`/v1/audit?limit=${limit}${g ? `&action=${encodeURIComponent(g)}` : ''}`, 0);
  // the code can run out while the screen is open (a new filter is refused): ask again rather than keep showing the list from before
  const refused = live.error?.code === 'MFA_REQUIRED';
  const log = { data: refused ? null : live.data }; const loading = live.loading;
  const when = (iso: string) => new Date(iso).toLocaleString(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { dateStyle: 'short', timeStyle: 'medium' });
  return (
    <section className="stack">
      <h2>{t('nav.audit2')}</h2>
      <label>{t('au2.filter')}<select value={g} onChange={(e) => setG(e.target.value)}>{GROUPS.map((x) => <option key={x} value={x}>{x || t('au2.all')}</option>)}</select></label>
      {!log.data ? <Waiting on={{ data: null, error: live.error, reload: live.reload }} rows={4} /> : log.data.items.length === 0 ? <Empty text={t('common.none')} /> : (
        <ul className="plain small">{log.data.items.map((e) => (
          <li key={e.id} className="card inner stack"><div className="row between"><strong dir="ltr">{e.action}</strong><span className="muted">{when(e.at)}</span></div>
            <span className="muted">{e.actor ?? e.actorType}{e.property ? ` · ${e.property}` : ''}{e.reasonCode ? ` · ${e.reasonCode}` : ''}</span>{e.note && <span>{e.note}</span>}</li>))}</ul>)}
      {log.data && !loading && log.data.items.length >= limit && <button onClick={() => setLimit(limit + 50)}>{t('au2.more')}</button>}
    </section>
  );
}
