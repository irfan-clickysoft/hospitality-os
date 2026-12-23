import { useState } from 'react';
import { useT } from '../i18n/index.js';
import { useAuth, useLive } from '../state.js';
import { Badge } from '../ui/kit.js';
import { PictureCount, RoomPanel, type RoomRow as Room, type TypeRow as RoomType } from '../pages/property/RoomPanel.js';
import { Waiting } from '../ui/Waiting.js';

interface Floor { id: string; name: string; sortOrder: number }

/** The rooms of the property: their numbers, types and floors, corrected or added by whoever manages the property. */
export function Rooms() {
  const { t } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const rooms = useLive<{ items: Room[] }>(`${base}/rooms`, 60_000);
  const types = useLive<{ items: RoomType[] }>(`${base}/room-types`, 120_000);
  const structure = useLive<{ floors: Floor[] }>(`${base}/structure`, 120_000);
  const [edit, setEdit] = useState<Room | 'new' | null>(null);
  if (!rooms.data || !types.data || !structure.data) return <Waiting on={[rooms, types, structure]} />;
  const type = (id: string) => types.data!.items.find((x) => x.id === id);
  const floors = [...structure.data.floors, { id: '', name: t('rm.noFloor'), sortOrder: 999 }];
  const manage = can('property.manage');
  return (
    <section className="stack">
      <h2>{t('nav.rooms')}</h2>
      {manage && <div className="actions"><button className="primary" onClick={() => setEdit('new')}>{t('rm.add')}</button></div>}
      {floors.map((f) => { const here = rooms.data!.items.filter((r) => (r.floorId ?? '') === f.id); return here.length === 0 ? null : (
        <div key={f.id} className="stack"><h3>{f.name}</h3>
          <ul className="plain">{here.map((r) => (
            <li key={r.id} className={`card inner row between${r.status === 'INACTIVE' ? ' struck' : ''}`}>
              <span><strong>{r.number}</strong> · {type(r.roomTypeId)?.name ?? ''}{r.notes ? <span className="muted"> — {r.notes}</span> : null}</span>
              <span className="row"><PictureCount n={r.pictures} />{r.status === 'INACTIVE' && <Badge tone="neutral">{t('rm.retired')}</Badge>}{manage && <button className="link" onClick={() => setEdit(r)}>{t('rm.edit')}</button>}</span>
            </li>))}</ul></div>); })}
      {edit && <RoomPanel key={edit === 'new' ? 'new' : edit.id} base={base} room={edit === 'new' ? null : edit} types={types.data.items} floors={structure.data.floors} onPictures={rooms.reload} onSaved={(made) => { setEdit(made); rooms.reload(); }} onClose={() => setEdit(null)} />}
    </section>
  );
}
