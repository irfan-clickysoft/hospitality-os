import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import type { Key } from '../i18n/en.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { readSheet, urduSheet } from '../lib/urdu-sheet.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { Chip, ErrorLine } from '../ui/kit.js';
import { SaveRow } from '../ui/SaveRow.js';
import { Waiting } from '../ui/Waiting.js';

/** `ready` is the Urdu that comes with Stay360 for common hotel words; `urdu` is the hotel's own and is shown before it. */
interface Item { code: string; part: string; text: string; urdu: string | null; ready: string | null }
const PARTS = ['rooms', 'price', 'find', 'stay', 'hotel', 'rules', 'terms', 'footer', 'menu'] as const;

/** Everything this branch wrote in English that a guest reads on the booking page, with its Urdu beside it. */
export function GuestUrdu() {
  const { property } = useAuth();
  const list = useLive<{ items: Item[] }>(`/v1/properties/${property!.id}/guest-urdu`, 300_000);
  if (!list.data) return <Waiting on={list} />;
  return <Texts key={property!.id} pid={property!.id} start={list.data.items} onSaved={list.reload} />;
}

function Texts({ pid, start, onSaved }: { pid: string; start: Item[]; onSaved: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const { busy, problem, run } = useAction();
  const [items, setItems] = useState(start); const [typed, setTyped] = useState<Record<string, string>>({}); const [saved, setSaved] = useState<string | null>(null);
  const own = (x: Item) => typed[x.code] ?? x.urdu ?? ''; const has = (x: Item) => Boolean(own(x).trim() || x.ready); const english = items.filter((x) => !has(x));
  // The list to work through is fixed when it is chosen: a text does not jump away from under the hand while its Urdu is typed.
  const [only, setOnly] = useState<Set<string> | null>(() => { const open = start.filter((x) => !x.urdu && !x.ready); return open.length ? new Set(open.map((x) => x.code)) : null; });
  const shown = only ? items.filter((x) => only.has(x.code)) : items;
  const changed = items.filter((x) => typed[x.code] !== undefined && typed[x.code]!.trim() !== (x.urdu ?? ''));
  const put = (more: Record<string, string>) => { setSaved(null); setTyped((v) => ({ ...v, ...more })); };
  const save = async () => {
    const r = await run(() => api<{ items: Item[]; changed: number; gone: number }>('PUT', `/v1/properties/${pid}/guest-urdu`, { items: changed.map((x) => ({ text: x.text, urdu: typed[x.code]!.trim() || null })) }));
    if (!r) return;
    setItems(r.items); setTyped({}); setSaved(t(r.gone ? 'gu.savedGone' : 'gu.saved', { n: r.gone })); onSaved();
  };
  return (
    <section className="stack">
      <h2>{t('gu.title')} · {property!.name}</h2>
      <p className="muted small">{t('gu.intro')} <Link to="/admin?tab=guestinfo">{t('gi.nav')}</Link></p>
      {items.length === 0 ? <p className="muted">{t('gu.empty')}</p> : <>
        <p className={english.length ? 'warnbox' : 'okbox'} role="status">{english.length ? t('gu.left', { n: english.length, all: items.length }) : t('gu.allDone', { all: items.length })}</p>
        <Bulk items={items} english={english} onFill={put} />
        <div className="chips wrap" role="group" aria-label={t('gu.show')}>
          <Chip active={only !== null} onClick={() => setOnly(new Set(english.map((x) => x.code)))}>{t('gu.onlyEnglish', { n: english.length })}</Chip>
          <Chip active={only === null} onClick={() => setOnly(null)}>{t('gu.showAll', { n: items.length })}</Chip>
        </div>
        {shown.length === 0 && <p className="muted">{t('gu.noneLeft')}</p>}
        {PARTS.map((part) => { const mine = shown.filter((x) => x.part === part); if (!mine.length) return null;
          return <fieldset key={part} className="guestcard stack"><legend>{t(`gu.p.${part}` as Key)}</legend>
            {part === 'terms' && <p className="hint">{t('gu.termsHint')}</p>}
            {mine.map((x) => { const ready = !own(x).trim() && x.ready; return (
              <div key={x.code} className="ur-row">
                <p dir="ltr" lang="en" id={`gu-${x.code}`}>{x.text}</p>
                <div><textarea dir="rtl" lang="ur" rows={Math.min(8, Math.max(1, Math.ceil(x.text.length / 55)))} maxLength={20000} aria-labelledby={`gu-${x.code}`} aria-describedby={`gu-${x.code}-s`} placeholder={x.ready ?? t('gu.type')} value={own(x)} onChange={(e) => put({ [x.code]: e.target.value })} />
                  <span id={`gu-${x.code}-s`} className="hint">{ready ? t('gu.ready') : own(x).trim() ? (typed[x.code] !== undefined && typed[x.code]!.trim() !== (x.urdu ?? '') ? t('common.notSaved') : '') : t('gu.inEnglish')}</span></div>
              </div>); })}
          </fieldset>; })}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <SaveRow className="savebar" primary label={changed.length ? t('gu.save', { n: changed.length }) : t('gu.saveNone')} unsaved={changed.length > 0} saved={saved} busy={busy} disabled={!changed.length} onSave={() => void save()} />
      </>}
    </section>
  );
}

/** Out with all the English, back in with all the Urdu: for a translator, or a translation app, instead of box after box. */
function Bulk({ items, english, onFill }: { items: Item[]; english: Item[]; onFill: (x: Record<string, string>) => void }) {
  const { t } = useT(); const [which, setWhich] = useState<'left' | 'all'>(english.length ? 'left' : 'all'); const [back, setBack] = useState(''); const [told, setTold] = useState<string | null>(null); const [copied, setCopied] = useState(false); const [byHand, setByHand] = useState(false);
  const out = which === 'left' ? english : items; const sheet = useMemo(() => urduSheet(out), [out]);
  const copy = async () => { try { await navigator.clipboard.writeText(sheet); setCopied(true); } catch { setByHand(true); } };
  const fill = () => { const r = readSheet(back, new Set(items.map((x) => x.code))); onFill(Object.fromEntries(r.found)); if (r.found.size) setBack('');
    setTold([t(r.found.size ? 'gu.filled' : 'gu.filledNone', { n: r.found.size }), ...(r.unknown ? [t('gu.unknown', { n: r.unknown })] : []), ...(r.notUrdu ? [t('gu.notUrdu', { n: r.notUrdu })] : [])].join(' ')); };
  return (
    <details className="card inner ur-bulk"><summary><strong>{t('gu.bulk')}</strong></summary>
      <ol className="stack">
        <li><div className="stack"><span>{t('gu.step1')}</span>
          <div className="row"><select aria-label={t('gu.which')} value={which} onChange={(e) => { setWhich(e.target.value as 'left' | 'all'); setCopied(false); }}><option value="left">{t('gu.onlyEnglish', { n: english.length })}</option><option value="all">{t('gu.showAll', { n: items.length })}</option></select>
            <button type="button" disabled={!out.length} onClick={() => void copy()}>{t('gu.copy', { n: out.length })}</button>{copied && <StatusBadge tone="ok" icon="check">{t('gu.copied')}</StatusBadge>}</div>
          {byHand && <textarea readOnly dir="ltr" rows={5} aria-label={t('gu.copyByHand')} value={sheet} onFocus={(e) => e.currentTarget.select()} />}</div></li>
        <li>{t('gu.step2')}</li>
        <li><div className="stack"><label>{t('gu.step3')}<textarea dir="auto" rows={5} value={back} placeholder="[a1b2c3] …" onChange={(e) => { setBack(e.target.value); setTold(null); }} /></label>
          <div className="row"><button type="button" disabled={!back.trim()} onClick={fill}>{t('gu.fill')}</button>{told && <span role="status">{told}</span>}</div></div></li>
      </ol>
    </details>
  );
}
