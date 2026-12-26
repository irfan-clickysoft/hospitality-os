import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { money } from '../lib/format.js';
import { Link } from '../shell/router.js';
import type { Amount } from '../desk/types.js';

export interface Sales { sales: { rooms: Amount; other: Amount; /** cancellation and no-show charges, less those waived */ fees?: Amount; total: Amount }; collected: { cash: Amount; card: Amount; bankTransfer: Amount; wallet: Amount; total: Amount; refunds: Amount; net: Amount }; billedToCompany: { amount: Amount; count: number }; waitingForVerification: { amount: Amount; count: number } | null }

/** A day's sales and the money received by how it was paid. Today on the home page; any earlier day in the day review (the headings say which). */
export function SalesCard({ d, today, title }: { d: Sales; today: boolean; title: string }) {
  const { t } = useT();
  const row = (label: string, a: Amount) => <li className="row between"><span>{label}</span><span dir="ltr">{money(a)}</span></li>;
  const k = (todayKey: Key, dayKey: Key) => t(today ? todayKey : dayKey);
  return (
    <section className="block" aria-label={title}><h2>{title}</h2>
      <div className="grid2">
        <div className="card inner stack"><h3>{k('st.sold', 'dy.sold')}</h3><p className="big" dir="ltr"><strong>{money(d.sales.total)}</strong></p>
          <ul className="plain">{row(k('st.rooms', 'dy.rooms'), d.sales.rooms)}{row(t('st.other'), d.sales.other)}{d.sales.fees && row(t('st.fees'), d.sales.fees)}</ul><p className="muted small">{k('st.soldNote', 'dy.soldNote')}</p></div>
        <div className="card inner stack"><h3>{k('st.received', 'dy.received')}</h3><p className="big" dir="ltr"><strong>{money(d.collected.net)}</strong></p>
          <ul className="plain">{row(t('st.cash'), d.collected.cash)}{row(t('st.card'), d.collected.card)}{row(t('st.bank'), d.collected.bankTransfer)}{row(t('st.wallet'), d.collected.wallet)}
            {Number(d.collected.refunds.amount) > 0 && row(t('st.refunds'), d.collected.refunds)}{row(t('st.credit', { n: d.billedToCompany.count }), d.billedToCompany.amount)}</ul>
          {d.waitingForVerification && d.waitingForVerification.count > 0 && <p className="muted small"><Link to="/reservations?tab=cashier">{t('st.pending', { n: d.waitingForVerification.count, amount: money(d.waitingForVerification.amount) })}</Link></p>}</div>
      </div>
    </section>
  );
}
