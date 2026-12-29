import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime } from '../lib/format.js';
import { hourText } from '../lib/hour.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';

type Missing = 'NO_SHOW' | 'WAIT';
export interface Automatic {
  active: boolean; hour: number; time: string; until: string; missingGuests: Missing; setBy: string | null; setAt: string | null; phase: 'BEFORE' | 'TRYING' | 'OVER' | null; emailOn: boolean;
  attempt: { status: 'WAITING' | 'FAILED' | 'DONE'; reasons: Array<{ kind: string; count: number }>; at: string; told: number } | null;
}
const HOURS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const KEEPS_TRYING = 3;

/** On the Night audit screen: whether the day closes by itself at this branch, how the last try went, and for a manager the way to change it. */
export function AutomaticRun({ base, v, onDone }: { base: string; v: Automatic; onDone: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth(); const [open, setOpen] = useState(false);
  const when = (iso: string) => dateTime(iso, locale, property!.timezone);
  const a = v.active && v.attempt && v.attempt.status !== 'DONE' ? v.attempt : null;
  return (
    <div className="card stack" role="group" aria-label={t('nra.title')}>
      <div className="row between"><strong>{t('nra.title')}</strong><Badge tone={v.active ? 'clean' : 'neutral'}>{t(v.active ? 'nra.isOn' : 'nra.isOff')}</Badge></div>
      <p>{v.active ? t('nra.on', { time: hourText(t, v.time) }) : t('nra.off')}</p>
      {a && <p className="warnbox">{a.status === 'WAITING' ? t('nra.waiting', { when: when(a.at), list: a.reasons.map((r) => t(`au.k.${r.kind}` as Key)).join(', ') }) : t('nra.failed', { when: when(a.at) })}
        {a.told > 0 && ` ${t(a.told === 1 ? 'nra.toldOne' : 'nra.told', { n: a.told })}`} {v.phase === 'TRYING' ? t('nra.again', { until: hourText(t, v.until) }) : v.phase === 'OVER' ? t('nra.over') : ''}</p>}
      {v.active && !v.emailOn && <p className="warnbox">{t('nra.noEmail')}</p>}
      {v.active && v.setBy && v.setAt && <p className="muted small">{t('nra.setBy', { by: v.setBy, when: when(v.setAt) })}</p>}
      {can('nightaudit.override') && <div className="actions"><button onClick={() => setOpen(true)}>{t(v.active ? 'nra.change' : 'nra.switchOn')}</button></div>}
      {open && <SettingSheet base={base} v={v} onDone={onDone} onClose={() => setOpen(false)} />}
    </div>
  );
}

function SettingSheet({ base, v, onDone, onClose }: { base: string; v: Automatic; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction();
  const [active, setActive] = useState(true); const [hour, setHour] = useState(v.hour); const [missing, setMissing] = useState<Missing>(v.missingGuests);
  const go = async () => { if (await run(() => withStepUp(() => api('PUT', `${base}/automatic`, { active, hour, missingGuests: missing })))) { onDone(); onClose(); } };
  return (
    <Sheet title={t('nra.title')} onClose={onClose}>
      <p>{t('nra.intro')}</p>
      <label className="check"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> {t('nra.active')}</label>
      {active && (<>
        <label>{t('nra.hour')}<select value={hour} onChange={(e) => setHour(Number(e.target.value))}>{HOURS.map((h) => <option key={h} value={h}>{hourText(t, h)}</option>)}</select></label>
        <p className="muted small">{t('nra.hourHelp', { until: hourText(t, hour + KEEPS_TRYING) })}</p>
        <fieldset className="stack bc-how"><legend>{t('nra.missing')}</legend>
          {(['NO_SHOW', 'WAIT'] as const).map((m) => <label key={m} className="check"><input type="radio" name="nra-missing" checked={missing === m} onChange={() => setMissing(m)} /> <span>{t(`nra.missing.${m}` as Key)}</span></label>)}</fieldset>
        <p className="card inner small">{t('nra.needs', { time: hourText(t, hour) })}</p>
        {!v.emailOn && <p className="warnbox small">{t('nra.noEmail')}</p>}
      </>)}
      <StepUpSlot />
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy} onClick={() => void go()}>{t('common.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}
