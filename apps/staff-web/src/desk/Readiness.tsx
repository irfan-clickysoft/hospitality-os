import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Badge, Empty } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Check { code: string; status: 'OK' | 'ACTION' | 'NOTE'; propertyId: string | null; propertyName: string | null; count?: number; detail?: string; group?: 'ONLINE' }

/** Where each Selling online item is put right, and who may do it (G §S12). */
const WHERE: Record<string, [string, Key]> = {
  WEB_PHOTOS: ['/admin?tab=rooms', 'rd.who.rooms'], WEB_PRICE: ['/admin?tab=rates', 'rd.who.rates'], WEB_YEAR: ['/admin?tab=rates', 'rd.who.rates'],
  WEB_POLICY: ['/admin?tab=rates', 'rd.who.rates'], WEB_TAX: ['/admin?tab=tax', 'rd.who.tax'], WEB_TRANSFER: ['/admin?tab=bookingpage', 'rd.who.account'],
};
const whereOf = (code: string): [string, Key] => WHERE[code] ?? ['/admin?tab=bookingpage', 'rd.who.page'];

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const days = (d?: string) => (d ? d.split(',').map((x) => DAYS[Number(x) - 1] ?? x).join(', ') : '—');

/** Booking numbers, dates and room names stay in their own order inside an Urdu sentence. */
const asOne = (d?: string) => (d ? `\u2068${d}\u2069` : '');

/** What is set up and what is still missing, in plain words, so nothing runs on a guess. */
export function Readiness() {
  const { t } = useT(); const { property } = useAuth();
  const r = useLive<{ items: Check[]; summary: { action: number; note: number; ok: number } }>('/v1/readiness', 60_000);
  if (!r.data) return <Waiting on={r} />;
  const tone = (s: Check['status']) => (s === 'OK' ? 'clean' : s === 'ACTION' ? 'dirty' : 'warn') as 'clean' | 'dirty' | 'warn';
  const groups = [...new Set(r.data.items.map((x) => x.propertyName ?? ''))];
  return (
    <section className="stack">
      <h2>{t('nav.readiness')}</h2>
      <p className="muted">{t('rd.summary', { a: r.data.summary.action, n: r.data.summary.note, o: r.data.summary.ok })}</p>
      {r.data.items.length === 0 && <Empty text={t('common.none')} />}
      {groups.map((g) => (
        <div key={g} className="stack"><h3>{g || t('rd.business')}</h3>
          <ul className="plain">{r.data!.items.filter((x) => (x.propertyName ?? '') === g && !x.group).map((x, i) => (
            <li key={`${x.code}-${i}`} className="card inner row between small"><span>{t(`rd.${x.code}` as Key, { n: x.count ?? 0, d: x.code === 'WEEKEND' ? days(x.detail) : asOne(x.detail) })}</span><Badge tone={tone(x.status)}>{t(`rd.s.${x.status}` as Key)}</Badge></li>))}</ul>
          {r.data!.items.some((x) => (x.propertyName ?? '') === g && x.group === 'ONLINE') && (<div className="rd-online stack">
            <h4>{t('rd.online')}</h4>
            <ul className="plain">{r.data!.items.filter((x) => (x.propertyName ?? '') === g && x.group === 'ONLINE').map((x) => {
              const [to, who] = whereOf(x.code); const missing = x.count && !x.code.startsWith('WEB_OFF') ? ` — ${t('rd.missing', { n: x.count })}${x.detail ? `: ${asOne(x.detail)}` : ''}` : '';
              return (
                <li key={x.code} className="card inner row between small">
                  <span className="stack">
                    <span>{t(`rd.${x.code}` as Key, { n: x.count ?? 0 })}{missing}</span>
                    {x.status !== 'OK' && (x.propertyId === property?.id ? <Link to={to} className="small">{t(who)}</Link> : <span className="muted small">{t(who)}</span>)}
                  </span>
                  <Badge tone={tone(x.status)}>{t(`rd.s.${x.status}` as Key)}</Badge>
                </li>);
            })}</ul>
          </div>)}</div>))}
    </section>
  );
}
