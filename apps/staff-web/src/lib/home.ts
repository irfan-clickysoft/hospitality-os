import type { Key } from '../i18n/en.js';

/** The hotel's own country, whose nationals are local guests. The signed-in app sets it (state.tsx); the pages guests open are told it by the server. */
let home = 'PK';
export const setHomeCountry = (c: string | null | undefined): void => { home = c || 'PK'; };
export const homeCountry = (): string => home;

export type IdType = 'CNIC' | 'NICOP' | 'PASSPORT' | 'DRIVING_LICENSE' | 'STATE_ID' | 'OTHER';
/** The kinds of ID to choose from. The CNIC and NICOP are Pakistan's own cards; elsewhere the driving licence comes first. */
export const idTypes = (at: string = home): readonly IdType[] => (at === 'PK' ? ['CNIC', 'NICOP', 'PASSPORT', 'DRIVING_LICENSE', 'OTHER'] : at === 'US' ? ['DRIVING_LICENSE', 'STATE_ID', 'PASSPORT', 'OTHER'] : ['DRIVING_LICENSE', 'PASSPORT', 'OTHER']);
/** What a kind of ID is called there: a driving licence is a driver's license in the United States. */
export const idName = (type: string, at: string = home): Key => (type === 'DRIVING_LICENSE' && at === 'US' ? 'ci.id.DRIVING_LICENSE_US' : `ci.id.${type}` as Key);
/** How a date is written in figures there, as an example. */
export const dateExample = (at: string = home): string => (at === 'US' ? '12/31/2026' : '31/12/2026');
/** The ID a guest is expected to show: a foreign guest a passport, a local one the usual card of the country. */
export const usualId = (foreign = false, at: string = home): IdType => (foreign ? 'PASSPORT' : idTypes(at)[0]!);
