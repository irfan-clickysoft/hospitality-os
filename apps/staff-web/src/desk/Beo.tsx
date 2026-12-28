import { Fragment, useState, type ReactNode } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import { PrintButton, Printable } from '../ui/Printable.js';
import { Waiting } from '../ui/Waiting.js';
import type { Amount } from './types.js';

// Phase 2 F1 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): the banquet event order (21.16). The BEO is the event as each department
// works it, printed on A4 in the branch's look: issued in numbered revisions that say what changed, with or without prices, and signed by the client.

export const DEPARTMENTS = ['KITCHEN', 'SERVICE', 'SETUP', 'AV', 'DECOR', 'FRONT_DESK', 'HOUSEKEEPING', 'SECURITY', 'ACCOUNTS', 'OTHER'] as const;
type Section = 'event' | 'package' | 'functions' | 'agenda' | 'fnb' | 'instructions' | 'charges';
interface Content {
  event: { number: string; name: string; kind: string; status: string; contactName: string; contactPhone: string | null; contactEmail: string | null; company: string | null; firstDate: string; lastDate: string;
    expectedGuests: number | null; note: string | null; billNo: string };
  package: { name: string; guests: number; perHead: Amount; lines: Array<{ kind: string; name: string; price: Amount }> } | null;
  functions: Array<{ date: string; startTime: string; endTime: string; hall: string; hallUr: string | null; title: string; setupStyle: string | null; attendees: number | null; inPackage: boolean; amount: Amount; note: string | null }>;
  agenda: Array<{ date: string; startTime: string; endTime: string | null; title: string; function: string | null; note: string | null }>;
  fnb: Array<{ date: string; serveAt: string | null; function: string | null; name: string; nameUr: string | null; meal: string | null; courses: string[]; quantity: number; unitPrice: Amount; total: Amount; inPackage: boolean; note: string | null }>;
  instructions: Array<{ department: string; function: string | null; body: string }>;
  charges: { halls: Amount; fnb: Amount; package: Amount; total: Amount };
}
interface Rev { revision: number; changed: Section[]; note: string | null; issuedAt: string; issuedBy: string; signedBy: string | null; signedOn: string | null }
interface Instruction { id: string; department: string; functionId: string | null; function: string | null; body: string; version: number }
interface BeoView { event: { id: string; number: string; name: string; status: string }; current: Content; changed: Section[]; latest: number | null; instructions: Instruction[]; revisions: Rev[] }
type Fn = { id: string; eventName: string; date: string; status: string };

/** The BEO of one event: what is shown (as it stands, or a revision as issued), and on paper only the order itself. */
export function BeoSheet({ base, eventId, functions, contactName, onChanged, onClose }: { base: string; eventId: string; functions: Fn[]; contactName: string; onChanged: () => void; onClose: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth(); const book = can('space.book');
  const b = useLive<BeoView>(`${base}/events/${eventId}/beo`, 60_000);
  const [shown, setShown] = useState(0);                       // 0: as it stands now; otherwise a revision as issued
  const rev = useLive<Rev & { content: Content }>(shown ? `${base}/events/${eventId}/beo/revisions/${shown}` : null, 600_000);
  const [prices, setPrices] = useState(true);
  const [panel, setPanel] = useState<'' | 'issue' | 'sign' | 'add' | string>('');
  const { busy, problem, run } = useAction();
  const v = b.data;
  const done = () => { b.reload(); onChanged(); };
  const send = async (method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown) => { if (await run(() => api(method, `${base}/events/${eventId}/${path}`, body))) { setPanel(''); done(); return true; } return false; };
  const live = v?.event.status !== 'CANCELLED';
  const latest = v?.revisions.at(-1) ?? null;
  const revView = shown && rev.data?.revision === shown ? rev.data : null;
  const content = shown ? revView?.content : v?.current;
  const changed: Section[] = shown ? (revView?.changed ?? []) : (v && v.latest ? v.changed : []);
  const sec = (s: Section) => t(`beo.s.${s}` as Key);
  const when = (iso: string) => dateTime(iso, locale, property?.timezone ?? 'Asia/Karachi');
  const head = shown ? t('beo.revN', { n: shown }) : !v?.latest ? t('beo.draftNone') : v.changed.length ? t('beo.draftAfter', { n: v.latest }) : t('beo.revN', { n: v.latest });
  return (
    <Sheet title={v ? `${t('beo.title')} · ${v.event.number}` : t('beo.title')} onClose={onClose} wide>
      {!v ? <Waiting on={b} /> : (<div className="stack">
        <div className="stack no-print">
          <div className="row between wrap">
            <label>{t('beo.show')}<select value={shown} onChange={(e) => setShown(Number(e.target.value))}>
              <option value={0}>{t('beo.asNow')}</option>
              {[...v.revisions].reverse().map((r) => <option key={r.revision} value={r.revision}>{t('beo.viewRevision', { n: r.revision })}</option>)}</select></label>
            <label className="row"><input type="checkbox" checked={prices} onChange={(e) => setPrices(e.target.checked)} />{t('beo.prices')}</label>
            <PrintButton />
          </div>
          {!shown && (v.latest
            ? (v.changed.length ? <p className="warnbox small">{t('beo.changedSince', { n: v.latest, what: v.changed.map(sec).join(', ') })}</p> : <p className="muted small">{t('beo.upToDate', { n: v.latest })}</p>)
            : <p className="muted small">{t('beo.issueHelp')}</p>)}
          {!shown && book && live && v.changed.length > 0 && (panel === 'issue'
            ? <IssueForm next={(v.latest ?? 0) + 1} busy={busy} onIssue={(note) => send('POST', 'beo/issue', { note })} onClose={() => setPanel('')} />
            : <div className="actions"><button className="primary" onClick={() => setPanel('issue')}>{t('beo.issue', { n: (v.latest ?? 0) + 1 })}</button></div>)}
          {!shown && book && latest && !latest.signedBy && (panel === 'sign'
            ? <SignForm rev={latest.revision} name={contactName} today={new Intl.DateTimeFormat('en-CA', { timeZone: property?.timezone ?? 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())} busy={busy} onSign={(body) => send('POST', `beo/revisions/${latest.revision}/sign`, body)} onClose={() => setPanel('')} />
            : <div className="actions"><button onClick={() => setPanel('sign')}>{t('beo.sign', { n: latest.revision })}</button></div>)}
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          {v.revisions.length > 0 && <details><summary className="small">{t('beo.history', { n: v.revisions.length })}</summary><ul className="plain small">
            {[...v.revisions].reverse().map((r) => <li key={r.revision}>{t('beo.issuedLine', { n: r.revision, when: when(r.issuedAt), who: r.issuedBy })}
              {r.changed.length ? ` · ${t('beo.changedPrev', { what: r.changed.map(sec).join(', ') })}` : ''}{r.note ? ` · “${r.note}”` : ''}
              {r.signedBy ? ` · ${t('beo.signedLine', { name: r.signedBy, d: r.signedOn ?? '' })}` : ''}</li>)}</ul></details>}
        </div>

        {!content ? <Waiting on={rev} /> : (
          <Printable title={`${t('beo.title')} ${content.event.number} · ${head}`} className="beo-doc">
            <div className="row between wrap"><h2>{t('beo.title')}</h2><strong>{content.event.number} · {head}</strong></div>
            <Issued v={v} shown={shown} when={when} changed={changed} sec={sec} />
            <Block title={sec('event')} changed={changed.includes('event')}>
              <EventFacts e={content.event} pkg={content.package} />
            </Block>
            {content.package && <Block title={sec('package')} changed={changed.includes('package')}>
              <p className="small">{t('beo.pkgLine', { name: content.package.name, n: content.package.guests })}{prices ? ` · ${t('cat.perPerson', { p: money(content.package.perHead) })}` : ''}</p>
              <ul className="plain small">{content.package.lines.map((l, i) => <li key={i}>{l.name}{prices ? ` · ${money(l.price)}` : ''}</li>)}</ul>
            </Block>}
            <Block title={sec('functions')} changed={changed.includes('functions')}>
              {content.functions.length === 0 ? <p className="muted small">{t('beo.empty')}</p> : <div className="beo-scroll" tabIndex={0} role="region" aria-label={sec('functions')}><table className="nighttable small">
                <thead><tr><th>{t('beo.col.date')}</th><th>{t('beo.col.time')}</th><th>{t('beo.col.function')}</th><th>{t('beo.col.hall')}</th><th>{t('beo.col.setup')}</th><th>{t('beo.col.people')}</th>
                  {prices && <th className="num">{t('beo.col.price')}</th>}</tr></thead>
                <tbody>{content.functions.map((f, i) => <tr key={i}><td dir="ltr">{f.date}</td><td dir="ltr">{f.startTime}–{f.endTime}</td><td>{f.title}{f.note ? <div className="muted">{f.note}</div> : null}</td>
                  <td>{locale === 'ur' && f.hallUr ? f.hallUr : f.hall}</td><td>{f.setupStyle ? t(`ev.style.${f.setupStyle}` as Key) : '—'}</td><td>{f.attendees ?? '—'}</td>
                  {prices && <td className="num">{f.inPackage ? t('beo.inPackage') : money(f.amount)}</td>}</tr>)}</tbody></table></div>}
            </Block>
            <Block title={sec('agenda')} changed={changed.includes('agenda')}>
              {content.agenda.length === 0 ? <p className="muted small">{t('beo.empty')}</p> : <div className="beo-scroll" tabIndex={0} role="region" aria-label={sec('agenda')}><table className="nighttable small">
                <thead><tr><th>{t('beo.col.date')}</th><th>{t('beo.col.time')}</th><th>{t('beo.col.what')}</th><th>{t('beo.col.function')}</th></tr></thead>
                <tbody>{content.agenda.map((a, i) => <tr key={i}><td dir="ltr">{a.date}</td><td dir="ltr">{a.startTime}{a.endTime ? `–${a.endTime}` : ''}</td>
                  <td>{a.title}{a.note ? <div className="muted">{a.note}</div> : null}</td><td>{a.function ?? '—'}</td></tr>)}</tbody></table></div>}
            </Block>
            <Block title={sec('fnb')} changed={changed.includes('fnb')}>
              {content.fnb.length === 0 ? <p className="muted small">{t('beo.empty')}</p> : <div className="beo-scroll" tabIndex={0} role="region" aria-label={sec('fnb')}><table className="nighttable small">
                <thead><tr><th>{t('beo.col.date')}</th><th>{t('beo.col.time')}</th><th>{t('beo.col.what')}</th><th>{t('beo.col.function')}</th><th className="num">{t('beo.col.qty')}</th>
                  {prices && <><th className="num">{t('beo.col.each')}</th><th className="num">{t('beo.col.total')}</th></>}</tr></thead>
                <tbody>{content.fnb.map((l, i) => <tr key={i}><td dir="ltr">{l.date}</td><td dir="ltr">{l.serveAt ?? '—'}</td>
                  <td><strong>{locale === 'ur' && l.nameUr ? l.nameUr : l.name}</strong>{l.meal ? ` · ${t(`cat.meal.${l.meal}` as Key)}` : ''}
                    {l.courses.length > 0 && <div className="muted">{l.courses.join(' · ')}</div>}{l.note ? <div>{t('beo.kitchenNote', { note: l.note })}</div> : null}</td>
                  <td>{l.function ?? '—'}</td><td className="num">{l.quantity}</td>
                  {prices && (l.inPackage ? <td className="num" colSpan={2}>{t('beo.inPackage')}</td> : <><td className="num">{money(l.unitPrice)}</td><td className="num">{money(l.total)}</td></>)}</tr>)}</tbody></table></div>}
            </Block>
            <Block title={sec('instructions')} changed={changed.includes('instructions')}>
              {shown || !book || !live
                ? <Instructions items={content.instructions} />
                : <EditInstructions items={v.instructions} functions={functions} panel={panel} setPanel={setPanel} busy={busy}
                    onAdd={(body) => send('POST', 'instructions', body)} onSave={(id, body) => send('PATCH', `instructions/${id}`, body)} onRemove={(id) => send('DELETE', `instructions/${id}`)} />}
            </Block>
            {prices && <Block title={sec('charges')} changed={changed.includes('charges')}>
              <table className="nighttable small beo-charges"><tbody>
                <tr><td>{t('beo.chargeHalls')}</td><td className="num">{money(content.charges.halls)}</td></tr>
                <tr><td>{t('beo.chargeFnb')}</td><td className="num">{money(content.charges.fnb)}</td></tr>
                <tr><td>{t('beo.chargePkg')}</td><td className="num">{money(content.charges.package)}</td></tr>
                <tr><th>{t('beo.chargeTotal')}</th><th className="num">{money(content.charges.total)}</th></tr></tbody></table>
              <p className="muted small">{t('beo.billNo', { no: content.event.billNo })}</p>
            </Block>}
            <Signatures signed={shown ? (revView?.signedBy ? revView : null) : (latest && !v.changed.length && latest.signedBy ? latest : null)} />
          </Printable>)}
      </div>)}
    </Sheet>
  );
}

function Issued({ v, shown, when, changed, sec }: { v: BeoView; shown: number; when: (iso: string) => string; changed: Section[]; sec: (s: Section) => string }) {
  const { t } = useT();
  const r = shown ? v.revisions.find((x) => x.revision === shown) : v.latest && !v.changed.length ? v.revisions.at(-1) : null;
  if (!r) return <p className="muted small">{v.latest ? t('beo.changedSince', { n: v.latest, what: v.changed.map(sec).join(', ') }) : t('beo.notIssued')}</p>;
  return (
    <p className="muted small">{t('beo.issuedLine', { n: r.revision, when: when(r.issuedAt), who: r.issuedBy })}
      {changed.length ? ` · ${t('beo.changedPrev', { what: changed.map(sec).join(', ') })}` : ''}{r.note ? ` · “${r.note}”` : ''}</p>
  );
}

function Block({ title, changed, children }: { title: string; changed: boolean; children: ReactNode }) {
  const { t } = useT();
  return <section className="stack beo-block"><h3 className="row">{title}{changed && <Badge tone="warn">{t('beo.changed')}</Badge>}</h3>{children}</section>;
}

function EventFacts({ e, pkg }: { e: Content['event']; pkg: Content['package'] }) {
  const { t } = useT();
  const row = (k: Key, v: ReactNode) => <><dt className="muted">{t(k)}</dt><dd>{v}</dd></>;
  return (
    <dl className="beo-facts small">
      {row('beo.f.event', <strong>{e.name}</strong>)}
      {row('beo.f.kind', `${t(`ev.kind.${e.kind}` as Key)} · ${t(`ev.s.${e.status}` as Key)}`)}
      {row('beo.f.dates', <span dir="ltr">{e.firstDate === e.lastDate ? e.firstDate : `${e.firstDate} – ${e.lastDate}`}</span>)}
      {row('beo.f.guests', pkg ? t('beo.guestsPkg', { n: e.expectedGuests ?? pkg.guests, g: pkg.guests }) : (e.expectedGuests ?? '—'))}
      {row('beo.f.contact', <>{e.contactName}{e.contactPhone ? <> · <span dir="ltr">{e.contactPhone}</span></> : null}{e.contactEmail ? <> · <span dir="ltr">{e.contactEmail}</span></> : null}</>)}
      {e.company && row('beo.f.company', e.company)}
      {e.note && row('beo.f.note', e.note)}
    </dl>
  );
}

function Instructions({ items }: { items: Array<{ department: string; function: string | null; body: string }> }) {
  const { t } = useT();
  if (!items.length) return <p className="muted small">{t('beo.noInstructions')}</p>;
  const groups = DEPARTMENTS.map((d) => [d, items.filter((i) => i.department === d)] as const).filter(([, xs]) => xs.length);
  return (
    <dl className="beo-facts small">{groups.map(([d, xs]) => <Fragment key={d}><dt><strong>{t(`beo.d.${d}` as Key)}</strong></dt>
      <dd><ul className="plain">{xs.map((i, k) => <li key={k}>{i.function ? <span className="muted">{i.function}: </span> : null}{i.body}</li>)}</ul></dd></Fragment>)}</dl>
  );
}

function EditInstructions({ items, functions, panel, setPanel, busy, onAdd, onSave, onRemove }: { items: Instruction[]; functions: Fn[]; panel: string; setPanel: (p: string) => void; busy: boolean;
    onAdd: (b: unknown) => Promise<boolean>; onSave: (id: string, b: unknown) => Promise<boolean>; onRemove: (id: string) => Promise<boolean> }) {
  const { t } = useT();
  return (
    <div className="stack">
      <Instructions items={items} />
      <ul className="plain stack no-print">{items.map((i) => <li key={i.id}>{panel === `edit:${i.id}`
        ? <InstructionForm functions={functions} start={i} busy={busy} onSave={(body) => onSave(i.id, { ...body, version: i.version })} onClose={() => setPanel('')} />
        : <div className="row between small"><span className="muted">{t(`beo.d.${i.department}` as Key)} · {i.body.length > 60 ? `${i.body.slice(0, 60)}…` : i.body}</span>
            <span className="row"><button className="link" disabled={busy} onClick={() => setPanel(`edit:${i.id}`)} aria-label={`${t('sp.change')} ${i.body}`}>{t('sp.change')}</button>
              <button className="link" disabled={busy} onClick={() => { void onRemove(i.id); }} aria-label={`${t('ev.remove')} ${i.body}`}>{t('ev.remove')}</button></span></div>}</li>)}</ul>
      <div className="no-print">{panel === 'add'
        ? <InstructionForm functions={functions} busy={busy} onSave={onAdd} onClose={() => setPanel('')} />
        : <div className="actions"><button onClick={() => setPanel('add')}>{t('beo.addInstruction')}</button></div>}</div>
    </div>
  );
}

function InstructionForm({ functions, start, busy, onSave, onClose }: { functions: Fn[]; start?: Instruction; busy: boolean; onSave: (b: { department: string; functionId: string | null; body: string }) => Promise<boolean>; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ department: start?.department ?? 'KITCHEN', functionId: start?.functionId ?? '', body: start?.body ?? '' });
  const fns = functions.filter((x) => x.status !== 'CANCELLED');
  return (
    <div className="card inner stack">
      <div className="grid2">
        <label>{t('beo.department')}<select value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })}>{DEPARTMENTS.map((d) => <option key={d} value={d}>{t(`beo.d.${d}` as Key)}</option>)}</select></label>
        <label>{t('beo.forFunction')}<select value={f.functionId} onChange={(e) => setF({ ...f, functionId: e.target.value })}><option value="">{t('beo.wholeEvent')}</option>
          {fns.map((x) => <option key={x.id} value={x.id}>{x.date} · {x.eventName}</option>)}</select></label>
      </div>
      <label>{t('beo.instruction')}<textarea value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} maxLength={1000} rows={3} placeholder={t('beo.instructionHint')} /></label>
      <div className="actions"><button className="primary" disabled={busy || f.body.trim().length < 2} onClick={() => { void onSave({ department: f.department, functionId: f.functionId || null, body: f.body.trim() }); }}>{t('sp.save')}</button>
        <button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

function IssueForm({ next, busy, onIssue, onClose }: { next: number; busy: boolean; onIssue: (note: string | null) => Promise<boolean>; onClose: () => void }) {
  const { t } = useT();
  const [note, setNote] = useState('');
  return (
    <div className="card inner stack">
      <label>{t('beo.issueNote')}<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={t('beo.issueNoteHint')} /></label>
      <p className="muted small">{t('beo.issueHelp')}</p>
      <div className="actions"><button className="primary" disabled={busy} onClick={() => { void onIssue(note.trim() || null); }}>{t('beo.issue', { n: next })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

function SignForm({ rev, name, today, busy, onSign, onClose }: { rev: number; name: string; today: string; busy: boolean; onSign: (b: { signedBy: string; signedOn: string }) => Promise<boolean>; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ signedBy: name, signedOn: today });
  return (
    <div className="card inner stack">
      <div className="grid2"><label>{t('beo.signedBy')}<input value={f.signedBy} onChange={(e) => setF({ ...f, signedBy: e.target.value })} maxLength={160} /></label>
        <label>{t('beo.signedOn')}<input type="date" max={today} value={f.signedOn} onChange={(e) => setF({ ...f, signedOn: e.target.value })} dir="ltr" /></label></div>
      <p className="muted small">{t('beo.signHelp')}</p>
      <div className="actions"><button className="primary" disabled={busy || f.signedBy.trim().length < 2 || !f.signedOn} onClick={() => { void onSign({ signedBy: f.signedBy.trim(), signedOn: f.signedOn }); }}>{t('beo.sign', { n: rev })}</button>
        <button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** Lines for the client and the hotel to sign; once the client's signature is recorded, who signed and when. */
function Signatures({ signed }: { signed: { revision: number; signedBy: string | null; signedOn: string | null } | null }) {
  const { t } = useT();
  return (
    <section className="beo-sign grid2 small">
      <div className="stack"><strong>{t('beo.forClient')}</strong>
        {signed?.signedBy ? <span>{t('beo.signedLine', { name: signed.signedBy, d: signed.signedOn ?? '' })}</span>
          : <><span className="beo-line" aria-hidden="true" /><span className="muted">{t('beo.sigNameDate')}</span></>}</div>
      <div className="stack"><strong>{t('beo.forHotel')}</strong><span className="beo-line" aria-hidden="true" /><span className="muted">{t('beo.sigNameDate')}</span></div>
    </section>
  );
}
