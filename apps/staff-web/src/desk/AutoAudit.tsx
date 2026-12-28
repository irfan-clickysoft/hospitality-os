import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine } from '../ui/kit.js';

/** Phase 2 D4 slice 5 (18.17): the night audit on a schedule. Anyone who runs the audit sees the setting and what happened; a manager with the right sets it. */
interface Try { businessDate: string; outcome: 'WAITING' | 'STARTED' | 'NO_RIGHT'; reasons: Array<{ kind: string; severity: string; count: number; message: string }>; tries: number; firstAt: string; lastAt: string; runId: string | null }
export interface AutoView { at: string | null; waitOnWarnings: boolean; by: { id: string; name: string; active: boolean } | null; due: { businessDate: string; date: string; time: string } | null; tries: Try[] }

/** The times offered: the evening of the day, from 20:00, and the small hours of the morning after. */
const TIMES = ['20:00', '21:00', '22:00', '23:00', '23:30', '00:00', '00:30', '01:00', '02:00', '03:00', '04:00', '05:00', '06:00'];

export function AutoAudit({ base, onChanged }: { base: string; onChanged?: () => void }) {
  const { t, locale } = useT();
  const { can, property } = useAuth();
  const v = useLive<AutoView>(`${base}/auto`, 60_000);
  const a = useAction();
  const [at, setAt] = useState(''); const [wait, setWait] = useState(false);
  const d = v.data;
  useEffect(() => { if (d) { setAt(d.at ?? ''); setWait(d.waitOnWarnings); } }, [d?.at, d?.waitOnWarnings]);
  if (!d) return null;
  const mayEdit = can('nightaudit.schedule');
  const last = d.tries[0];
  const dirty = (at || null) !== d.at || wait !== d.waitOnWarnings;
  const save = async () => { const r = await a.run(() => api<AutoView>('PUT', `${base}/auto`, { at: at || null, waitOnWarnings: wait })); if (r) { v.reload(); onChanged?.(); } };
  const timeLabel = (x: string) => t(x < '12:00' ? 'aa.morning' : 'aa.evening', { time: x });
  return (
    <section className="card stack" aria-label={t('aa.title')}>
      <div className="row between"><strong>{t('aa.title')}</strong><Badge tone={d.at ? 'clean' : 'warn'}>{d.at ? t('aa.on') : t('aa.off')}</Badge></div>
      {d.at && d.by && d.due
        ? <p className="small">{t('aa.runs', { time: timeLabel(d.at), name: d.by.name })} {t('aa.next', { day: d.due.businessDate, date: d.due.date, time: d.due.time })}</p>
        : <p className="muted small">{t('aa.offHelp')}</p>}
      {d.at && d.by && !d.by.active && <p className="warnbox small">{t('aa.byGone', { name: d.by.name })}</p>}
      {last && (
        <div className={`card inner stack small${last.outcome === 'STARTED' ? '' : ' blocking'}`}>
          <strong>{t(`aa.o.${last.outcome}` as Key, { day: last.businessDate, when: dateTime(last.lastAt, locale, property!.timezone) })}</strong>
          {last.outcome !== 'STARTED' && <ul className="plain">{last.reasons.map((r) => <li key={r.kind}>{r.kind === 'NO_RIGHT' ? t('aa.noRight') : t(`au.k.${r.kind}` as Key) === `au.k.${r.kind}` ? r.message : `${t(`au.k.${r.kind}` as Key)} · ${r.count}`}</li>)}</ul>}
          {last.outcome === 'WAITING' && <span className="muted">{t('aa.retry')}</span>}
        </div>
      )}
      {mayEdit && (
        <div className="stack">
          <label>{t('aa.when')}<select value={at} onChange={(e) => setAt(e.target.value)}>
            <option value="">{t('aa.never')}</option>
            {[...new Set([...(d.at ? [d.at] : []), ...TIMES])].map((x) => <option key={x} value={x}>{timeLabel(x)}</option>)}
          </select></label>
          <label className="row"><input type="checkbox" checked={wait} onChange={(e) => setWait(e.target.checked)} disabled={!at} /> {t('aa.wait')}</label>
          <p className="muted small">{t('aa.asYou')}</p>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={a.busy || !dirty} onClick={save}>{t('aa.save')}</button></div>
        </div>
      )}
    </section>
  );
}
