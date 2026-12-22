// Browser test: one booking of three rooms arriving today. After the first room is checked in, the front desk must still be offered "Check in" for the other two:
// at the top of the page (the next room waiting) and on each room's own card. Rows on Today, and "Cancel this room" / "Mark this room no-show", act on the room that was pressed.
import { chromium } from 'playwright';
import { session, cnic, BASE, PASSWORD, addDays } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6); const guest = `Three Rooms ${stamp}`;
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const g = await mgr.post('/v1/guests', { fullName: guest, phone: `0300${stamp}4`, nationality: 'PK' });
const q = await mgr.post(`${P}/quotes`, { arrival: bd, departure: addDays(bd, 2), adults: 2, children: 0, residency: 'RESIDENT' });
// three rooms of whatever is free tonight: of one type if there are three, else a mix
let r = null; const mixes = [...q.options.map((o) => [o, o, o]), ...q.options.flatMap((a) => q.options.filter((b) => b !== a).map((b) => [a, a, b])), q.options.slice(0, 3)];
for (const [i, m] of mixes.entries()) { r = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: m.map((o) => ({ quoteToken: o.quoteToken })) }, { 'idempotency-key': `mr-${stamp}-${i}` }).catch(() => null); if (r) break; }
if (!r || r.lines.length !== 3) throw new Error('three rooms are not free tonight: reset the local demo');
const rooms = (await mgr.get(`${P}/rooms`)).items; const typeId = (l) => l.roomTypeId ?? l.roomType.id;
// give each room of the booking its own number, clean, before anyone arrives
const taken = new Set();
for (const l of r.lines) for (const x of rooms.filter((x) => x.roomTypeId === typeId(l) && !taken.has(x.id))) {
  await mgr.put(`${P}/housekeeping/rooms/${x.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
  try { await mgr.put(`${P}/reservations/${r.id}/rooms/${l.id}/assignment`, { roomId: x.id }); taken.add(x.id); l.no = x.number; break; } catch { /* not free: try the next */ }
}
if (r.lines.some((l) => !l.no)) throw new Error('could not give the three rooms their numbers: reset the local demo');
const [one, two, three] = r.lines;
const live = async () => Object.fromEntries((await mgr.get(`${P}/reservations/${r.id}`)).lines.map((l) => [l.id, l.status]));

const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('hira@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor();
const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);
const card = (l) => page.locator('.linecard').filter({ hasText: `Room ${l.no}` });
const top = page.locator('.head-actions');
/** Checks a guest in on the check-in page that is open. */
const finish = async (name, k) => {
  await page.getByRole('heading', { name: 'Check in', exact: true }).waitFor();
  const n = page.getByLabel(/^(Full name|Name)/).first(); if (!(await n.inputValue())) await n.fill(name);
  await page.getByLabel(/^ID number/).first().fill(cnic(Number(stamp.slice(-3)) + k));
  await page.getByRole('region', { name: 'Check in' }).getByRole('button', { name: /Check in/ }).click();
  await page.getByText(/Checked in/).first().waitFor({ timeout: 10000 }).catch(async (e) => { console.log('The check-in page says:', (await page.locator('.ws-main').innerText()).replace(/\s+/g, ' ').slice(0, 900)); throw e; });
};

// 1. nobody has arrived: every room can be checked in from its own card
await go(`/reservations/${r.id}`); await card(three).waitFor();
check('before arrival: "Check in" on each of the three rooms', (await page.locator('.linecard').getByRole('link', { name: 'Check in' }).count()) === 3);
await card(one).getByRole('link', { name: 'Check in' }).click(); await finish(guest, 31);
check(`right after it, the page says two rooms are left and offers the next one (${two.no})`, (await page.getByText('still to check in: 2').count()) === 1 && (await page.getByRole('link', { name: `Check in the next room · ${two.no}` }).count()) === 1);
await page.screenshot({ path: `${process.env.SHOTS ?? '.'}/multiroom-done.png` });
check('the first room is checked in, and only that room', JSON.stringify(await live()) === JSON.stringify({ [one.id]: 'CHECKED_IN', [two.id]: 'CONFIRMED', [three.id]: 'CONFIRMED' }));

// 2. the reported case: open the booking again; the other two rooms must still be offered
await go('/today'); await page.getByRole('heading', { name: 'Today' }).waitFor(); await go(`/reservations/${r.id}`); await card(three).waitFor();
check(`after the first room: the top of the page offers check-in for the next room (${two.no})`, (await top.getByRole('link', { name: new RegExp(`Check in · ${two.no}`) }).count()) === 1);
check(`and check-out for the room in the house (${one.no})`, (await top.getByRole('link', { name: new RegExp(`Check out · ${one.no}`) }).count()) === 1);
check('"Check in" on the two rooms still waiting, "Check out" on the one in the house', (await card(two).getByRole('link', { name: 'Check in' }).count()) === 1 && (await card(three).getByRole('link', { name: 'Check in' }).count()) === 1 && (await card(one).getByRole('link', { name: 'Check in' }).count()) === 0 && (await card(one).getByRole('link', { name: 'Check out' }).count()) === 1);
await page.screenshot({ path: `${process.env.SHOTS ?? '.'}/multiroom.png`, fullPage: true });
await top.getByRole('link', { name: /Check in/ }).click(); await finish(`${guest} B`, 32);
check('the second room is checked in from the top button', (await live())[two.id] === 'CHECKED_IN' && (await live())[three.id] === 'CONFIRMED');

// 3. Today lists each room; a row opens its own room. Cancel and no-show name the room they act on
await go('/today'); const row = page.locator('a.qrow', { hasText: guest }).filter({ hasText: `Room ${three.no}` }).first(); await row.waitFor();
check('the row on Today opens its own room', (await row.getAttribute('href')).includes(`line=${three.id}`));
await row.click(); await card(three).waitFor();
await card(three).getByRole('button', { name: 'Mark this room no-show' }).click();
const sheet = page.getByRole('dialog');
check('no-show names the room and says the others stay as they are', (await sheet.innerText()).includes(`Room ${three.no}`) && /Only this room/.test(await sheet.innerText()));
await sheet.getByRole('button', { name: /Confirm/ }).click(); await sheet.waitFor({ state: 'detached', timeout: 10000 });
check('only that room is a no-show; the two in the house are untouched', JSON.stringify(await live()) === JSON.stringify({ [one.id]: 'CHECKED_IN', [two.id]: 'CHECKED_IN', [three.id]: 'NO_SHOW' }));
check('no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await browser.close();
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
