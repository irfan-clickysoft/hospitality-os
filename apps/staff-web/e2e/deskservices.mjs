// Browser test, Phase 1 A1 and A2: copying a booking; messages for a guest, wake-up calls, traces for a department, and files kept with a booking.
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, book, cnic, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const tag = String(Date.now()).slice(-7);

// a guest in the house, to take messages and book a wake-up call for
const rooms = (await hira.get(`${P}/rooms`)).items;
let b = null;
for (const type of ['DLX', 'STD', 'EXE', 'FAM', 'STE']) { b = await book(hira, pid, { name: `Desk Guest ${tag}`, phone: `0303${tag}`, arrival: bd, nights: 2, type }).catch(() => null); if (b) break; }
if (!b) throw new Error('no room free for two nights: reset the local demo');
const rtId = (await hira.get(`${P}/reservations/${b.id}`)).lines[0].roomType.id;
let room = null;
for (const r of rooms.filter((x) => x.roomTypeId === rtId)) {
  await hira.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
  try { await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: `Desk Guest ${tag}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(tag.slice(-3)) + 23), nationality: 'PK' }] }); room = r; break; } catch { /* taken */ }
}
if (!room) throw new Error('no free room of the booked type: reset the local demo');

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill(email); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  return page;
};
const page = await signIn('hira@sunset.local');

// 1. a message for the guest, delivered from Guest services
await page.goto(`${BASE}/#/reservations/${b.id}`);
await page.getByText('Take a message', { exact: true }).click();
await page.getByLabel('From', { exact: true }).fill('Mr Siddiqui');
await page.getByLabel('Message', { exact: true }).fill(`Call back about dinner ${tag}`);
await page.getByRole('button', { name: 'Save message' }).click();
const msg = page.getByRole('region', { name: 'Messages for the guest' }).getByRole('listitem').filter({ hasText: `Call back about dinner ${tag}` });
await msg.waitFor();
check('the message shows on the booking, not yet delivered, with who took it', (await msg.textContent()).includes('Not delivered') && (await msg.textContent()).includes('Taken by Hira Malik'));
await page.goto(`${BASE}/#/reservations?tab=services`);
const waiting = page.getByRole('region', { name: 'Messages waiting to be delivered' }).getByRole('listitem').filter({ hasText: `Call back about dinner ${tag}` });
await waiting.waitFor();
check('Guest services lists it with the room number', (await waiting.textContent()).includes(`Room ${room.number}`));
if (shots) await page.screenshot({ path: `${shots}/a2-1-guest-services.png`, fullPage: true });
await waiting.getByLabel('How it was delivered').selectOption('PHONE');
await waiting.getByRole('button', { name: 'Mark delivered' }).click();
await waiting.waitFor({ state: 'detached' });
const delivered = (await hira.get(`${P}/reservations/${b.id}/messages`)).items.find((m) => m.message.includes(tag));
check('delivering it records who and how', delivered.delivered?.how === 'PHONE' && delivered.delivered?.by?.startsWith('Hira Malik'));

// 2. a wake-up call booked on the booking, listed for the night
await page.goto(`${BASE}/#/reservations/${b.id}`);
await page.getByText('Book a wake-up call', { exact: true }).click();
await page.getByLabel('Morning of').fill(addDays(bd, 1)); await page.getByLabel('Time', { exact: true }).fill('06:15');
await page.getByRole('button', { name: 'Book call' }).click();
await page.getByRole('region', { name: 'Wake-up calls' }).getByRole('listitem').first().waitFor();
const calls = (await hira.get(`${P}/wake-up-calls`)).items.filter((c) => c.reservationId === b.id);
check('the call is booked for the room', calls.length === 1 && calls[0].room === room.number && !calls[0].closed);

// 3. a trace for housekeeping, seen by the housekeeper on the day
await page.getByText('Add a trace', { exact: true }).click();
await page.getByLabel('Department').selectOption('HOUSEKEEPING');
await page.getByLabel('On', { exact: true }).fill(bd);
await page.getByLabel('What to do').fill(`Extra pillows ${tag}`);
await page.getByRole('button', { name: 'Save', exact: true }).click();
await page.getByRole('region', { name: 'Traces' }).getByRole('listitem').filter({ hasText: `Extra pillows ${tag}` }).waitFor();
check('the trace shows on the booking', true);

// 4. a file kept with the booking
await page.getByLabel('What it is').selectOption('COMPANY_LETTER');
await page.getByLabel('Add a file').setInputFiles({ name: 'letter.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% letter\n%%EOF\n') });
const file = page.getByRole('region', { name: 'Files' }).getByRole('listitem').filter({ hasText: 'letter.pdf' });
await file.waitFor();
check('the file is listed with who added it', (await file.textContent()).includes('Company letter') && (await file.textContent()).includes('added by Hira Malik'));
if (shots) await page.screenshot({ path: `${shots}/a2-2-booking-blocks.png`, fullPage: true });

// 5. copying the booking: a new booking for the same guest on new dates, priced afresh
await page.getByRole('button', { name: 'Copy booking' }).click();
const sheet = page.getByRole('dialog', { name: /^Copy booking/ }); await sheet.waitFor();
check('the copy starts from the same guest details and nights', (await sheet.getByLabel('Nights').inputValue()) === '2');
await sheet.getByLabel('Arrival').fill(addDays(bd, 20));
await sheet.getByRole('button', { name: 'Check availability' }).click();
await sheet.getByRole('button', { name: /^Continue/ }).click();                       // the same room type is already picked
const same = sheet.getByRole('button', { name: `Same guest: Desk Guest ${tag}` });
await same.waitFor();
await same.click();
await sheet.getByRole('button', { name: 'Confirm booking' }).click();
await page.waitForTimeout(1500);
const orig = await hira.get(`${P}/reservations/${b.id}`);
const copied = orig.history.find((h) => h.action === 'COPIED_TO');
check('the original booking records the copy', !!copied);
if (copied) { const c = await hira.get(`${P}/reservations/${copied.details.reservationId}`); check('the copy is for the same guest on the new dates, with nothing paid', c.guest.id === orig.guest.id && c.lines[0].arrival === addDays(bd, 20) && c.guarantee.depositPaid.amount === '0.00'); }
await page.keyboard.press('Escape');

// 6. the housekeeper sees the trace in their list and marks it done
const hk = await signIn('sana@sunset.local');
await hk.goto(`${BASE}/#/housekeeping?tab=traces`);
const tr = hk.getByRole('listitem').filter({ hasText: `Extra pillows ${tag}` }); await tr.waitFor();
check('housekeeping sees the trace with the room', (await tr.textContent()).includes(`Room ${room.number}`));
if (shots) await hk.screenshot({ path: `${shots}/a2-3-housekeeping-traces.png`, fullPage: true });
await tr.getByRole('button', { name: 'Mark done' }).click();
await tr.getByText('Done', { exact: true }).waitFor();
check('marking it done records who', (await hira.get(`${P}/reservations/${b.id}/traces`)).items.some((x) => x.message.includes(tag) && x.done?.by));

await browser.close();
if (fail.length) { console.log(`\n${fail.length} failed`); process.exit(1); }
console.log('\nall passed');
