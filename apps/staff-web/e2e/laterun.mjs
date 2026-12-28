// Browser test: a guest who arrives in the morning while last night's audit has not been run. The business date is still yesterday's, but the guest is booked, checked in and charged from today:
// a booking for today can be checked in, a walk-in starts today (or last night, when the desk says so), and Today lists the guests of both days with their dates.
// It moves Boulevard's business date back directly in the development database (DATABASE_URL_ADMIN), and puts it back. Run it on a fresh demo and reset afterwards.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, book, cnic, goTab, BASE, PASSWORD, addDays, setLang } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const SHOTS = process.env.SHOTS;
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN ?? 'postgres://hos_admin:dev@localhost:5432/hos_dev', '-v', 'ON_ERROR_STOP=1', '-qAtc', q], { encoding: 'utf8' }).trim();
const stamp = Date.now().toString().slice(-6);
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const before = (await mgr.get(`${P}/today`)).businessDate;
// the day a guest who comes now arrives on: until 6 AM that is still the day before
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() - 6 * 3_600_000)); const lastNight = addDays(today, -1);
const day = (d) => { const x = new Date(`${d}T00:00:00Z`); return x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }); };
const lineOf = async (id) => (await mgr.get(`${P}/reservations/${id}`)).lines[0];

const signIn = async (email, viewport = { width: 1280, height: 1000 }, scale = SHOTS ? 2 : 1) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: scale })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
};
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }); };
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(500); };
const sheetOf = (page) => page.locator('.sheet').last();
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
try {
  // last night's audit has not been run, and the rooms can be sold from that night on (before 6 AM the demo's own first day is a day later still)
  psql(`BEGIN;
    INSERT INTO inventory_day SELECT (jsonb_populate_record(i, jsonb_build_object('business_date', d::date, 'reserved', 0))).* FROM inventory_day i, generate_series('${lastNight}'::date, '${before}'::date, interval '1 day') d WHERE property_id = '${pid}' AND business_date = '${addDays(before, 20)}' ON CONFLICT DO NOTHING;
    UPDATE property SET business_date = '${lastNight}' WHERE id = '${pid}'; COMMIT;`);
  let b = null; for (const type of ['STD', 'DLX', 'EXE', 'FAM']) { b = await book(mgr, pid, { name: `Morning Arrival ${stamp}`, phone: `0300${stamp}1`, arrival: today, nights: 2, type }).catch(() => null); if (b) break; }
  if (!b) throw new Error('no room free: reset the local demo');
  const typeId = (await lineOf(b.id)).roomType.id; const free = (await mgr.get(`${P}/available-rooms?roomTypeId=${typeId}&arrival=${today}&departure=${addDays(today, 2)}`)).items;
  let room = null; const board = (await mgr.get(`${P}/rack?days=1`)).rooms;
  for (const r of free.filter((x) => board.find((k) => k.id === x.id)?.occupancy === 'VACANT')) { await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined); room ??= r; }
  if (!room) throw new Error('no empty room of the booked type: reset the local demo');
  await mgr.put(`${P}/reservations/${b.id}/rooms/${b.line}/assignment`, { roomId: room.id });

  const desk = await signIn('hira@sunset.local');
  await go(desk, '/today');
  check('Today says that guests who arrive now are booked from today, not for last night', await desk.getByText(new RegExp(`they are booked and charged from ${day(today)}, not from ${day(lastNight)}`)).isVisible());
  const row = desk.getByRole('link', { name: new RegExp(`Morning Arrival ${stamp}`) }).first(); await row.waitFor({ timeout: 10000 });
  check('and lists the guest who is booked for today, with the date', (await row.innerText()).includes(`arrives ${day(today)}`));
  await shot(desk, 'late-today');

  await row.click(); await desk.getByRole('link', { name: /^Check in/ }).or(desk.getByRole('button', { name: /^Check in/ })).first().click(); await desk.locator('#s-room').waitFor({ timeout: 10000 });
  await desk.getByLabel(/^ID number/).first().fill(cnic(Number(stamp.slice(-3)) + 1)); await desk.waitForTimeout(600);
  await shot(desk, 'late-checkin');
  await desk.locator('.actionbar button.primary').click(); await desk.waitForURL(/done=checkin/, { timeout: 15000 });
  const l = await lineOf(b.id);
  check('the guest is checked in, with the dates of the booking', l.status === 'CHECKED_IN' && l.arrival === today && l.departure === addDays(today, 2));
  const f = await mgr.get(`${P}/reservations/${b.id}/folio`);
  check('last night is not on the bill, and never will be: two nights at most', f.postings.filter((p) => p.txnCode === 'ROOM').length === 0 && f.projection.rooms[0].leaveChoices.length === 1 && f.projection.rooms[0].leaveChoices[0].nights === 1);
  await desk.getByRole('button', { name: 'Undo check-in' }).waitFor({ timeout: 8000 });
  check('the check-in can still be undone', true);

  // the walk-in window
  await goTab(desk, 'Bookings'); await desk.getByRole('button', { name: 'Walk-in' }).first().click(); const w = sheetOf(desk);
  const priced = () => desk.waitForFunction(() => /PKR/.test([...document.querySelectorAll('.sheet')].at(-1)?.querySelector('.card.inner .big')?.textContent ?? ''), null, { timeout: 10000 }); await priced();
  const from = w.getByLabel('Arrival', { exact: true }), until = w.getByLabel('Departure', { exact: true });
  check('a walk-in starts today and leaves tomorrow', (await from.inputValue()) === today && (await until.inputValue()) === addDays(today, 1));
  check('the desk is told why, and what to do for a guest who came last night', await w.getByText(`The night audit for ${day(lastNight)} has not been run yet. This guest is booked and charged from today, ${day(today)}. If they came in last night, choose ${day(lastNight)}.`).isVisible());
  await from.scrollIntoViewIfNeeded(); await shot(desk, 'late-walkin');
  await from.fill(lastNight); await w.getByText(`Booked from ${day(lastNight)}, so that night is charged too.`, { exact: false }).waitFor({ timeout: 5000 });
  check('last night can be chosen: the window says that night is charged', (await until.inputValue()) === today);
  await from.fill(today); await priced(); await desk.waitForTimeout(800);
  const type = w.getByLabel('Room type', { exact: false }).first(); const options = await type.locator('option:not([disabled])').evaluateAll((x) => x.map((o) => o.value)); let done = false;
  await w.getByLabel(/Full name|Guest name|^Name/).first().fill(`Walk Morning ${stamp}`); await w.getByLabel(/ID number|CNIC number/).first().fill(cnic(Number(stamp.slice(-3)) + 2));
  for (const id of options) {
    for (const r of board.filter((x) => x.roomTypeId === id && x.occupancy === 'VACANT' && x.id !== room.id)) await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
    await type.selectOption(id); await priced(); await desk.waitForTimeout(900);
    await w.locator('.actions button.primary').last().click();
    done = await w.locator('.ok.big').waitFor({ timeout: 6000 }).then(() => true, () => false); if (done) break;
  }
  if (!done) console.log('The walk-in window says:', (await w.innerText()).replace(/\s+/g, ' ').slice(-500));
  const no = done ? (await w.locator('.ok.big').innerText()).replace(/[^A-Z0-9-]/g, '') : '';
  const made = done ? (await mgr.get(`${P}/reservations?q=${encodeURIComponent(no)}`)).items[0] : null;
  check('the walk-in is in the house from today for one night', !!made && made.status === 'CHECKED_IN' && made.arrival === today && made.departure === addDays(today, 1));
  if (done) await w.getByRole('button', { name: 'Close', exact: true }).last().click();

  // a new booking
  await goTab(desk, 'Bookings'); await desk.getByRole('button', { name: 'New booking' }).first().click(); const n = sheetOf(desk); const nb = n.getByLabel('Arrival', { exact: true }); await nb.waitFor({ timeout: 8000 });
  check('a new booking starts today as well', (await nb.inputValue()) === today && (await n.getByText(/so that night is charged too/).count()) === 0);
  await nb.fill(lastNight);
  check('choosing last night there says that it is charged', await n.getByText(`This booking starts on ${day(lastNight)}, so that night is charged too.`, { exact: false }).isVisible());

  // phone, in Urdu
  const phone = await signIn('hira@sunset.local', { width: 390, height: 844 }, 2);
  await setLang(phone, 'ur'); await go(phone, '/today'); await phone.waitForTimeout(700);
  check('Today fits a phone in Urdu, with the same message', await fits(phone) && await phone.getByText(/سے ہوں گے، .* سے نہیں۔/).isVisible());
  await shot(phone, 'late-today-phone-ur');
  await go(phone, '/reservations?tab=bookings&new=walkin'); await phone.getByText(/کا نائٹ آڈٹ ابھی نہیں چلا/).waitFor({ timeout: 10000 });
  check('and so does the walk-in window', await fits(phone));
  await phone.getByText(/کا نائٹ آڈٹ ابھی نہیں چلا/).scrollIntoViewIfNeeded(); await shot(phone, 'late-walkin-phone-ur');
  await setLang(phone, 'en').catch(() => undefined);
} catch (e) {
  console.log('FAIL stopped:', e.message.split('\n').slice(0, 3).join(' | ')); fail.push('stopped');
  for (const p of browser.contexts().flatMap((c) => c.pages())) { console.log('The page', p.url().replace(/^[^#]*/, ''), 'says:', (await p.locator('body').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900)); await shot(p, 'late-stopped'); }
} finally {
  const s = await session('hira@sunset.local').catch(() => null); if (s) await s.post('/v1/auth/locale', { locale: 'en' }).catch(() => undefined);       // the language is kept with the account
  psql(`UPDATE property SET business_date = '${before}' WHERE id = '${pid}'`);
  await browser.close();
}
console.log(fail.length ? `\n${fail.length} failed` : '\nall passed'); process.exit(fail.length ? 1 : 0);
