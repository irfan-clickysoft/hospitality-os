import type { GuestIcon } from '../pages/guest/icons.js';
import { readTerms } from './terms.js';

/** A house rule as the hotel wrote it. `sign` and `no` are only set when somebody chose them; otherwise the words decide. */
export interface HouseRule { sign: string | null; no: boolean | null; title: string; text: string }
export interface SignedRule { sign: GuestIcon; no: boolean; title: string; text: string }

/** The signs to choose from, in the order they are offered. */
export const SIGNS = ['smoke', 'paw', 'bottle', 'knife', 'people', 'music', 'loud', 'moon', 'id', 'clock', 'wallet', 'broken', 'family', 'parking', 'car', 'meal', 'fire', 'power', 'water', 'washer', 'clean', 'bed', 'key', 'safe', 'find', 'luggage', 'cctv', 'heart', 'shield', 'call', 'doc', 'info'] as const satisfies readonly GuestIcon[];
const KNOWN = new Set<string>(SIGNS);

const WORDS: Array<[RegExp, GuestIcon]> = [
  [/smok|\bvap(e|ing)|shisha|sheesha|hookah|cigar|tobacco/i, 'smoke'], [/\bpets?\b|\banimals?\b|\bcats?\b|\bdogs?\b/i, 'paw'], [/alcohol|liquor|\bdrugs?\b|narcotic|intoxica|\bwine\b/i, 'bottle'], [/weapon|firearm|\barms\b|ammunition|\bkni(fe|ves)\b/i, 'knife'],
  [/visitor|outsider|unregistered|outside guest|day.?use|occupan|maximum guest|joiner/i, 'people'], [/\bpart(y|ies)\b|gathering|celebration|music|\bevents?\b/i, 'music'], [/\bnois(e|y)|\bloud/i, 'loud'], [/quiet|silen(ce|t)|disturb|night hours/i, 'moon'],
  [/\bcnic\b|\bnicop\b|passport|identi(ty|fication)|\bids?\b|registration|nikah|marriage|married|couples?\b/i, 'id'], [/check.?in|check.?out|arriv|depart|\bearly\b|\blate\b|\btimings?\b/i, 'clock'], [/\block(ed)? out|\bkeys?\b|key.?card|room card/i, 'key'],
  [/valuable|belonging|jewel|locker|\bsafe\b/i, 'safe'], [/\blost\b|left behind|forgotten/i, 'find'], [/damage|\bbreak|broken|breakage|theft|stolen|missing item/i, 'broken'], [/\bpay|advance|deposit|\btax|refund|\bcash\b|\bbills?\b|cancel/i, 'wallet'],
  [/child|\bkids?\b|infant|\bminors?\b|baby|babies/i, 'family'], [/\bpark(ing|ed)?\b|vehicle/i, 'parking'], [/cook|candle|\bfire\b|flammable|\bgas\b|stove|incense|bakhoor/i, 'fire'], [/\bfood\b|kitchen|\bmeals?\b|breakfast|dining|\beat/i, 'meal'],
  [/cctv|camera|surveillance|recording/i, 'cctv'], [/electric|\bac\b|air.?con|\blights?\b|energy|switch(ed)? off|appliance/i, 'power'], [/\bwater\b/i, 'water'], [/laundry|\bwash(ing)?\b|linen|towel|stain/i, 'washer'], [/clean|hygien|tidy|litter|garbage|trash|housekeep/i, 'clean'],
  [/luggage|baggage/i, 'luggage'], [/extra bed|mattress|furniture/i, 'bed'], [/respect|behav|conduct|harass|courte|polite|decen|dress|\bstaff\b|manner/i, 'heart'], [/\blaws?\b|police|legal|security|safety|refuse|evict|\bright(s)? to\b/i, 'shield'], [/emergency|\bcall\b|reception|front desk/i, 'call'],
];
const signOf = (words: string): GuestIcon | null => WORDS.find(([re]) => re.test(words))?.[1] ?? null;

const BAN = /\b(not (be )?(allowed|permitted|tolerated)|prohibited|forbidden|banned)\b/i; const PART = /\b(after|before|beyond|unless|without|except|until|between|outside)\b/i;
/** Whether the words forbid something outright. "Visitors are not allowed after 10 PM" and "The hotel is not responsible" do not. */
function forbids(title: string, text: string): boolean {
  const first = (title || text).split(/(?<=[.!])\s/)[0]!; if (/^no\b(?![ -]?(shows?|later|refund))/i.test(first)) return !PART.test(first);
  if (BAN.test(first)) return !PART.test(first);
  const next = title ? text.split(/(?<=[.!])\s/)[0]! : ''; return !!next && BAN.test(next) && !PART.test(next);
}
export function signed(r: HouseRule): SignedRule {
  return { title: r.title, text: r.text, sign: r.sign && KNOWN.has(r.sign) ? r.sign as GuestIcon : signOf(r.title) ?? signOf(r.text) ?? 'info', no: r.no ?? forbids(r.title, r.text) };
}

const ABBR = /(^|\s)(rs|no|nos|mr|mrs|ms|dr|st|approx|etc|a\.m|p\.m|i\.e|e\.g)\.$/i;
/** One line into its title and the rest: "Smoking: not in the rooms", "Pets - not allowed", or a short first sentence. Nothing is added or left out but the mark between them. */
export function splitRule(line: string): HouseRule {
  const x = line.trim(); const made = (title: string, text: string): HouseRule => ({ sign: null, no: null, title: title.trim(), text: text.trim() });
  const mark = /^(.{2,60}?)(?::\s+|\s+[-–—]\s+)(\S.*)$/s.exec(x); if (mark && !/[.!?]\s/.test(mark[1]!)) return made(mark[1]!, mark[2]!);
  const first = /^(.{2,60}?[.!])\s+(\p{Lu}.*|[\u0600-\u06ff].*)$/su.exec(x); if (first && !ABBR.test(first[1]!)) return made(first[1]!.replace(/\.$/, ''), first[2]!);
  return x.length <= 90 ? made(x, '') : made('', x);
}
/** A pasted list, or the rules typed before there was a list, into rules. Numbers and dashes at the start of a line go; everything else stays. */
export function rulesFromText(raw: string): HouseRule[] {
  const out: HouseRule[] = []; let under: HouseRule | null = null; const more = (r: HouseRule, x: string) => { r.text = r.text ? `${r.text}\n${x}` : x; };
  for (const b of readTerms(raw)) {
    if (b.kind === 'heading') { under = { sign: null, no: null, title: b.text.replace(/:$/, ''), text: '' }; out.push(under); }
    else if (b.kind === 'text') { if (under) more(under, b.text); else out.push(splitRule(b.text)); }
    else for (const p of b.items) { if (p.mark === null && under) more(under, p.text); else { const r = splitRule(p.text); out.push(r); under = p.mark === null ? null : r; } }
  }
  return out;
}
/** What fits: long pasted rules are cut into nothing, only kept within the limits the server has. */
export const LIMITS = { rules: 60, title: 120, text: 1200 } as const;
export const fits = (r: HouseRule): boolean => !!(r.title.trim() || r.text.trim()) && r.title.length <= LIMITS.title && r.text.length <= LIMITS.text;
