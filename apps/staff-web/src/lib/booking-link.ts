/** A booking's page, on the room that was pressed. A booking can hold several rooms: without the room, its page falls back to one of its own choosing. */
export const bookingLink = (reservationId: string, lineId?: string | null, tail: '' | '/check-in' | '/check-out' = ''): string =>
  `/reservations/${reservationId}${tail}${lineId ? `?line=${lineId}` : ''}`;
