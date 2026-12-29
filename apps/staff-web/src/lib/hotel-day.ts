import { useAuth, useLive } from '../state.js';

/** The open business date, and the day a guest who arrives now is booked from. They differ in the morning while last night's night audit has not been run: the books are still on yesterday, the guest arrives today. */
export interface HotelDay { businessDate: string; arrivalDate: string }

/** The day a stay is checked in on: the open business date for a booking that has begun, today for one that begins while the night audit is late. The server decides the same way. */
export const checkInDay = (d: HotelDay, arrival: string): string => (arrival <= d.businessDate ? d.businessDate : d.arrivalDate);
/** Whether a booked room may be checked in now by its dates: arriving today or earlier, and not past its departure. */
export const arrivesNow = (d: HotelDay, l: { arrival: string; departure: string }): boolean => { const day = checkInDay(d, l.arrival); return l.arrival <= day && day < l.departure; };

/** The branch's day, kept up to date. `ready` is false until the server has answered (or cannot be reached), so that a window does not open on an old date. */
export function useHotelDay(): HotelDay & { ready: boolean } {
  const { property } = useAuth();
  const d = useLive<Partial<HotelDay>>(`/v1/properties/${property!.id}/today`, 60_000);
  const businessDate = d.data?.businessDate ?? property!.businessDate;
  return { businessDate, arrivalDate: d.data?.arrivalDate ?? businessDate, ready: !!d.data || !d.loading };
}
