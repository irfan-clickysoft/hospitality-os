// Revenue Protect pilot scenarios: what the simulator answers for representative bookings at Sunset BnB Creek, Ramna and Boulevard, with the published policies
// and with a sample pilot policy tried as a draft. Books nothing, sends nothing; the draft is deleted at the end. Prints a Markdown table.
// Run it against the API and staff app with the Sunset demo data. Uses the owner's sign-in (all branches) from lib.mjs.
import { session, addDays } from './lib.mjs';

const mgr = await session('owner@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const rows = [];
for (const code of ['CREEK', 'RAMNA', 'BLVD']) {
  const p = props.find((x) => x.code === code || x.name.toUpperCase().endsWith(code)); const P = `/v1/properties/${p.id}`;
  const bd = (await mgr.get(`${P}/today`)).businessDate;
  const rt = (await mgr.get(`${P}/room-types`)).items[0]; const rp = (await mgr.get(`${P}/rate-plans`)).items.find((r) => r.status !== 'RETIRED') ?? (await mgr.get(`${P}/rate-plans`)).items[0];
  const draft = await mgr.post(`${P}/revenue-protect/policies`, { key: `pilot-sample-${code.toLowerCase()}`, name: 'Pilot sample: long or large stays pay half', conditions: { minNights: 5 }, requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 24 } } });
  const S = [
    ['Phone, 2 nights in 14 days, new guest', { source: 'PHONE', channel: 'PHONE', arrival: addDays(bd, 14), nights: 2 }],
    ['Website, tonight, 1 night', { source: 'WEBSITE', channel: 'DIRECT', arrival: bd, nights: 1 }],
    ['WhatsApp, 6 nights in 30 days', { source: 'WHATSAPP', channel: 'DIRECT', arrival: addDays(bd, 30), nights: 6 }],
    ['Phone, 3 rooms, 2 nights in 7 days', { source: 'PHONE', channel: 'PHONE', arrival: addDays(bd, 7), nights: 2, rooms: 3 }],
    ['Booking.com, 2 nights in 10 days (no contract terms entered)', { source: 'OTA_BOOKING_COM', channel: 'OTA', arrival: addDays(bd, 10), nights: 2 }],
    ['Phone, returning guest, 2 nights in 3 days', { source: 'PHONE', channel: 'PHONE', arrival: addDays(bd, 3), nights: 2, guestClasses: ['RETURNING'] }],
  ];
  for (const [label, s] of S) {
    const body = { roomTypeId: rt.id, ratePlanId: rp.id, arrival: s.arrival, departure: addDays(s.arrival, s.nights), source: s.source, channel: s.channel, rooms: s.rooms ?? 1, guestClasses: s.guestClasses ?? ['NEW'] };
    const now = await mgr.post(`${P}/revenue-protect/policies/simulate`, body);
    const pilot = await mgr.post(`${P}/revenue-protect/policies/simulate`, { ...body, draftId: draft.id });
    const f = (m) => (Number(BigInt(m)) / 100).toLocaleString('en-US');
    rows.push(`| ${code} | ${label} | ${f(now.stayTotal)} | ${f(now.terms.requiredMinor)} (${now.terms.basis}, ${now.terms.responsibility}) | ${f(pilot.terms.requiredMinor)} (${pilot.terms.basis}) |`);
  }
  await mgr.call('DELETE', `${P}/revenue-protect/policies/${draft.id}`);
  rows.unshift(`<!-- ${code}: room type ${rt.name}, rate plan ${rp.name}, business date ${bd} -->`);
}
console.log('| Branch | Booking | Stay (PKR) | Advance today (PKR) | With the sample policy (PKR) |\n|---|---|---:|---|---|\n' + rows.filter((r) => r.startsWith('|')).join('\n'));
console.log(rows.filter((r) => r.startsWith('<!--')).join('\n'));
