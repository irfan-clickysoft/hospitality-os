import type { Key } from '../i18n/en.js';
import { usualId } from './home.js';

/** One person on a registration card, as typed. */
export interface Occupant {
  fullName: string; idType: string; idNumber: string; nationality: string; idExpiry: string; ageGroup: 'ADULT' | 'CHILD';
  /** The kind of guest; empty means "worked out from the card". */
  guestType: string; docs: Record<string, { state: 'SEEN' | 'NOT_AVAILABLE'; note?: string }>; foreign: Record<string, string | boolean>; /** Position of the accompanying adult on the card. */ guardian: number | null; /** The ID on file from an earlier stay is being used: the number is not typed. */ onFile?: boolean; /** This person is from the guest's pre-check-in (their position in it): the ID they sent is used; the number shown is masked. */ pre?: number; /** How a companion is related to the main guest. */ relationship: string;
}
export type OccErrors = Partial<Record<'fullName' | 'idType' | 'idNumber' | 'nationality' | 'idExpiry', Key>>;

const digits = (s: string) => s.replace(/[\s-]/g, '');

/** What is wrong with an ID number of this type, or null. Mirrors the server's own rules so the person learns as they leave the field, not after pressing the button. */
export function idNumberError(type: string, raw: string): Key | null {
  const s = raw.trim();
  if (type === 'CNIC' || type === 'NICOP') return /^\d{13}$/.test(digits(s)) ? null : 'ci.e.cnic';
  if (type === 'PASSPORT') return /^[A-Za-z0-9]{5,15}$/.test(s.replace(/\s/g, '')) ? null : 'ci.e.passport';
  return /^[A-Za-z0-9][A-Za-z0-9 /.-]{3,29}$/.test(s.replace(/\s+/g, ' ')) ? null : 'ci.e.otherId';
}

/** The number the way it is printed: 3520212345671 → 35202-1234567-1, a passport in capitals. Left alone when it is not valid yet. */
export function formatId(type: string, raw: string): string {
  const s = raw.trim();
  if ((type === 'CNIC' || type === 'NICOP') && /^\d{13}$/.test(digits(s))) { const d = digits(s); return `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}`; }
  if (type === 'PASSPORT') return s.replace(/\s/g, '').toUpperCase();
  return s;
}

/**
 * What is wrong with one guest's card. Only the main guest must have an ID; children (under 18 have none) and family members covered by the main guest's ID may leave it empty.
 * Whatever is entered must still be valid.
 */
export function checkOccupant(o: Occupant, i: number, foreign: boolean, businessDate: string): OccErrors {
  const e: OccErrors = {};
  const main = i === 0;
  const hasId = o.onFile || o.pre !== undefined || o.idNumber.trim() !== '';
  if (!o.fullName.trim()) e.fullName = 'ci.e.name';
  if (main && foreign && o.idType !== 'PASSPORT') e.idType = 'ci.e.passportOnly';
  if (!hasId) { if (main) e.idNumber = 'ci.e.idNumber'; }
  else if (!o.onFile && o.pre === undefined) { const bad = idNumberError(o.idType, o.idNumber); if (bad) e.idNumber = bad; }
  if (o.nationality.trim() ? o.nationality.trim().length !== 2 : (main || (hasId && o.ageGroup === 'ADULT'))) e.nationality = 'ci.e.nationality';
  if (o.idType === 'PASSPORT' && hasId && o.idExpiry && o.idExpiry < businessDate) e.idExpiry = 'ci.e.expired';
  return e;
}

export const hasErrors = (all: OccErrors[]) => all.some((e) => Object.keys(e).length > 0);

// ───────────── the document matrix ─────────────
export interface MatrixType { type: string; minor: boolean; foreignDetails: boolean; requirements: Array<{ key: string; required: boolean; supplementary: boolean }>; requirementsCorporate: Array<{ key: string; required: boolean; supplementary: boolean }> }
export interface Matrix { strict: boolean; nicopAloneOk: boolean; foreignDetailKeys: string[]; types: MatrixType[] }
export type DocMap = Record<string, { state: 'SEEN' | 'NOT_AVAILABLE'; note?: string }>;
export const FOREIGN_FIELDS = ['passportIssuePlace', 'visaType', 'stayExpiry', 'entryDate', 'entryPort', 'localAddress', 'nextDestination'] as const;

/** The kind of guest the card suggests: the desk can always change it. */
export function suggestType(o: { nationality: string; ageGroup: 'ADULT' | 'CHILD'; idType: string }): string {
  const pk = o.nationality.trim() ? o.nationality.trim().toUpperCase() === 'PK' : o.idType !== 'PASSPORT';          // no nationality yet and a passport: a foreign guest, until told otherwise
  if (o.ageGroup === 'CHILD') return pk ? 'PAKISTANI_MINOR' : 'FOREIGN_MINOR';
  if (!pk) return 'FOREIGN_ADULT';
  return o.idType === 'NICOP' ? 'OVERSEAS_PAKISTANI' : 'PAKISTANI_ADULT';
}
export const typeOf = (o: Occupant) => o.guestType || suggestType(o);

export interface Gap { kind: 'ID' | 'DOCUMENT' | 'DETAIL' | 'GUARDIAN'; key: string }
/** What is still missing for one person, by the matrix the server sent (the server checks again when the card is submitted). */
export function gapsFor(o: Occupant, index: number, all: Occupant[], m: Matrix | null, corporate = false): Gap[] {
  if (!m) return [];
  const t = m.types.find((x) => x.type === typeOf(o));
  if (!t) return [];
  const gaps: Gap[] = [];
  if (o.ageGroup === 'ADULT' && !o.idNumber.trim()) gaps.push({ kind: 'ID', key: 'ID' });
  for (const r of corporate ? t.requirementsCorporate : t.requirements) {
    if (!r.required) continue;
    if (r.key === 'GUARDIAN_ID') { const g = o.guardian; if (g === null || g === undefined || g === index || !all[g] || all[g]!.ageGroup !== 'ADULT' || !all[g]!.idNumber.trim()) gaps.push({ kind: 'GUARDIAN', key: r.key }); continue; }
    const d = o.docs[r.key];
    if (d?.state === 'SEEN') continue;
    if (d?.state === 'NOT_AVAILABLE' && (d.note ?? '').trim().length >= 3) continue;
    gaps.push({ kind: 'DOCUMENT', key: r.key });
  }
  if (t.foreignDetails) {
    for (const k of FOREIGN_FIELDS) if (!String(o.foreign[k] ?? '').trim()) gaps.push({ kind: 'DETAIL', key: k });
    if (o.ageGroup === 'ADULT' && !o.idExpiry) gaps.push({ kind: 'DETAIL', key: 'passportExpiry' });
  }
  return gaps;
}

/**
 * A group's guest list pasted from a message or a spreadsheet, one person per line: name, then in any order the ID number, "child" or "adult", and a two-letter country.
 * "Ali Raza, 35202-1234567-1" · "Sara Raza, child" · "John Smith, GB, 123456789". Lines that cannot be read are returned so the desk can fix them.
 */
export function parseRoster(text: string, home = 'PK'): { people: Occupant[]; skipped: string[] } {
  const people: Occupant[] = []; const skipped: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const [name = '', ...rest] = line.split(/[,;\t]/).map((x) => x.trim()).filter(Boolean);
    if (name.length < 2 || !/\p{L}/u.test(name)) { skipped.push(line); continue; }
    let id = ''; let nat = ''; let age: 'ADULT' | 'CHILD' = 'ADULT';
    for (const tok of rest) {
      if (/^(child|kid|minor|c)$/i.test(tok)) age = 'CHILD';
      else if (/^(adult|a)$/i.test(tok)) age = 'ADULT';
      else if (/^[A-Za-z]{2}$/.test(tok)) nat = tok.toUpperCase();
      else if (/\d/.test(tok) && !id) id = tok;
    }
    const local = usualId(false, home);
    const idType = home === 'PK' ? (!id || /^\d{13}$/.test(digits(id)) ? 'CNIC' : 'PASSPORT') : nat && nat !== home ? 'PASSPORT' : local;
    people.push({ fullName: name, idType, idNumber: id ? formatId(idType, id) : '', nationality: nat || (idType === local ? home : ''), idExpiry: '', ageGroup: age, guestType: '', docs: {}, foreign: {}, guardian: null, relationship: '' });
  }
  return { people, skipped };
}
