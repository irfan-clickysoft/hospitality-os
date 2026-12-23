import { HttpException } from '@nestjs/common';

/** Maps PostgreSQL integrity errors to stable API errors without leaking SQL details. */
export function mapDbError(err: unknown): HttpException | null {
  const e = err as { code?: string; constraint?: string; hint?: string; message?: string };
  // no free database connection in time (pool limits in @hos/db createDb), or a transaction the server ended for sitting idle: busy, not broken
  if (e && typeof e.message === 'string' && e.code === undefined && /timeout exceeded when trying to connect/i.test(e.message)) return busy();
  if (e?.code === '25P03') return busy();
  if (!e || typeof e.code !== 'string' || e.code.length !== 5) return null;
  const c = e.constraint ? ` (${e.constraint})` : '';
  switch (e.code) {
    case '23505':
      if (e.constraint === 'reservation_ota_ref_uq') return new HttpException({ code: 'OTA_REFERENCE_EXISTS', message: 'Another booking already has this OTA reference' }, 409);   // two people entered it at the same moment
      return new HttpException({ code: 'DUPLICATE', message: `That already exists${c}` }, 409);
    case '23P01': return new HttpException({ code: 'OVERLAP', message: `That conflicts with an existing booking or block${c}` }, 409);
    case '23503': return new HttpException({ code: 'REFERENCE_INVALID', message: `A referenced record does not exist or belongs elsewhere${c}` }, 422);
    case '23514': return new HttpException({ code: 'CONSTRAINT_FAILED', message: `A value is outside the allowed range${c}` }, 422);
    case '22P02': case '22007': case '22008': return new HttpException({ code: 'INVALID_INPUT', message: 'A value has an invalid format' }, 400);
    case 'P0001':
      if (e.hint === 'FOLIO_NOT_OPEN') return new HttpException({ code: 'FOLIO_NOT_OPEN', message: 'This folio is closed' }, 409);
      if (e.hint === 'BUSINESS_DATE_CLOSED') return new HttpException({ code: 'BUSINESS_DATE_CLOSED', message: 'That business date is already closed. Post it on the current date instead.' }, 409);
      return null;
    default: return null;
  }
}

const busy = () => new HttpException({ code: 'BUSY', message: 'The system is busy. Try again in a moment.' }, 503);
