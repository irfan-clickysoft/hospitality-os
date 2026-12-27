/**
 * The emails a guest gets after booking on a branch's page (docs/booking-page.md, step 5), in English or Urdu: the language they booked in.
 * Pure functions: the facts come in, a subject, a plain-text body and an HTML body go out. Nothing here reads the database or sends anything.
 *
 * BOOKED     every web booking: confirmed, or (bank transfer) booked and waiting for the money, with the account in full and the deadline
 * CONFIRMED  a booking that waited for its transfer is now confirmed
 * REMINDER   once, before the transfer's deadline
 * LAPSED     the transfer did not arrive in time: the booking has lapsed
 *
 * Every email ends with the guest's choice about offers: how to stop them if they said yes, or that none will come if they did not (CHM-NOT-002).
 */
import { Money } from '@hos/domain-types';

export type Lang = 'en' | 'ur';

/** Why an email did not go, in words kept on booking_email.reason. The manager's screen names the first three in the staff's language. */
export const WHY = {
  OFF: 'Email is not switched on for this system.',
  LATE: 'It waited too long to be sent.',
  NO_ADDRESS: 'The guest gave no usable email address.',
  NOT_NEEDED: 'No longer needed: the booking changed before it was sent.',
} as const;
export type EmailKind = 'BOOKED' | 'CONFIRMED' | 'REMINDER' | 'LAPSED';

export interface EmailFacts {
  kind: EmailKind; lang: Lang;
  guestName: string; business: string;
  hotel: { name: string; city: string | null; address: string | null; phone: string | null; whatsapp: string | null; mapsUrl: string | null; checkIn: string; checkOut: string; timezone: string };
  confirmationNo: string;
  /** Booked, and confirmed only once the transfer arrives. */
  waiting: boolean;
  arrival: string; departure: string;
  rooms: Array<{ name: string; count: number; adults: number; children: number }>;
  currency: string;
  /** The whole stay with tax, what was paid ahead, and what is left. */
  totalMinor: bigint; paidMinor: bigint;
  /** What is still asked ahead of arrival, and by when. */
  advance: { amountMinor: bigint; payBy: Date | null } | null;
  account: { bank: string; branch: string | null; title: string; accountNumber: string | null; iban: string | null } | null;
  /** Full addresses: the guest's own booking page, and the branch's booking page to book again. */
  guestPage: string | null; bookAgain: string | null;
  policy: { cancellation: string; noShow: string } | null;
  /** The guest said yes to offers (and has not taken it back), and the link that stops them. */
  offers: boolean; stopOffers: string | null;
}

type Block =
  | { k: 'title'; text: string }
  | { k: 'p'; text: string }
  | { k: 'h'; text: string }
  | { k: 'rows'; rows: Array<[string, string]> }
  | { k: 'link'; label: string; url: string; note?: string }
  | { k: 'list'; items: string[] }
  | { k: 'foot'; text: string; link?: string; label?: string };

const W = {
  en: {
    dear: (n: string) => `Dear ${n},`,
    thanksConfirmed: (h: string) => `Thank you for booking at ${h}. Your booking is confirmed.`,
    thanksWaiting: (h: string) => `Thank you for booking at ${h}. Your rooms are booked. Your booking is confirmed as soon as the hotel receives your transfer.`,
    nowConfirmed: (h: string) => `Your booking at ${h} is now confirmed.`,
    reminder: (h: string, amount: string, when: string) => `Your booking at ${h} is waiting for your transfer. Please transfer ${amount} by ${when}, or the booking lapses and the rooms go back on sale.`,
    reminderSoon: (h: string, amount: string) => `Your booking at ${h} is waiting for your transfer of ${amount}. If it does not arrive in time, the booking lapses and the rooms go back on sale.`,
    alreadySent: 'Already sent it? Send the receipt from your booking page and the hotel will check it. A receipt sent in time keeps your booking.',
    lapsed: (h: string) => `The transfer for your booking at ${h} did not arrive in time, so the booking has lapsed and the rooms are no longer held for you. Nothing has been charged.`,
    lapsedSent: 'If you have sent the money, call or WhatsApp the hotel with your booking number, and they will sort it out.',
    bookAgain: 'To book again',
    number: 'Booking number', checkIn: 'Check-in', checkOut: 'Check-out', rooms: 'Rooms', total: 'Total', paid: 'Paid in advance', left: 'Left to pay',
    from: (d: string, t: string) => `${d}, from ${t}`, by: (d: string, t: string) => `${d}, by ${t}`, taxIncl: (a: string) => `${a} (tax included)`,
    people: (a: number, c: number) => `${a} ${a === 1 ? 'adult' : 'adults'}${c ? `, ${c} ${c === 1 ? 'child' : 'children'}` : ''}`,
    advanceTitle: 'Advance', advanceAsk: (amount: string, when: string | null) => `The hotel asks for an advance of ${amount}${when ? ` by ${when}` : ''} to keep the booking. Your booking page shows how to pay.`,
    transferTitle: (amount: string, when: string | null) => `Transfer ${amount}${when ? ` by ${when}` : ''}`,
    bank: 'Bank', branch: 'Branch', title: 'Account title', accountNumber: 'Account number', iban: 'IBAN', reference: 'Reference',
    hint: (no: string) => `Write the booking number ${no} in the transfer’s reference, then send the receipt from your booking page. If the transfer has not arrived by then, the booking lapses and the rooms go back on sale.`,
    page: 'Your booking page', pageNote: 'Directions, payments, changes to your booking and more.',
    cancellation: 'Cancellation', map: 'Map', phone: 'Phone', whatsapp: 'WhatsApp', findUs: 'Finding us', stop: 'Stop offers',
    welcome: 'We look forward to welcoming you.',
    offersYes: (b: string) => `You agreed to receive offers from ${b}. To stop them at any time:`,
    offersYesAsk: (b: string) => `You agreed to receive offers from ${b}. To stop them at any time, tell the hotel.`,
    offersNo: (b: string) => `This email is about your booking. You did not ask for offers, so ${b} will not send you any.`,
    subject: {
      booked: (no: string, h: string) => `Booking confirmed: ${no} at ${h}`,
      waiting: (no: string, h: string) => `Booked: ${no} at ${h}, waiting for your transfer`,
      confirmed: (no: string) => `Your booking ${no} is confirmed`,
      reminder: (no: string, when: string | null) => `Reminder: your transfer for booking ${no}${when ? ` is due by ${when}` : ''}`,
      lapsed: (no: string) => `Booking ${no} has lapsed`,
    },
  },
  ur: {
    dear: (n: string) => `محترم ${n}،`,
    thanksConfirmed: (h: string) => `${h} میں بُکنگ کا شکریہ۔ آپ کی بُکنگ کی تصدیق ہو گئی ہے۔`,
    thanksWaiting: (h: string) => `${h} میں بُکنگ کا شکریہ۔ آپ کے کمرے بُک ہو گئے ہیں۔ ہوٹل کو آپ کی ٹرانسفر ملتے ہی بُکنگ کی تصدیق ہو جائے گی۔`,
    nowConfirmed: (h: string) => `${h} میں آپ کی بُکنگ کی اب تصدیق ہو گئی ہے۔`,
    reminder: (h: string, amount: string, when: string) => `${h} میں آپ کی بُکنگ آپ کی ٹرانسفر کی منتظر ہے۔ براہِ کرم ${when} تک ${amount} ٹرانسفر کریں، ورنہ بُکنگ ختم ہو جائے گی اور کمرے دوبارہ بُکنگ کے لیے کھل جائیں گے۔`,
    reminderSoon: (h: string, amount: string) => `${h} میں آپ کی بُکنگ آپ کی ${amount} کی ٹرانسفر کی منتظر ہے۔ اگر یہ وقت پر نہ پہنچی تو بُکنگ ختم ہو جائے گی اور کمرے دوبارہ بُکنگ کے لیے کھل جائیں گے۔`,
    alreadySent: 'ٹرانسفر بھیج چکے ہیں؟ اپنے بُکنگ صفحے سے رسید بھیج دیں، ہوٹل اسے چیک کرے گا۔ وقت پر بھیجی گئی رسید آپ کی بُکنگ برقرار رکھتی ہے۔',
    lapsed: (h: string) => `${h} میں آپ کی بُکنگ کی ٹرانسفر وقت پر نہیں پہنچی، اس لیے بُکنگ ختم ہو گئی ہے اور کمرے اب آپ کے لیے روکے نہیں گئے۔ آپ سے کوئی رقم نہیں لی گئی۔`,
    lapsedSent: 'اگر آپ رقم بھیج چکے ہیں تو بُکنگ نمبر کے ساتھ ہوٹل کو فون یا واٹس ایپ کریں، وہ معاملہ حل کر دیں گے۔',
    bookAgain: 'دوبارہ بُک کرنے کے لیے',
    number: 'بُکنگ نمبر', checkIn: 'چیک اِن', checkOut: 'چیک آؤٹ', rooms: 'کمرے', total: 'کل رقم', paid: 'پیشگی ادا شدہ', left: 'باقی رقم',
    from: (d: string, t: string) => `${d}، ${t} سے`, by: (d: string, t: string) => `${d}، ${t} تک`, taxIncl: (a: string) => `${a} (ٹیکس سمیت)`,
    people: (a: number, c: number) => `${a} بالغ${c ? `، ${c} ${c === 1 ? 'بچہ' : 'بچے'}` : ''}`,
    advanceTitle: 'پیشگی رقم', advanceAsk: (amount: string, when: string | null) => `ہوٹل بُکنگ برقرار رکھنے کے لیے${when ? ` ${when} تک` : ''} ${amount} پیشگی مانگتا ہے۔ ادائیگی کا طریقہ آپ کے بُکنگ صفحے پر ہے۔`,
    transferTitle: (amount: string, when: string | null) => `${when ? `${when} تک ` : ''}${amount} ٹرانسفر کریں`,
    bank: 'بینک', branch: 'برانچ', title: 'اکاؤنٹ ٹائٹل', accountNumber: 'اکاؤنٹ نمبر', iban: 'IBAN', reference: 'حوالہ',
    hint: (no: string) => `ٹرانسفر کے حوالے میں بُکنگ نمبر ${no} لکھیں، پھر اپنے بُکنگ صفحے سے رسید بھیج دیں۔ اگر اس وقت تک ٹرانسفر نہ پہنچی تو بُکنگ ختم ہو جائے گی اور کمرے دوبارہ بُکنگ کے لیے کھل جائیں گے۔`,
    page: 'آپ کا بُکنگ صفحہ', pageNote: 'راستہ، ادائیگیاں، بُکنگ میں تبدیلی اور بہت کچھ۔',
    cancellation: 'منسوخی', map: 'نقشہ', phone: 'فون', whatsapp: 'واٹس ایپ', findUs: 'پتہ اور رابطہ', stop: 'پیشکشیں بند کریں',
    welcome: 'ہم آپ کے منتظر ہیں۔',
    offersYes: (b: string) => `آپ نے ${b} کی طرف سے پیشکشیں وصول کرنے کی اجازت دی ہے۔ انہیں کسی بھی وقت بند کرنے کے لیے:`,
    offersYesAsk: (b: string) => `آپ نے ${b} کی طرف سے پیشکشیں وصول کرنے کی اجازت دی ہے۔ انہیں کسی بھی وقت بند کرنے کے لیے ہوٹل کو بتا دیں۔`,
    offersNo: (b: string) => `یہ ای میل آپ کی بُکنگ کے بارے میں ہے۔ آپ نے پیشکشیں نہیں مانگیں، اس لیے ${b} آپ کو کوئی پیشکش نہیں بھیجے گا۔`,
    subject: {
      booked: (no: string, h: string) => `بُکنگ کی تصدیق: ${h} میں ${no}`,
      waiting: (no: string, h: string) => `بُک ہو گیا: ${h} میں ${no}، آپ کی ٹرانسفر کا انتظار ہے`,
      confirmed: (no: string) => `آپ کی بُکنگ ${no} کی تصدیق ہو گئی`,
      reminder: (no: string, when: string | null) => `یاد دہانی: بُکنگ ${no} کی ٹرانسفر${when ? ` ${when} تک` : ''}`,
      lapsed: (no: string) => `بُکنگ ${no} ختم ہو گئی`,
    },
  },
} as const;

const LOCALE: Record<Lang, string> = { en: 'en-GB', ur: 'ur-PK-u-nu-latn' };
/** "PKR 24,000", or with paisa when there are any: "PKR 1,250.50". The same in both languages. */
export const money = (minor: bigint, currency: string) => {
  const s = Money.ofMinor(minor < 0n ? -minor : minor, currency).toDecimalString(); const [i, f] = s.split('.');
  return `${currency} ${minor < 0n ? '-' : ''}${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${f && !/^0+$/.test(f) ? `.${f}` : ''}`;
};
/** A day of the stay: "Wed, 6 January 2027". */
export const day = (d: string, lang: Lang) => new Intl.DateTimeFormat(LOCALE[lang], { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d.slice(0, 10)}T00:00:00Z`));
/** The hotel's check-in time and the like, "14:00" as "2:00 pm". */
export const clock = (hhmm: string, lang: Lang) => { const [h, m] = hhmm.slice(0, 5).split(':').map(Number); return new Intl.DateTimeFormat(LOCALE[lang], { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' }).format(new Date(Date.UTC(2000, 0, 1, h!, m!))); };
/** A moment at the hotel's own time: "Sun, 27 December 2026 at 10:35 pm". */
export const moment = (at: Date, timezone: string, lang: Lang) =>
  new Intl.DateTimeFormat(LOCALE[lang], { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: timezone }).format(at);

export function bookingEmail(f: EmailFacts): { subject: string; text: string; html: string } {
  const w = W[f.lang]; const h = f.hotel.city ? `${f.hotel.name}, ${f.hotel.city}` : f.hotel.name;
  const advance = f.advance && f.advance.amountMinor > 0n ? f.advance : null;
  const amount = advance ? money(advance.amountMinor, f.currency) : '';
  const when = advance?.payBy ? moment(advance.payBy, f.hotel.timezone, f.lang) : null;
  const blocks: Block[] = [{ k: 'title', text: h }, { k: 'p', text: w.dear(f.guestName) }];

  // what happened
  if (f.kind === 'BOOKED') blocks.push({ k: 'p', text: f.waiting ? w.thanksWaiting(h) : w.thanksConfirmed(h) });
  else if (f.kind === 'CONFIRMED') blocks.push({ k: 'p', text: w.nowConfirmed(h) });
  else if (f.kind === 'REMINDER') blocks.push({ k: 'p', text: when ? w.reminder(h, amount, when) : w.reminderSoon(h, amount) });
  else blocks.push({ k: 'p', text: w.lapsed(h) }, { k: 'p', text: w.lapsedSent });

  // the stay
  const stay: Array<[string, string]> = [[w.number, f.confirmationNo]];
  if (f.kind !== 'LAPSED') {
    stay.push([w.checkIn, w.from(day(f.arrival, f.lang), clock(f.hotel.checkIn, f.lang))], [w.checkOut, w.by(day(f.departure, f.lang), clock(f.hotel.checkOut, f.lang))]);
    stay.push([w.rooms, f.rooms.map((r) => `${r.count} × ${r.name} (${w.people(r.adults, r.children)})`).join('; ')]);
    stay.push([w.total, w.taxIncl(money(f.totalMinor, f.currency))]);
    if (f.paidMinor > 0n) stay.push([w.paid, money(f.paidMinor, f.currency)], [w.left, money(f.totalMinor - f.paidMinor > 0n ? f.totalMinor - f.paidMinor : 0n, f.currency)]);
  } else stay.push([w.checkIn, day(f.arrival, f.lang)]);
  blocks.push({ k: 'rows', rows: stay });

  // money still asked ahead: the account in full for a transfer
  if (advance && (f.kind === 'BOOKED' || f.kind === 'REMINDER')) {
    if (f.waiting || f.account) {
      blocks.push({ k: 'h', text: f.waiting ? w.transferTitle(amount, when) : w.advanceTitle });
      if (!f.waiting) blocks.push({ k: 'p', text: w.advanceAsk(amount, when) });
      if (f.account) {
        const a = f.account; const rows: Array<[string, string]> = [[w.bank, a.bank]];
        if (a.branch) rows.push([w.branch, a.branch]);
        rows.push([w.title, a.title]);
        if (a.accountNumber) rows.push([w.accountNumber, a.accountNumber]);
        if (a.iban) rows.push([w.iban, a.iban.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim()]);
        rows.push([w.reference, f.confirmationNo]);
        blocks.push({ k: 'rows', rows }, { k: 'p', text: w.hint(f.confirmationNo) });
      }
      if (f.kind === 'REMINDER') blocks.push({ k: 'p', text: w.alreadySent });
    } else blocks.push({ k: 'h', text: w.advanceTitle }, { k: 'p', text: w.advanceAsk(amount, when) });
  }

  if (f.kind === 'LAPSED') { if (f.bookAgain) blocks.push({ k: 'link', label: w.bookAgain, url: f.bookAgain }); }
  else if (f.guestPage) blocks.push({ k: 'link', label: w.page, url: f.guestPage, note: w.pageNote });
  if (f.policy && (f.kind === 'BOOKED' || f.kind === 'CONFIRMED')) blocks.push({ k: 'h', text: w.cancellation }, { k: 'list', items: [f.policy.cancellation, f.policy.noShow] });

  // the hotel
  const contact: Array<[string, string]> = [];
  if (f.hotel.phone) contact.push([w.phone, f.hotel.phone]);
  if (f.hotel.whatsapp) contact.push([w.whatsapp, f.hotel.whatsapp]);
  const map = f.hotel.mapsUrl && /^https:\/\//.test(f.hotel.mapsUrl) ? f.hotel.mapsUrl : null;
  if (f.hotel.address || contact.length || map) blocks.push({ k: 'h', text: w.findUs });
  if (f.hotel.address) blocks.push({ k: 'p', text: f.hotel.address });
  if (contact.length) blocks.push({ k: 'rows', rows: contact });
  if (map) blocks.push({ k: 'link', label: w.map, url: map });
  if (f.kind !== 'LAPSED') blocks.push({ k: 'p', text: w.welcome });

  blocks.push(!f.offers ? { k: 'foot', text: w.offersNo(f.business) } : f.stopOffers ? { k: 'foot', text: w.offersYes(f.business), link: f.stopOffers, label: w.stop } : { k: 'foot', text: w.offersYesAsk(f.business) });

  const s = w.subject;
  const subject = (f.kind === 'BOOKED' ? (f.waiting ? s.waiting(f.confirmationNo, f.hotel.name) : s.booked(f.confirmationNo, f.hotel.name))
    : f.kind === 'CONFIRMED' ? s.confirmed(f.confirmationNo) : f.kind === 'REMINDER' ? s.reminder(f.confirmationNo, when) : s.lapsed(f.confirmationNo)).replace(/[\r\n]+/g, ' ').slice(0, 200);
  return { subject, text: asText(blocks), html: asHtml(blocks, f.lang, subject) };
}

function asText(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.k === 'p' || b.k === 'h' || b.k === 'title') out.push(b.text);
    else if (b.k === 'rows') out.push(b.rows.map(([l, v]) => `${l}: ${v}`).join('\n'));
    else if (b.k === 'link') out.push(`${b.label}: ${b.url}${b.note ? `\n${b.note}` : ''}`);
    else if (b.k === 'list') out.push(b.items.map((i) => `- ${i}`).join('\n'));
    else out.push(`—\n${b.text}${b.link ? `\n${b.link}` : ''}`);
  }
  return out.join('\n\n');
}

/** A value with Urdu in it takes the email's own direction, so a line like "1 × Deluxe (2 بالغ)" reads right to left with its brackets in place; one in Latin letters alone (a number, an IBAN, a bank's name) is kept whole. */
const URDU = /[\u0600-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufeff]/;
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const href = (u: string) => (/^https?:\/\//.test(u) ? esc(u) : '#');

/** A plain page that reads well in any mail program: one column, the account in a box, links that say where they go. Urdu runs right to left. */
function asHtml(blocks: Block[], lang: Lang, subject: string): string {
  const rtl = lang === 'ur';
  const font = rtl ? "'Noto Nastaliq Urdu','Jameel Noori Nastaleeq','Urdu Typesetting',Tahoma,Arial,sans-serif" : "-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
  const p = `margin:0 0 16px;line-height:${rtl ? '2' : '1.55'}`;
  const parts = blocks.map((b) => {
    if (b.k === 'title') return `<h1 style="margin:0 0 20px;font-size:20px;line-height:1.4">${esc(b.text)}</h1>`;
    if (b.k === 'p') return `<p style="${p}">${esc(b.text)}</p>`;
    if (b.k === 'h') return `<h2 style="margin:24px 0 8px;font-size:17px">${esc(b.text)}</h2>`;
    if (b.k === 'rows') return `<table role="presentation" style="border-collapse:collapse;margin:0 0 16px;width:100%;background:#f4f2ec;border-radius:8px">${b.rows.map(([l, v]) =>
      `<tr><td style="padding:6px 12px;color:#5d6b72;vertical-align:top;white-space:nowrap">${esc(l)}</td><td style="padding:6px 12px;font-weight:600">${URDU.test(v) ? esc(v) : `<bdi>${esc(v)}</bdi>`}</td></tr>`).join('')}</table>`;
    if (b.k === 'link') return `<p style="${p}"><a href="${href(b.url)}" style="color:#0b63c5;font-weight:600">${esc(b.label)}</a>${b.note ? `<br><span style="color:#5d6b72">${esc(b.note)}</span>` : ''}</p>`;
    if (b.k === 'list') return `<ul style="margin:0 0 16px;padding-inline-start:20px;line-height:${rtl ? '2' : '1.55'}">${b.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`;
    return `<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #ddd;color:#5d6b72;font-size:13px;line-height:${rtl ? '2' : '1.5'}">${esc(b.text)}${b.link ? ` <a href="${href(b.link)}" style="color:#0b63c5">${esc(b.label ?? b.link)}</a>` : ''}</p>`;
  });
  return `<!DOCTYPE html><html lang="${lang}" dir="${rtl ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>`
    + `<body style="margin:0;padding:16px;background:#ffffff;color:#1d2529;font-family:${font};font-size:15px"><div role="main" style="max-width:560px;margin:0 auto;overflow-wrap:anywhere" dir="${rtl ? 'rtl' : 'ltr'}">${parts.join('')}</div></body></html>`;
}
