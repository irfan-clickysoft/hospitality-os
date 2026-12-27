import { useMemo } from 'react';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAuth, useLive } from '../state.js';
import { HkBadge } from '../ui/kit.js';
import type { RackData } from './types.js';
import { Waiting } from '../ui/Waiting.js';

/** Rooms of one type that can take the stay, with their housekeeping state. A room that is not free for the dates is shown but cannot be chosen. */
export function RoomPicker({ roomTypeId, arrival, departure, value, onChange, guestId }: { roomTypeId: string; arrival: string; departure: string; value: string | null; onChange: (id: string, hk: string) => void; guestId?: string }) {
  const { t, locale } = useT();
  const { property } = useAuth();
  const free = useLive<{ items: Array<{ id: string; number: string; fits: string[] }>; wants: Array<{ match: string; name: string; nameUr: string | null }> }>(`/v1/properties/${property!.id}/available-rooms?roomTypeId=${roomTypeId}&arrival=${arrival}&departure=${departure}${guestId ? `&guestId=${guestId}` : ''}`, 60_000);
  const rack = useLive<RackData>(`/v1/properties/${property!.id}/rack?days=1`, 30_000);
  const rooms = useMemo(() => {                       // free rooms that meet more of the guest's room preferences first (the server's order), then the rest as on the board
    const order = new Map((free.data?.items ?? []).map((x, i) => [x.id, i]));
    return (rack.data?.rooms ?? []).filter((r) => r.roomTypeId === roomTypeId).sort((a, b) => (order.get(a.id) ?? 1e6) - (order.get(b.id) ?? 1e6));
  }, [rack.data, free.data, roomTypeId]);
  if (!free.data || !rack.data) return <Waiting on={[free, rack]} />;
  const ids = new Set(free.data.items.map((i) => i.id));
  const fits = new Map(free.data.items.map((i) => [i.id, i.fits ?? []]));
  const wants = free.data.wants ?? [];
  const label = (m: string) => { const w = wants.find((x) => x.match === m); return w ? (locale === 'ur' && w.nameUr ? w.nameUr : w.name) : m; };
  return (<>
    {wants.length > 0 && <p className="muted small">{t('rp.prefers', { what: wants.map((w) => label(w.match)).join(', ') })}</p>}
    <ul className="plain room-picker" aria-label={t('d.chooseRoom')}>
      {rooms.map((r) => {
        const isFree = ids.has(r.id); const busyNow = r.occupancy !== 'VACANT';
        return (
          <li key={r.id}>
            <button type="button" aria-pressed={value === r.id} className={`wide pick${value === r.id ? ' on' : ''}`} disabled={!isFree} onClick={() => onChange(r.id, r.hkStatus)}>
              <strong>{r.number}</strong> {r.floor && <span className="muted small">{r.floor}</span>} <HkBadge status={r.hkStatus} /> {busyNow && isFree && <span className="muted small">{t(`occ.${r.occupancy}` as Key)}</span>} {!isFree && <span className="muted small">{t('d.notFree')}</span>} {isFree && (fits.get(r.id) ?? []).length > 0 && <span className="small ok-text">{t('rp.fits', { what: fits.get(r.id)!.map(label).join(', ') })}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  </>);
}
