// Writes every text of the booking page in English and Urdu to one spreadsheet file, for a native Urdu speaker to review before a branch's page
// is turned on for guests (docs/booking-page-pilot.md):
//     pnpm exec tsx scripts/export-booking-page-urdu.ts      -> docs/urdu-review-booking-page.csv
// What a guest reads (the page, and each email in full, as an example booking would get it), then what staff read (the manager's screen and the
// guide under Help). Open the CSV in Excel or Google Sheets (UTF-8). Fill "Urdu (your correction)" only where the current Urdu is wrong or awkward.
import { readFileSync, writeFileSync } from 'node:fs';
import { bookingEmail, type EmailFacts } from '../apps/api/src/booking-page/emails.js';
import { en as pageEn, ur as pageUr } from '../apps/staff-web/src/book/words.js';
import { bpEn, bpUr } from '../apps/staff-web/src/i18n/bp.js';
import { en as appEn } from '../apps/staff-web/src/i18n/en.js';
import { ur as appUr } from '../apps/staff-web/src/i18n/ur.js';
import { FAQ, TOPICS } from '../apps/staff-web/src/lib/help-content.js';

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const rows: string[][] = [];
const add = (key: string, where: string, en: string, ur: string) => rows.push([key, where, en, ur, '', '']);

// what a guest reads: the page, and the words they agree to for offers (kept with their yes, so worded once on the server)
for (const k of Object.keys(pageEn) as Array<keyof typeof pageEn>) add(`page.${k}`, 'Booking page (guests)', pageEn[k], pageUr[k]);
const holds = readFileSync(new URL('../apps/api/src/booking-page/holds.ts', import.meta.url), 'utf8');
const said = (name: string) => holds.match(new RegExp(`export const ${name} = '([^']*)'`))?.[1] ?? '';
add('page.offersConsent', 'Booking page (guests): the offers box', said('OFFERS_WORDS'), said('OFFERS_WORDS_UR'));

// the emails, each whole, as an example booking gets them
const facts = (o: Partial<EmailFacts>): EmailFacts => ({
  kind: 'BOOKED', lang: 'en', guestName: 'Ayesha Siddiqui', business: 'Sunset', confirmationNo: 'CR-1042', waiting: false,
  hotel: { name: 'Sunset Creek', city: 'Karachi', address: '12 Creek Road, Clifton', phone: '021 3512 3456', whatsapp: '0300 1234567', mapsUrl: 'https://maps.example/creek', checkIn: '14:00', checkOut: '12:00', timezone: 'Asia/Karachi' },
  arrival: '2027-01-10', departure: '2027-01-12', rooms: [{ name: 'Deluxe', count: 1, adults: 2, children: 0 }], currency: 'PKR', totalMinor: 2_320_000n, paidMinor: 0n,
  advance: null, account: null, guestPage: 'https://stay360.example/#/b/abc', bookAgain: 'https://stay360.example/book/sunset/creek',
  policy: { cancellation: 'Free cancellation until 2 days before arrival.', noShow: 'One night is charged if you do not arrive.' }, offers: true, stopOffers: 'https://stay360.example/book/stop-offers?t=abc', ...o,
});
const transfer = { waiting: true, advance: { amountMinor: 1_160_000n, payBy: new Date('2027-01-03T07:00:00Z') },
  account: { bank: 'Meezan Bank', branch: 'Clifton', title: 'Sunset BnB', accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678' } };
const emails: Array<[string, string, Partial<EmailFacts>]> = [
  ['email.booked', 'Email: booked, paying at the hotel', {}],
  ['email.bookedTransfer', 'Email: booked, waiting for the bank transfer', transfer],
  ['email.confirmed', 'Email: the transfer arrived, confirmed', { kind: 'CONFIRMED', paidMinor: 1_160_000n }],
  ['email.reminder', 'Email: reminder before the transfer is due', { kind: 'REMINDER', ...transfer }],
  ['email.lapsed', 'Email: the transfer did not come, the booking lapsed', { kind: 'LAPSED', waiting: false, offers: false, stopOffers: null }],
];
for (const [key, where, o] of emails) {
  const e = bookingEmail(facts(o)), u = bookingEmail(facts({ ...o, lang: 'ur' }));
  add(key, where, `${e.subject}\n\n${e.text}`, `${u.subject}\n\n${u.text}`);
}

// what staff read: the manager's screen and the call-back requests, then the guide under Help
for (const k of Object.keys(bpEn) as Array<keyof typeof bpEn>) add(k, 'Staff: the booking page screen, Setup check and inbox', bpEn[k], bpUr[k]);
add('cbk.intro', 'Staff: Call-backs', appEn['cbk.intro'], (appUr as Record<string, string>)['cbk.intro'] ?? '');
for (const t of TOPICS.filter((x) => ['webbookings', 'webtransfers', 'callbacks', 'bookingpage'].includes(x.id))) {
  const where = `Staff: Help, "${t.title.en}"`;
  add(`help.${t.id}.title`, where, t.title.en, t.title.ur); add(`help.${t.id}.what`, where, t.what.en, t.what.ur);
  t.steps.forEach((s, i) => add(`help.${t.id}.step${i + 1}`, where, s.en, s.ur));
  (t.tips ?? []).forEach((s, i) => add(`help.${t.id}.tip${i + 1}`, where, s.en, s.ur));
}
FAQ.filter((f) => /website/.test(f.q.en)).forEach((f, i) => { add(`help.faq.web${i + 1}.q`, 'Staff: Help, questions', f.q.en, f.q.ur); add(`help.faq.web${i + 1}.a`, 'Staff: Help, questions', f.a.en, f.a.ur); });

const head = ['Key (do not change)', 'Where it appears', 'English', 'Urdu (current)', 'Urdu (your correction)', 'Note'].map(q).join(',');
writeFileSync(new URL('../docs/urdu-review-booking-page.csv', import.meta.url), `\uFEFF${[head, ...rows.map((r) => r.map(q).join(','))].join('\r\n')}\r\n`);
console.log(`wrote docs/urdu-review-booking-page.csv: ${rows.length} texts`);
