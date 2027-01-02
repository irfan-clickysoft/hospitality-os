import type { Transaction } from 'kysely';
import type { DB } from '@hos/db';

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'prof', 'sir', 'madam']);
/** What tells a father from a son of the same name. */
const SUFFIX = new Set(['jr', 'sr', 'junior', 'senior', 'ii', 'iii', 'iv']);
function words(name: string): { words: string[]; suffix: string } {
  const all = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’`]/g, '').split(/[^\p{L}\p{N}]+/u).filter((w) => w && !TITLES.has(w));
  return { words: all.filter((w) => !SUFFIX.has(w)), suffix: all.filter((w) => SUFFIX.has(w)).join(' ').replace('junior', 'jr').replace('senior', 'sr') };
}
/**
 * Whether two names can be the same person's: "Abigail Russell" with "Russell, Abigail", "Dr. Abigail M. Russell" or "Abigail R". A middle name may be missing and a
 * last name cut to its initial. Two people at one address often share a phone, so "J Smith" is not taken for "John Smith" (nor for Jane), nor "John Smith Jr" for his father.
 */
export function sameName(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.words.length || !y.words.length || x.suffix !== y.suffix) return false;
  const [short, long] = x.words.length <= y.words.length ? [x.words, y.words] : [y.words, x.words];
  const left = [...long]; const take = (fits: (w: string) => boolean) => { const i = left.findIndex(fits); if (i < 0) return false; left.splice(i, 1); return true; };
  const full = short.filter((w) => w.length > 1), initials = short.filter((w) => w.length === 1);
  if (!full.every((w) => take((l) => l === w)) || !initials.every((w) => take((l) => l.startsWith(w)))) {
    // the longer name may be the one with initials in it: "Abigail M Russell" and "Abigail Marie Russell" have as many words
    return short.length === long.length && short.every((w, i) => w === long[i] || (i > 0 && (w.length === 1 ? long[i]!.startsWith(w) : long[i]!.length === 1 && w.startsWith(long[i]!))));
  }
  return full.length >= 2 || short.join(' ') === long.join(' ') || (full.length === 1 && short[0] === full[0] && long[0] === full[0]);
}

export interface OnFile { id: string; full_name: string; email: string | null; nationality: string | null; notes: string | null; residency: string; byPhone: string | null; byEmail: string | null; names: string[] }
/** The guests on file with any of these numbers or addresses. One found under a profile that was merged is given as the profile kept. */
export async function guestsOnFile(trx: Transaction<DB>, norms: Iterable<string>, emails: Iterable<string>): Promise<OnFile[]> {
  const n = [...norms], m = [...emails]; if (!n.length && !m.length) return [];
  const rows = await trx.selectFrom('guest as g').leftJoin('guest as k', (j) => j.onRef('k.id', '=', 'g.merged_into').onRef('k.tenant_id', '=', 'g.tenant_id'))
    .select(['g.id', 'g.full_name', 'g.email', 'g.nationality', 'g.notes', 'g.residency', 'g.phone_norm', 'k.id as k_id', 'k.full_name as k_name', 'k.email as k_email', 'k.nationality as k_nationality', 'k.notes as k_notes', 'k.residency as k_residency'])
    .where((e) => e.or([...(n.length ? [e('g.phone_norm', 'in', n)] : []), ...(m.length ? [e('g.email', 'in', m)] : [])])).orderBy('g.created_at').orderBy('g.id').execute();
  return rows.map((r) => ({ ...(r.k_id ? { id: r.k_id, full_name: r.k_name!, email: r.k_email, nationality: r.k_nationality, notes: r.k_notes, residency: r.k_residency! } : { id: r.id, full_name: r.full_name, email: r.email, nationality: r.nationality, notes: r.notes, residency: r.residency }),
    byPhone: r.phone_norm, byEmail: r.email, names: r.k_id ? [r.k_name!, r.full_name] : [r.full_name] }));
}
interface Contact { name: string; norm: string | null; email: string | null }
const shares = (a: { norm: string | null; email: string | null }, b: { norm: string | null; email: string | null }) => (!!a.norm && a.norm === b.norm) || (!!a.email && a.email === b.email);
/** The same person among those on file: a shared phone or email and a name that agrees. `other` is someone else found with that phone or email. */
export function matchOnFile(rows: OnFile[], p: Contact): { same?: OnFile; other?: OnFile } {
  const near = rows.filter((g) => shares(p, { norm: g.byPhone, email: g.byEmail })); const same = near.find((g) => g.names.some((x) => sameName(x, p.name)));
  return same ? { same } : { other: near[0] };
}
/** The same among the earlier rows of a sheet. */
export function matchEarlier<T extends Contact>(rows: T[], p: Contact): { same?: T; other?: T } {
  const near = rows.filter((g) => shares(p, g)); const same = near.find((g) => sameName(g.name, p.name));
  return same ? { same } : { other: near[0] };
}
