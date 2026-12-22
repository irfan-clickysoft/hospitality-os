// Browser test: a guest due out today wants to stay on, but their room is given to the next booking. The rooms list must still show the guest who is in the room; the extend screen
// must say whose the room is, and move and extend the guest in one step; the next guest can then check in. A room left early is free on the calendar again.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, cnic, BASE, PASSWORD, addDays } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const mgr = await session('manager@sunset.local'); const stamp = Date.now().toString().slice(-6);
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const day0 = (await mgr.get(`${P}/today`)).businessDate; const bd = addDays(day0, 1);
const free = (await mgr.get(`${P}/available-rooms?arrival=${day0}&departure=${addDays(day0, 6)}`)).items; const by = {}; for (const r of free) (by[r.roomTypeId] ??= []).push(r);
const T = Object.keys(by).sort((a, b) => by[b].length - by[a].length)[0]; if ((by[T] ?? []).length < 3) throw new Error('three rooms of one type are not free: reset the local demo');
const [A, B, C] = by[T]; for (const r of [A, B, C]) await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
let n = 0, k = Number(stamp.slice(-3));
const occ = (name) => ({ occupants: [{ fullName: name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(k++), nationality: 'PK' }] });
const book = async (name, from, to, room) => {
  const g = await mgr.post('/v1/guests', { fullName: `${name} ${stamp}`, phone: `0301${stamp}${n}`, nationality: 'PK' }); const q = await mgr.post(`${P}/quotes`, { arrival: from, departure: to, adults: 1, children: 0, residency: 'RESIDENT' });
  const o = q.options.find((x) => (x.roomTypeId ?? x.roomType?.id) === T); const r = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: o.quoteToken }] }, { 'idempotency-key': `so-${stamp}-${n++}` });
  await mgr.put(`${P}/reservations/${r.id}/rooms/${r.lines[0].id}/assignment`, { roomId: room.id }); return { id: r.id, line: r.lines[0].id, no: r.confirmationNo, name: `${name} ${stamp}` };
};
const arrive = (x) => mgr.post(`${P}/reservations/${x.id}/rooms/${x.line}/check-in`, occ(x.name));
// Mover came to room B for the week and leaves early; Stayer is in room A until tomorrow; Next has room A from tomorrow
const stayer = await book('Stayer', day0, bd, A); await arrive(stayer); const mover = await book('Mover', day0, addDays(day0, 5), B); await arrive(mover); const next = await book('Next', bd, addDays(bd, 3), A);
const db = String(execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', 'select current_database()'])).trim(); if (db !== 'hos_dev') throw new Error('the business date is only moved on the local demo');
const setDay = (d) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', `update property set business_date = '${d}' where id = '${pid}'`]); setDay(bd);
try {
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('hira@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor();
const go = async (h) => { await page.evaluate((x) => { window.location.hash = x; }, h); await page.waitForTimeout(700); }; const shot = (x) => page.screenshot({ path: `${process.env.SHOTS ?? '.'}/${x}.png` });

// 1. the rooms list and the calendar
await go('/rooms'); const row = (r) => page.locator('ul.queue li').filter({ has: page.locator('.room-chip', { hasText: new RegExp(`^${r.number}$`) }) });
await row(A).waitFor(); let x = await row(A).innerText();
check('Rooms shows the guest who is in the room on their last day, and who is next', x.includes(stayer.name) && /Due out today/.test(x) && x.includes(`Next: ${next.name}`)); await shot('stayon-rooms');
await go('/calendar'); const lane = (r) => page.locator('.rack-row').filter({ has: page.locator('.rack-name strong', { hasText: new RegExp(`^${r.number}$`) }) }); await lane(A).waitFor();
check('the calendar says who is due out of the room', (await lane(A).locator('.rack-out').innerText()).includes(stayer.name));

// 2. the next guest cannot be checked in yet, and the page says why
await go(`/reservations/${next.id}/check-in?line=${next.line}`); await page.getByText(`Room ${A.number} still has a guest checked in: ${stayer.name}`).waitFor({ timeout: 8000 }).catch(() => undefined);
check('check-in names the guest still in the room and links to their booking', (await page.getByText(`Room ${A.number} still has a guest checked in: ${stayer.name} (${stayer.no})`).count()) === 1 && (await page.getByRole('button', { name: 'Open that booking' }).count()) === 1);

// 3. extend the guest into another room in one step
await go(`/reservations/${stayer.id}?line=${stayer.line}`); await page.getByRole('button', { name: 'Extend stay' }).first().click(); const sheet = page.getByRole('dialog'); await sheet.getByText(/is given to/).waitFor(); x = await sheet.innerText();
check('Extend says whose the room is', x.includes(`Room ${A.number} is given to ${next.name} (${next.no})`)); check('and offers free rooms, not the one with a guest in it', x.includes(`Room ${C.number}`) && !x.includes(`Room ${B.number}`));
check('it cannot be confirmed before a room is chosen', await sheet.getByRole('button', { name: /^Extend to/ }).isDisabled());
await sheet.getByRole('radio', { name: new RegExp(`Room ${C.number}`) }).check(); await shot('stayon-extend');
await sheet.getByRole('button', { name: new RegExp(`Move to ${C.number} and extend`) }).click(); await sheet.getByText(`The guest is now in room ${C.number}`).waitFor({ timeout: 10000 });
let l = (await mgr.get(`${P}/reservations/${stayer.id}`)).lines[0]; check('the guest is in the new room for the extra night', l.assignedRoom.number === C.number && l.departure === addDays(bd, 1) && l.status === 'CHECKED_IN');

// 4. the old room is cleaned, and the next guest takes it
await mgr.put(`${P}/housekeeping/rooms/${A.id}/status`, { status: 'CLEAN' }); await arrive(next); check('the next guest is checked in to the room', (await mgr.get(`${P}/reservations/${next.id}`)).lines[0].status === 'CHECKED_IN');

// 5. a room left early is free on the calendar from the day the guest left
await mgr.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk' }).catch(() => undefined);
const due = (await mgr.get(`${P}/reservations/${mover.id}/folio`)).projection.balanceLeavingToday; if (Number(due.amount) > 0) await mgr.post(`${P}/reservations/${mover.id}/payments`, { kind: 'PAYMENT', method: 'CASH', amount: due.amount }, { 'idempotency-key': `sop-${stamp}` });
await mgr.post(`${P}/reservations/${mover.id}/rooms/${mover.line}/check-out`, { reason: 'Left early' }); await go('/today'); await go('/calendar'); await lane(B).waitFor(); await page.waitForTimeout(500);
check('a room left early can be booked from today on the calendar', (await lane(B).locator('.bar').count()) === 0 && (await lane(B).locator('button.cell').first().getAttribute('aria-label')).endsWith(bd)); await shot('stayon-calendar');
await page.setViewportSize({ width: 390, height: 844 }); await go(`/reservations/${next.id}?line=${next.line}`); check('no sideways scroll on a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
} finally { setDay(day0); await browser.close(); }
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
