import { useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import { useAction } from '../../lib/action.js';
import { Field, SidePanel, StatusBadge } from '../../ui/ds.js';
import { Icon } from '../../ui/icons.js';
import { ErrorLine } from '../../ui/kit.js';
import { Pictures } from './Pictures.js';
import type { Key } from '../../i18n/en.js';
import { BedTypeSelect } from '../../desk/RoomChoice.js';

export interface RoomRow { id: string; number: string; roomTypeId: string; floorId: string | null; bedConfig: string | null; bedType?: string | null; sizeSqm: number | null; description: string | null; smoking: boolean; accessible: boolean; status: 'ACTIVE' | 'INACTIVE'; notes: string | null; version: number; pictures: number }
export interface TypeRow { id: string; code: string; name: string; status: string; bedConfig?: string | null; bedType?: string | null; sizeSqm?: number | null }
export interface FloorRow { id: string; name: string }
const NUMBER = /^[A-Za-z0-9][A-Za-z0-9 -]{0,11}$/;

/** One room: its number, type and floor, and what sets it apart from others of its type — its own beds, size, words and pictures. What is left empty is taken from the room type. */
export function RoomPanel({ base, room, types, floors, onSaved, onClose, onPictures }: { base: string; room: RoomRow | null; types: TypeRow[]; floors: FloorRow[]; onSaved: (made: RoomRow | null) => void; onClose: () => void; onPictures: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ number: room?.number ?? '', roomTypeId: room?.roomTypeId ?? types.find((x) => x.status === 'ACTIVE')?.id ?? '', floorId: room?.floorId ?? '', beds: room?.bedConfig ?? '', bedType: room?.bedType ?? '', size: room?.sizeSqm ? String(room.sizeSqm) : '', about: room?.description ?? '', notes: room?.notes ?? '', accessible: room?.accessible ?? false, smoking: room?.smoking ?? false, active: (room?.status ?? 'ACTIVE') === 'ACTIVE' });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const type = types.find((x) => x.id === f.roomTypeId); const size = f.size.trim() ? Number(f.size) : null; const badSize = size !== null && !(size > 0 && size <= 10000);
  const save = async () => {
    const body = { number: f.number.trim(), roomTypeId: f.roomTypeId, floorId: f.floorId || null, bedConfig: f.beds.trim() || null, bedType: f.bedType || null, sizeSqm: size, description: f.about.trim() || null, notes: f.notes.trim() || null, accessible: f.accessible, smoking: f.smoking };
    const r = await run(() => room ? api<RoomRow>('PATCH', `${base}/rooms/${room.id}`, { ...body, status: f.active ? 'ACTIVE' : 'INACTIVE', version: room.version }) : api<RoomRow>('POST', `${base}/rooms`, body));
    if (r) onSaved(room ? null : { ...r, pictures: 0 });
  };
  return (
    <SidePanel title={room ? t('ps.roomN', { n: room.number }) : t('rm.add')} subtitle={t('ps.roomSub')} onClose={onClose}
      footer={<div className="actions"><button className="primary" disabled={busy || !NUMBER.test(f.number.trim()) || !f.roomTypeId || badSize} onClick={() => void save()}>{t('rm.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>}>
      <div className="grid2">
        <Field label={t('rm.number')} required>{(p) => <input {...p} data-autofocus dir="ltr" value={f.number} onChange={(e) => set({ number: e.target.value })} />}</Field>
        <Field label={t('rm.type')} required>{(p) => <select {...p} value={f.roomTypeId} onChange={(e) => set({ roomTypeId: e.target.value })}>{types.filter((x) => x.status === 'ACTIVE' || x.id === room?.roomTypeId).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}</Field>
        <Field label={t('rm.floor')}>{(p) => <select {...p} value={f.floorId} onChange={(e) => set({ floorId: e.target.value })}><option value="">{t('rm.noFloor')}</option>{floors.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}</Field>
      </div>
      <fieldset className="guestcard"><legend>{t('ps.roomOwn')}</legend>
        <p className="muted small">{t('ps.roomOwnHint')}</p>
        <div className="grid2">
          <Field label={t('bed.type')} hint={type?.bedType ? t('ps.asType', { v: t(`bed.${type.bedType}` as Key) }) : t('bed.typeHint')}>{(p) => <BedTypeSelect {...p} value={f.bedType} sameAsType={!!type?.bedType} onChange={(v) => set({ bedType: v })} />}</Field>
          <Field label={t('ps.bed')} hint={type?.bedConfig ? t('ps.asType', { v: type.bedConfig }) : undefined}>{(p) => <input {...p} maxLength={200} value={f.beds} placeholder={type?.bedConfig ?? t('ps.bedEx')} onChange={(e) => set({ beds: e.target.value })} />}</Field>
          <Field label={t('ps.size')} hint={type?.sizeSqm ? t('ps.asType', { v: type.sizeSqm }) : undefined} error={badSize ? t('ps.sizeErr') : undefined}>{(p) => <input {...p} inputMode="decimal" dir="ltr" value={f.size} placeholder={type?.sizeSqm ? String(type.sizeSqm) : ''} onChange={(e) => set({ size: e.target.value })} />}</Field>
        </div>
        <Field label={t('ps.roomAbout')} hint={t('ps.roomAboutHint')}>{(p) => <textarea {...p} rows={3} maxLength={2000} value={f.about} placeholder={t('ps.roomAboutEx')} onChange={(e) => set({ about: e.target.value })} />}</Field>
      </fieldset>
      {room ? <Pictures base={`${base}/media/room/${room.id}`} title={t('ps.roomMedia', { n: room.number })} hint={t('ps.roomMediaHint', { type: type?.name ?? '' })} onChange={onPictures} /> : <p className="muted small">{t('ps.roomMediaLater')}</p>}
      <Field label={t('ps.staffNote')} hint={t('ps.staffNoteHint')}>{(p) => <input {...p} maxLength={1000} value={f.notes} onChange={(e) => set({ notes: e.target.value })} />}</Field>
      <label className="check"><input type="checkbox" checked={f.accessible} onChange={(e) => set({ accessible: e.target.checked })} /> {t('rm.accessible')}</label>
      <label className="check"><input type="checkbox" checked={f.smoking} onChange={(e) => set({ smoking: e.target.checked })} /> {t('rm.smoking')}</label>
      {room && <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => set({ active: e.target.checked })} /> {t('rm.inUse')}</label>}
      <p className="muted small">{t('rm.note')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </SidePanel>
  );
}

/** "3 photos and videos", or that the room shows its type's. */
export function PictureCount({ n }: { n: number }) { const { t } = useT(); return n > 0 ? <StatusBadge tone="info" icon="check">{t(n === 1 ? 'ps.pics1' : 'ps.picsN', { n })}</StatusBadge> : null; }

/** Every room of the branch by floor. Pressing one opens it with its own pictures, size and words. */
export function RoomList({ rooms, types, floors, onOpen }: { rooms: RoomRow[]; types: TypeRow[]; floors: FloorRow[]; onOpen: (r: RoomRow) => void }) {
  const { t } = useT();
  const groups = [...floors, { id: '', name: t('rm.noFloor') }].map((f) => ({ ...f, rooms: rooms.filter((r) => (r.floorId ?? '') === f.id) })).filter((g) => g.rooms.length > 0);
  return <>{groups.map((g) => (
    <div key={g.id} className="stack"><h4>{g.name}</h4>
      <ul className="plain queue roomrows">{g.rooms.map((r) => { const type = types.find((x) => x.id === r.roomTypeId); const size = r.sizeSqm ?? type?.sizeSqm; const beds = r.bedConfig ?? type?.bedConfig; return (
        <li key={r.id}><button className="qrow slim" onClick={() => onOpen(r)} aria-haspopup="dialog"><span className="q-main"><strong>{t('ps.roomN', { n: r.number })}</strong><span className="muted small">{[type?.name, beds, size ? `${size} m²` : null].filter(Boolean).join(' · ')}</span></span>
          <span className="q-badges">{r.status === 'INACTIVE' && <StatusBadge tone="neutral" icon="x">{t('rm.retired')}</StatusBadge>}<PictureCount n={r.pictures} /></span><span className="q-next"><Icon name="chevron" size={18} /></span></button></li>); })}</ul></div>))}</>;
}
