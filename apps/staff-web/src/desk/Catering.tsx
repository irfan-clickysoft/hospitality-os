import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { Amount } from './types.js';

// Phase 2 F1 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): catering menus priced per head (21.11), the food and drink an event needs
// (21.12), and events sold as packages at a price per person (21.10).

export const MEALS = ['BREAKFAST', 'LUNCH', 'DINNER', 'HI_TEA', 'COFFEE_BREAK', 'RECEPTION', 'OTHER'] as const;
export interface Menu { id: string; name: string; nameUr: string | null; meal: string; courses: string[]; pricePerHead: Amount; minCovers: number | null; active: boolean; version: number }
export interface Pkg { id: string; name: string; nameUr: string | null; description: string | null; minGuests: number | null; active: boolean; version: number; perHead: Amount;
  parts: Array<{ id: string; kind: 'HALL' | 'MENU' | 'ITEM'; name: string; menuId: string | null; txnCode: 'HALL' | 'FNB' | 'MISC'; price: Amount }> }
export interface FnbLine { id: string; date: string; serveAt: string | null; functionId: string | null; function: string | null; menuId: string | null; meal: string | null; courses: string[]; nameUr: string | null; name: string;
  quantity: number; unitPrice: Amount; total: Amount; inPackage: boolean; note: string | null; status: 'PLANNED' | 'SERVED' | 'CANCELLED'; charged: boolean; version: number }
export interface EventPkg { id: string; name: string; guests: number; billedGuests: number | null; chargedAt: string | null; perHead: Amount; total: Amount; includesHall: boolean;
  lines: Array<{ kind: string; name: string; txnCode: string; price: Amount; menuId: string | null }> }
export interface Estimate { halls: Amount; fnb: Amount; package: Amount; total: Amount }
/** What an event must carry for its catering sections. */
export interface CateringEvent { id: string; firstDate: string; lastDate: string; expectedGuests: number | null; status: string; fnb: FnbLine[]; package: EventPkg | null; estimate: Estimate;
  functions: Array<{ id: string; eventName: string; date: string; status: string }> }

const plain = (a: Amount) => a.amount.replace(/\.00$/, '');
const digits = (v: string, n = 4) => v.replace(/\D/g, '').slice(0, n);
const price = (v: string) => v.replace(/[^\d.]/g, '').slice(0, 12);
const lineTone = (s: string) => (s === 'SERVED' ? 'inspected' : s === 'CANCELLED' ? 'neutral' : 'warn') as 'inspected' | 'neutral' | 'warn';

/** The branch's set menus and event packages: what the sales team sells from (21.10, 21.11). */
export function CateringCatalogue({ base, onClose }: { base: string; onClose: () => void }) {
  const { t, locale } = useT();
  const { can } = useAuth(); const manage = can('space.manage');
  const menus = useLive<{ items: Menu[] }>(`${base}/catering-menus?all=true`, 120_000);
  const pkgs = useLive<{ items: Pkg[] }>(`${base}/event-packages?all=true`, 120_000);
  const [edit, setEdit] = useState<'' | 'menu' | 'pkg' | string>('');
  const label = (x: { name: string; nameUr: string | null }) => (locale === 'ur' && x.nameUr ? x.nameUr : x.name);
  return (
    <Sheet title={t('cat.title')} onClose={onClose} wide>
      <div className="stack">
        <p className="muted small">{t('cat.intro')}</p>
        <h3>{t('cat.menus')}</h3>
        {!menus.data ? <Waiting on={menus} /> : menus.data.items.length === 0 ? <p className="muted small">{t('cat.noMenus')}</p> : <ul className="plain">{menus.data.items.map((m) => (
          <li key={m.id} className="card inner stack small">
            {edit === m.id ? <MenuForm base={base} menu={m} onDone={() => { setEdit(''); menus.reload(); }} onClose={() => setEdit('')} /> : <>
              <div className="row between"><strong>{label(m)}</strong><span>{t('cat.perHead', { p: money(m.pricePerHead) })}</span></div>
              <span className="muted">{t(`cat.meal.${m.meal}` as Key)}{m.minCovers ? ` · ${t('cat.minCovers', { n: m.minCovers })}` : ''}{m.active ? '' : ` · ${t('cat.inactive')}`}</span>
              {m.courses.length > 0 && <span className="muted">{m.courses.join(' · ')}</span>}
              {manage && <div className="row"><button className="link" aria-label={`${t('sp.change')} ${m.name}`} onClick={() => setEdit(m.id)}>{t('sp.change')}</button></div>}</>}
          </li>))}</ul>}
        {manage && (edit === 'menu' ? <MenuForm base={base} onDone={() => { setEdit(''); menus.reload(); }} onClose={() => setEdit('')} />
          : <div className="actions"><button onClick={() => setEdit('menu')}>{t('cat.newMenu')}</button></div>)}

        <h3>{t('cat.packages')}</h3>
        {!pkgs.data ? <Waiting on={pkgs} /> : pkgs.data.items.length === 0 ? <p className="muted small">{t('cat.noPackages')}</p> : <ul className="plain">{pkgs.data.items.map((p) => (
          <li key={p.id} className="card inner stack small">
            {edit === p.id ? <PackageForm base={base} pkg={p} menus={menus.data?.items ?? []} onDone={() => { setEdit(''); pkgs.reload(); }} onClose={() => setEdit('')} /> : <>
              <div className="row between"><strong>{label(p)}</strong><span>{t('cat.perPerson', { p: money(p.perHead) })}</span></div>
              <span className="muted">{p.minGuests ? t('cat.minGuests', { n: p.minGuests }) : t('cat.anyGuests')}{p.active ? '' : ` · ${t('cat.inactive')}`}{p.description ? ` · ${p.description}` : ''}</span>
              <ul className="plain">{p.parts.map((x) => <li key={x.id} className="row between"><span>{x.name} <span className="muted">· {t(`cat.rev.${x.txnCode}` as Key)}</span></span><span>{money(x.price)}</span></li>)}</ul>
              {manage && <div className="row"><button className="link" aria-label={`${t('sp.change')} ${p.name}`} onClick={() => setEdit(p.id)}>{t('sp.change')}</button></div>}</>}
          </li>))}</ul>}
        {manage && (edit === 'pkg' ? <PackageForm base={base} menus={menus.data?.items ?? []} onDone={() => { setEdit(''); pkgs.reload(); }} onClose={() => setEdit('')} />
          : <div className="actions"><button onClick={() => setEdit('pkg')} disabled={!menus.data}>{t('cat.newPackage')}</button></div>)}
      </div>
    </Sheet>
  );
}

function MenuForm({ base, menu, onDone, onClose }: { base: string; menu?: Menu; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ name: menu?.name ?? '', nameUr: menu?.nameUr ?? '', meal: menu?.meal ?? 'DINNER', courses: (menu?.courses ?? []).join('\n'), pricePerHead: menu ? plain(menu.pricePerHead) : '',
    minCovers: menu?.minCovers ? String(menu.minCovers) : '', active: menu?.active ?? true });
  const { busy, problem, run } = useAction();
  const ok = f.name.trim().length >= 2 && !!f.pricePerHead;
  const go = async () => {
    const body = { name: f.name.trim(), nameUr: f.nameUr.trim() || null, meal: f.meal, courses: f.courses.split('\n').map((c) => c.trim()).filter(Boolean), pricePerHead: f.pricePerHead, minCovers: f.minCovers ? Number(f.minCovers) : null };
    if (await run(() => (menu ? api('PATCH', `${base}/catering-menus/${menu.id}`, { ...body, active: f.active, version: menu.version }) : api('POST', `${base}/catering-menus`, body)))) onDone();
  };
  return (
    <div className="card inner stack">
      <div className="grid2"><label>{t('cat.menuName')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} /></label>
        <label>{t('cat.nameUr')}<input value={f.nameUr} onChange={(e) => setF({ ...f, nameUr: e.target.value })} maxLength={80} dir="rtl" /></label></div>
      <div className="grid2"><label>{t('cat.meal')}<select value={f.meal} onChange={(e) => setF({ ...f, meal: e.target.value })}>{MEALS.map((m) => <option key={m} value={m}>{t(`cat.meal.${m}` as Key)}</option>)}</select></label>
        <label>{t('cat.pricePerHead')}<input inputMode="decimal" value={f.pricePerHead} onChange={(e) => setF({ ...f, pricePerHead: price(e.target.value) })} dir="ltr" /></label></div>
      <label>{t('cat.courses')}<textarea value={f.courses} onChange={(e) => setF({ ...f, courses: e.target.value })} rows={4} placeholder={t('cat.coursesHint')} /></label>
      <label>{t('cat.minCoversLabel')}<input inputMode="numeric" value={f.minCovers} onChange={(e) => setF({ ...f, minCovers: digits(e.target.value) })} dir="ltr" /></label>
      {menu && <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('cat.offered')}</label>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={go}>{t('sp.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

type PartDraft = { kind: 'HALL' | 'MENU' | 'ITEM'; name: string; menuId: string; txnCode: 'FNB' | 'MISC'; price: string };
function PackageForm({ base, pkg, menus, onDone, onClose }: { base: string; pkg?: Pkg; menus: Menu[]; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ name: pkg?.name ?? '', nameUr: pkg?.nameUr ?? '', description: pkg?.description ?? '', minGuests: pkg?.minGuests ? String(pkg.minGuests) : '', active: pkg?.active ?? true });
  const [parts, setParts] = useState<PartDraft[]>(pkg ? pkg.parts.map((x) => ({ kind: x.kind, name: x.name, menuId: x.menuId ?? '', txnCode: x.txnCode === 'MISC' ? 'MISC' : 'FNB', price: plain(x.price) }))
    : [{ kind: 'HALL', name: '', menuId: '', txnCode: 'FNB', price: '' }]);
  const { busy, problem, run } = useAction();
  const set = (i: number, p: Partial<PartDraft>) => setParts(parts.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const perHead = parts.reduce((s, x) => s + (Number(x.price) || 0), 0);
  const ok = f.name.trim().length >= 2 && parts.length > 0 && parts.filter((x) => x.kind === 'HALL').length <= 1
    && parts.every((x) => !!x.price && (x.kind === 'MENU' ? !!x.menuId : x.name.trim().length >= 2));
  const offered = menus.filter((m) => m.active || parts.some((x) => x.menuId === m.id));
  const go = async () => {
    const body = { name: f.name.trim(), nameUr: f.nameUr.trim() || null, description: f.description.trim() || null, minGuests: f.minGuests ? Number(f.minGuests) : null,
      parts: parts.map((x) => (x.kind === 'MENU' ? { kind: 'MENU', menuId: x.menuId, price: x.price } : x.kind === 'HALL' ? { kind: 'HALL', name: x.name.trim(), price: x.price } : { kind: 'ITEM', name: x.name.trim(), txnCode: x.txnCode, price: x.price })) };
    if (await run(() => (pkg ? api('PATCH', `${base}/event-packages/${pkg.id}`, { ...body, active: f.active, version: pkg.version }) : api('POST', `${base}/event-packages`, body)))) onDone();
  };
  return (
    <div className="card inner stack">
      <div className="grid2"><label>{t('cat.pkgName')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={80} /></label>
        <label>{t('cat.nameUr')}<input value={f.nameUr} onChange={(e) => setF({ ...f, nameUr: e.target.value })} maxLength={80} dir="rtl" /></label></div>
      <div className="grid2"><label>{t('cat.description')}<input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} maxLength={500} /></label>
        <label>{t('cat.minGuestsLabel')}<input inputMode="numeric" value={f.minGuests} onChange={(e) => setF({ ...f, minGuests: digits(e.target.value) })} dir="ltr" /></label></div>
      <fieldset className="stack"><legend>{t('cat.parts')}</legend>
        <p className="muted small">{t('cat.partsNote')}</p>
        {parts.map((x, i) => (
          <div key={i} className="grid2" role="group" aria-label={t('cat.partN', { n: i + 1 })}>
            <label>{t('cat.partKind')}<select value={x.kind} onChange={(e) => set(i, { kind: e.target.value as PartDraft['kind'] })}>{(['HALL', 'MENU', 'ITEM'] as const).map((k) => <option key={k} value={k}>{t(`cat.kind.${k}` as Key)}</option>)}</select></label>
            {x.kind === 'MENU'
              ? <label>{t('cat.whichMenu')}<select value={x.menuId} onChange={(e) => set(i, { menuId: e.target.value })}><option value="">…</option>{offered.map((m) => <option key={m.id} value={m.id}>{m.name} · {money(m.pricePerHead)}</option>)}</select></label>
              : <label>{t('cat.partName')}<input value={x.name} placeholder={t(x.kind === 'HALL' ? 'cat.hallHint' : 'cat.itemHint')} onChange={(e) => set(i, { name: e.target.value })} maxLength={80} /></label>}
            {x.kind === 'ITEM' ? <label>{t('cat.revenue')}<select value={x.txnCode} onChange={(e) => set(i, { txnCode: e.target.value as 'FNB' | 'MISC' })}><option value="FNB">{t('cat.rev.FNB')}</option><option value="MISC">{t('cat.rev.MISC')}</option></select></label> : <span />}
            <label>{t('cat.partPrice')}<input inputMode="decimal" value={x.price} onChange={(e) => set(i, { price: price(e.target.value) })} dir="ltr" /></label>
            <div className="row"><button type="button" className="link" disabled={parts.length === 1} onClick={() => setParts(parts.filter((_, j) => j !== i))}>{t('ev.remove')}</button></div>
          </div>))}
        <div className="row"><button type="button" disabled={parts.length >= 12} onClick={() => setParts([...parts, { kind: 'ITEM', name: '', menuId: '', txnCode: 'FNB', price: '' }])}>{t('cat.addPart')}</button>
          <strong>{t('cat.perPerson', { p: money(perHead.toFixed(2)) })}</strong></div>
      </fieldset>
      {pkg && <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('cat.offered')}</label>}
      {pkg && <p className="muted small">{t('cat.soldKeep')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={go}>{t('sp.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** On the event: the package it is sold on, and the food and drink it needs. */
export function EventCatering({ base, ev, onChanged }: { base: string; ev: CateringEvent; onChanged: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth(); const bd = property!.businessDate;
  const book = can('space.book'); const live = ev.status !== 'CANCELLED';
  const { busy, problem, run } = useAction();
  const [panel, setPanel] = useState<'' | 'sell' | 'food' | string>('');
  const [heads, setHeads] = useState('');
  const E = `${base}/events/${ev.id}`;
  const act = async (fn: () => Promise<unknown>) => { if (await run(async () => { await fn(); return true; })) { setPanel(''); onChanged(); } };
  const p = ev.package;
  const days = [...new Set(ev.fnb.map((l) => l.date))];
  return (
    <div className="stack">
      <h3>{t('cat.package')}</h3>
      {!p ? <p className="muted small">{t('cat.noPackage')}</p> : (
        <div className="card inner stack small">
          <div className="row between"><strong>{p.name}</strong><span>{t('cat.pkgSum', { n: p.billedGuests ?? p.guests, p: money(p.perHead), total: money(p.total) })}</span></div>
          <ul className="plain">{p.lines.map((l, i) => <li key={i} className="row between"><span>{l.name} <span className="muted">· {t(`cat.rev.${l.txnCode}` as Key)}</span></span><span>{money(l.price)}</span></li>)}</ul>
          {p.chargedAt ? <span className="muted">{t('cat.charged', { n: p.billedGuests ?? p.guests, g: p.guests })}</span> : <span className="muted">{t('cat.guaranteed', { n: p.guests })}{p.includesHall ? ` · ${t('cat.hallIncluded')}` : ''}</span>}
          {book && live && !p.chargedAt && <div className="row">
            <label className="row">{t('cat.guestsShort')}<input style={{ width: "6rem" }} inputMode="numeric" value={heads} placeholder={String(p.guests)} onChange={(e) => setHeads(digits(e.target.value))} dir="ltr" aria-label={t('cat.guestsShort')} /></label>
            <button disabled={busy || !heads || Number(heads) === p.guests} onClick={() => act(() => api('PUT', `${E}/package`, { packageId: p.id, guests: Number(heads) }))}>{t('cat.changeGuests')}</button>
            <button disabled={busy || bd < ev.firstDate} title={bd < ev.firstDate ? t('cat.chargeFrom', { d: ev.firstDate }) : undefined}
              onClick={() => act(() => api('POST', `${E}/package/charge`, heads ? { guests: Number(heads) } : {}))}>{t('cat.charge')}</button>
            <button className="link" disabled={busy} onClick={() => act(() => api('DELETE', `${E}/package`))}>{t('cat.takeOff')}</button></div>}
          {book && live && !p.chargedAt && <span className="muted small">{t('cat.chargeNote')}</span>}
        </div>)}
      {book && live && !p && (panel === 'sell' ? <SellPackage base={base} ev={ev} onDone={() => { setPanel(''); onChanged(); }} onClose={() => setPanel('')} />
        : <div className="actions"><button onClick={() => setPanel('sell')}>{t('cat.sell')}</button></div>)}

      <h3>{t('cat.fnb')}</h3>
      {ev.fnb.length === 0 ? <p className="muted small">{t('cat.noFnb')}</p> : days.map((d) => (
        <div key={d} className="stack small">
          <strong dir="ltr">{d}</strong>
          <ul className="plain">{ev.fnb.filter((l) => l.date === d).map((l) => (
            <li key={l.id} className="card inner stack small">
              {panel === l.id ? <ChangeFnb base={base} ev={ev} line={l} onDone={() => { setPanel(''); onChanged(); }} onClose={() => setPanel('')} /> : <>
                <div className="row between"><span>{l.serveAt ? <span dir="ltr">{l.serveAt} · </span> : null}<strong>{locale === 'ur' && l.nameUr ? l.nameUr : l.name}</strong>{l.function ? <span className="muted"> · {l.function}</span> : null}</span>
                  <Badge tone={lineTone(l.status)}>{t(`cat.s.${l.status}` as Key)}</Badge></div>
                <span className="muted">{l.inPackage ? t('cat.lineInPackage', { n: l.quantity }) : t('cat.lineSum', { n: l.quantity, p: money(l.unitPrice), total: money(l.total) })}{l.meal ? ` · ${t(`cat.meal.${l.meal}` as Key)}` : ''}</span>
                {l.courses.length > 0 && <span className="muted">{l.courses.join(' · ')}</span>}
                {l.note && <span>{l.note}</span>}
                {book && live && l.status === 'PLANNED' && <div className="row">
                  {!l.functionId && <button disabled={busy || l.date > bd} title={l.date > bd ? t('cat.serveFrom', { d: l.date }) : undefined} onClick={() => act(() => api('POST', `${E}/fnb/${l.id}/serve`))}>{t('cat.serve')}</button>}
                  <button onClick={() => setPanel(l.id)}>{t('sp.change')}</button>
                  {!l.inPackage && <button className="link" disabled={busy} aria-label={`${t('ev.remove')} ${l.name}`} onClick={() => act(() => api('DELETE', `${E}/fnb/${l.id}`))}>{t('ev.remove')}</button>}</div>}
                {l.status === 'PLANNED' && l.functionId && <span className="muted small">{t('cat.withFunction')}</span>}</>}
            </li>))}</ul>
        </div>))}
      {book && live && (panel === 'food' ? <AddFnb base={base} ev={ev} onDone={() => { setPanel(''); onChanged(); }} onClose={() => setPanel('')} />
        : <div className="actions"><button className="primary" onClick={() => setPanel('food')}>{t('cat.addFnb')}</button></div>)}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <span className="muted small">{t('cat.estimate', { halls: money(ev.estimate.halls), fnb: money(ev.estimate.fnb), pkg: money(ev.estimate.package), total: money(ev.estimate.total) })}</span>
    </div>
  );
}

function SellPackage({ base, ev, onDone, onClose }: { base: string; ev: CateringEvent; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const pkgs = useLive<{ items: Pkg[] }>(`${base}/event-packages`, 120_000);
  const [f, setF] = useState({ packageId: '', guests: ev.expectedGuests ? String(ev.expectedGuests) : '' });
  const { busy, problem, run } = useAction();
  const pk = pkgs.data?.items.find((x) => x.id === f.packageId);
  const total = pk && f.guests ? (Number(pk.perHead.amount) * Number(f.guests)).toFixed(2) : null;
  const go = async () => { if (await run(() => api('PUT', `${base}/events/${ev.id}/package`, { packageId: f.packageId, guests: Number(f.guests) }))) onDone(); };
  return (
    <div className="card inner stack">
      {!pkgs.data ? <Waiting on={pkgs} /> : pkgs.data.items.length === 0 ? <p className="muted small">{t('cat.noPackages')}</p> : <>
        <label>{t('cat.whichPackage')}<select value={f.packageId} onChange={(e) => setF({ ...f, packageId: e.target.value })}><option value="">…</option>
          {pkgs.data.items.map((x) => <option key={x.id} value={x.id}>{x.name} · {t('cat.perPerson', { p: money(x.perHead) })}{x.minGuests ? ` · ${t('cat.minGuests', { n: x.minGuests })}` : ''}</option>)}</select></label>
        <label>{t('cat.guestsGuaranteed')}<input inputMode="numeric" value={f.guests} onChange={(e) => setF({ ...f, guests: digits(e.target.value) })} dir="ltr" /></label>
        {pk && <ul className="plain small">{pk.parts.map((x) => <li key={x.id} className="row between"><span>{x.name}</span><span>{money(x.price)}</span></li>)}</ul>}
        {total && <strong>{t('cat.pkgTotal', { total: money(total) })}</strong>}
        <p className="muted small">{t('cat.sellNote')}</p></>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !f.packageId || !f.guests} onClick={go}>{t('cat.sell')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

function AddFnb({ base, ev, onDone, onClose }: { base: string; ev: CateringEvent; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const menus = useLive<{ items: Menu[] }>(`${base}/catering-menus`, 120_000);
  const [f, setF] = useState({ mode: 'MENU' as 'MENU' | 'ITEM', date: ev.firstDate, functionId: '', menuId: '', name: '', unitPrice: '', quantity: ev.expectedGuests ? String(ev.expectedGuests) : '', serveAt: '', note: '' });
  const { busy, problem, run } = useAction();
  const fns = ev.functions.filter((x) => x.status === 'BOOKED' && x.date === f.date);
  const menu = menus.data?.items.find((m) => m.id === f.menuId);
  const unit = f.mode === 'MENU' ? (menu ? Number(menu.pricePerHead.amount) : 0) : Number(f.unitPrice) || 0;
  const ok = !!f.quantity && (f.mode === 'MENU' ? !!menu : f.name.trim().length >= 2 && !!f.unitPrice);
  const go = async () => { if (await run(() => api('POST', `${base}/events/${ev.id}/fnb`, { date: f.date, quantity: Number(f.quantity), ...(f.functionId ? { functionId: f.functionId } : {}), ...(f.serveAt ? { serveAt: f.serveAt } : {}),
    ...(f.note.trim() ? { note: f.note.trim() } : {}), ...(f.mode === 'MENU' ? { menuId: f.menuId } : { name: f.name.trim(), unitPrice: f.unitPrice }) }))) onDone(); };
  return (
    <div className="card inner stack">
      <div className="chips" role="group" aria-label={t('cat.what')}>{(['MENU', 'ITEM'] as const).map((m) => <button key={m} type="button" className={`chip${m === f.mode ? ' on' : ''}`} aria-pressed={m === f.mode} onClick={() => setF({ ...f, mode: m })}>{t(m === 'MENU' ? 'cat.aMenu' : 'cat.anItem')}</button>)}</div>
      {f.mode === 'MENU'
        ? (!menus.data ? <Waiting on={menus} /> : <label>{t('cat.whichMenu')}<select value={f.menuId} onChange={(e) => setF({ ...f, menuId: e.target.value })}><option value="">…</option>
            {menus.data.items.map((m) => <option key={m.id} value={m.id}>{m.name} · {t('cat.perHead', { p: money(m.pricePerHead) })}{m.minCovers ? ` · ${t('cat.minCovers', { n: m.minCovers })}` : ''}</option>)}</select></label>)
        : <div className="grid2"><label>{t('cat.itemName')}<input value={f.name} placeholder={t('cat.itemNameHint')} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={120} /></label>
            <label>{t('cat.unitPrice')}<input inputMode="decimal" value={f.unitPrice} onChange={(e) => setF({ ...f, unitPrice: price(e.target.value) })} dir="ltr" /></label></div>}
      {menu && menu.courses.length > 0 && <span className="muted small">{menu.courses.join(' · ')}</span>}
      <div className="grid2"><label>{t('sp.date')}<input type="date" min={ev.firstDate} max={ev.lastDate} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value, functionId: '' })} dir="ltr" /></label>
        <label>{t('ev.inFunction')}<select value={f.functionId} onChange={(e) => setF({ ...f, functionId: e.target.value })}><option value="">—</option>{fns.map((x) => <option key={x.id} value={x.id}>{x.eventName}</option>)}</select></label></div>
      <div className="grid2"><label>{t(f.mode === 'MENU' ? 'cat.covers' : 'cat.pieces')}<input inputMode="numeric" value={f.quantity} onChange={(e) => setF({ ...f, quantity: digits(e.target.value) })} dir="ltr" /></label>
        <label>{t('cat.serveAt')}<input type="time" value={f.serveAt} onChange={(e) => setF({ ...f, serveAt: e.target.value })} dir="ltr" /></label></div>
      <label>{t('cat.kitchenNote')}<input value={f.note} placeholder={t('cat.kitchenNoteHint')} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} /></label>
      {ok && <strong>{t('cat.lineTotal', { total: money((unit * Number(f.quantity)).toFixed(2)) })}</strong>}
      <p className="muted small">{t(f.functionId ? 'cat.servedWithFn' : 'cat.servedOwn')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={go}>{t('cat.addFnb')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

function ChangeFnb({ base, ev, line, onDone, onClose }: { base: string; ev: CateringEvent; line: FnbLine; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ date: line.date, functionId: line.functionId ?? '', quantity: String(line.quantity), serveAt: line.serveAt ?? '', note: line.note ?? '' });
  const { busy, problem, run } = useAction();
  const fns = ev.functions.filter((x) => x.status === 'BOOKED' && x.date === f.date);
  const go = async () => { if (await run(() => api('PATCH', `${base}/events/${ev.id}/fnb/${line.id}`, { date: f.date, functionId: f.functionId || null, serveAt: f.serveAt || null, note: f.note.trim() || null,
    ...(line.inPackage ? {} : { quantity: Number(f.quantity) }), version: line.version }))) onDone(); };
  return (
    <div className="stack">
      <strong>{line.name}</strong>
      <div className="grid2"><label>{t('sp.date')}<input type="date" min={ev.firstDate} max={ev.lastDate} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value, functionId: '' })} dir="ltr" /></label>
        <label>{t('ev.inFunction')}<select value={f.functionId} onChange={(e) => setF({ ...f, functionId: e.target.value })}><option value="">—</option>{fns.map((x) => <option key={x.id} value={x.id}>{x.eventName}</option>)}</select></label></div>
      <div className="grid2"><label>{t(line.menuId ? 'cat.covers' : 'cat.pieces')}<input inputMode="numeric" value={f.quantity} disabled={line.inPackage} onChange={(e) => setF({ ...f, quantity: digits(e.target.value) })} dir="ltr" /></label>
        <label>{t('cat.serveAt')}<input type="time" value={f.serveAt} onChange={(e) => setF({ ...f, serveAt: e.target.value })} dir="ltr" /></label></div>
      {line.inPackage && <span className="muted small">{t('cat.pkgCovers')}</span>}
      <label>{t('cat.kitchenNote')}<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !f.quantity} onClick={go}>{t('sp.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}
