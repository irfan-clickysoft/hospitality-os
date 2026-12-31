/** The hotel's own country, whose nationals are local guests. The signed-in app sets it (state.tsx); the pages guests open are told it by the server. */
let home = 'PK';
export const setHomeCountry = (c: string | null | undefined): void => { home = c || 'PK'; };
export const homeCountry = (): string => home;

export type IdType = 'CNIC' | 'NICOP' | 'PASSPORT' | 'DRIVING_LICENSE' | 'OTHER';
/** The kinds of ID to choose from. The CNIC and NICOP are Pakistan's own cards; elsewhere the driving licence comes first. */
export const idTypes = (at: string = home): readonly IdType[] => (at === 'PK' ? ['CNIC', 'NICOP', 'PASSPORT', 'DRIVING_LICENSE', 'OTHER'] : ['DRIVING_LICENSE', 'PASSPORT', 'OTHER']);
/** The ID a guest is expected to show: a foreign guest a passport, a local one the usual card of the country. */
export const usualId = (foreign = false, at: string = home): IdType => (foreign ? 'PASSPORT' : idTypes(at)[0]!);
