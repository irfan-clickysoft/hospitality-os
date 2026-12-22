// Browser test: a party of three rooms, one of which leaves before the others. The check-out page must be about that room only: its own charges, no demand for the whole party's bill,
// no refund of what was paid for the rooms that stay. It leaves, the bill stays open, and the last room settles it.
import { chromium } from 'playwright';
import { session, cnic, BASE, PASSWORD, addDays } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6); const guest = `Party Out ${stamp}`;
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const g = await mgr.post('/v1/guests', { fullName: guest, phone: `0300${stamp}4`, nationality: 'PK' });
const q = await mgr.post(`${P}/quotes`, { arrival: bd, departure: addDays(bd, 4), adults: 2, children: 0, residency: 'RESIDENT' });
// three rooms of whatever is free tonight: of one type if there are three, else a mix
let r = null; const mixes = [...q.options.map((o) => [o, o, o]), ...q.options.flatMap((a) => q.options.filter((b) => b !== a).map((b) => [a, a, b])), q.options.slice(0, 3)];
for (const [i, m] of mixes.entries()) { r = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: m.map((o) => ({ quoteToken: o.quoteToken })) }, { 'idempotency-key': `po-${stamp}-${i}` }).catch(() => null); if (r) break; }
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

let k = Number(stamp.slice(-3)); for (const l of r.lines) await mgr.post(`${P}/reservations/${r.id}/rooms/${l.id}/check-in`, { occupants: [{ fullName: `${guest} ${l.no}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(k++), nationality: 'PK' }] });
const lines = async () => (await mgr.get(`${P}/reservations/${r.id}`)).lines; const folio = () => mgr.get(`${P}/reservations/${r.id}/folio`);
const num = (a) => Number(a.amount); const pkr = (n) => `PKR ${n.toLocaleString('en-US')}`;
const f0 = await folio(); const night = Object.fromEntries(f0.projection.rooms.map((x) => [x.lineId, num(x.leavingTodayDue)])); const whole = num(f0.projection.balanceAtEndOfStay);
const flow = page.locator('.flow'); const text = async () => (await flow.innerText()).replace(/\s+/g, ' ');
const open = async (l) => { await go('/today'); await page.waitForTimeout(300); await go(`/reservations/${r.id}/check-out?line=${l.id}`); await page.getByRole('heading', { name: 'Check out', exact: true }).waitFor(); await flow.locator('table.bill, .settle').first().waitFor(); await page.waitForTimeout(600); };
const out = flow.getByRole('button', { name: 'Check out', exact: true });

// 1. nothing paid yet: the page is about this room, and does not ask for the party's bill
await open(one); let x = await text();
check(`the page shows room ${one.no}'s own charges: ${pkr(night[one.id])}`, x.includes(`Charges for room ${one.no}`) && x.includes(`Total for this room ${pkr(night[one.id])}`));
check('it says two other rooms stay and the bill is settled by the last one', /2 other rooms of the booking are still in the house/.test(x) && /settled when the last room checks out/.test(x));
check('no "Settle" button for the whole party, but a payment can be taken', (await flow.getByRole('button', { name: /^Settle/ }).count()) === 0 && (await flow.getByRole('button', { name: 'Take a payment now' }).count()) === 1);
check('leaving early still needs a reason', (await out.getAttribute('aria-disabled')) === 'true');

// 2. the whole stay is paid: nothing is refunded for the rooms that stay
await mgr.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk' }).catch(() => undefined);
await mgr.post(`${P}/reservations/${r.id}/payments`, { kind: 'PAYMENT', method: 'CASH', amount: whole.toFixed(2) }, { 'idempotency-key': `pop-${stamp}` });
await open(one); x = await text();
check('paid in full: no refund is offered while other rooms stay', (await flow.getByRole('button', { name: /refund/i }).count()) === 0 && /Nothing is refunded now/.test(x));
await page.screenshot({ path: `${process.env.SHOTS ?? '.'}/party-checkout.png`, fullPage: true });
await page.getByLabel(/Why is the guest leaving early/).fill('Leaves before the others'); await page.waitForTimeout(200);
check('with the reason given, the room can leave', (await out.getAttribute('aria-disabled')) === 'false');
await out.click(); await page.getByText(/Rooms of this booking still in the house: 2/).waitFor({ timeout: 10000 });
let ls = await lines(); let f = await folio();
check('only that room is checked out, and the bill stays open', ls.find((l) => l.id === one.id).status === 'CHECKED_OUT' && ls.filter((l) => l.status === 'CHECKED_IN').length === 2 && f.folio.status === 'OPEN' && num(f.folio.balance) === night[one.id] - whole);
check('the room that has left is not shown as missing a room', (await page.getByText('No room yet').count()) === 0);
await page.screenshot({ path: `${process.env.SHOTS ?? '.'}/party-checkout-done.png` });

// 3. the second room, then the last one: the last settles the bill, and its credit is right
await open(two); check('the second room: one other room is still in the house', /1 other room of the booking is still in the house/.test(await text()));
await page.getByLabel(/Why is the guest leaving early/).fill('Leaves before the last'); await page.waitForTimeout(200); await out.click(); await page.getByText(/Rooms of this booking still in the house: 1/).waitFor({ timeout: 10000 });
await open(three); x = await text(); const credit = whole - night[one.id] - night[two.id] - night[three.id];
check(`the last room settles the bill: a credit of ${pkr(credit)} to refund`, x.includes(`Credit ${pkr(credit)}`) && (await flow.getByRole('button', { name: /refund/i }).count()) >= 1 && !/still in the house/.test(x));
check('and it cannot leave until that is settled', (await out.getAttribute('aria-disabled')) === 'true');
check('no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await browser.close();
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
