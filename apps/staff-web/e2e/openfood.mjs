// Browser test: a guest leaves while the kitchen still has orders that nobody marked as delivered, so they are not on the bill. The check-out lists them and waits: for each one the front desk presses "The guest had it" (it goes on the
// bill, also when the kitchen never marked it ready) or "Not delivered" (cancelled, with a reason). Then the bill is paid with the food on it and the guest leaves. Also on a phone, in Urdu, and when somebody else answered first.
// Run after scripts/reset-dev.sh. Needs DATABASE_URL_ADMIN: it moves the business date of the local demo to the guest's last day, and back, and gives the front desk its language back.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { addDays, book, cnic, session, setLang, BASE, PASSWORD } from './lib.mjs';
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || !more ? '' : `  [${more}]`)); if (!cond) fail.push(name); };
const seen = (l, ms = 10000) => l.first().waitFor({ timeout: ms }).then(() => true, () => false);
const gone = (l, ms = 10000) => l.first().waitFor({ state: 'detached', timeout: ms }).then(() => true, () => false);
if (psql('select current_database()') !== 'hos_dev') throw new Error('the business date is only moved on the local demo');
const stamp = String(Date.now()).slice(-6); const hira = await session('hira@sunset.local'); const mgr = await session('manager@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`; const bd = (await hira.get(`${P}/today`)).businessDate; const setDay = (d) => psql(`update property set business_date = '${d}' where id = '${pid}'`);
const dish = async (name, price) => (await mgr.post(`${P}/fnb/menu`, { category: 'Mains', name: `${name} ${stamp}`, price })).id; const karahi = await dish('Karahi', '1800'), omelette = await dish('Omelette', '450');
const [KARAHI, OMELETTE] = [`1 × Karahi ${stamp}`, `2 × Omelette ${stamp}`];
/** A guest in the house for one night, who has paid for the room. */
let k = 0; async function guest(name) {
  const full = `${name} ${stamp}`; const b = await book(hira, pid, { name: full, phone: `0300${stamp}${++k}`, arrival: bd, nights: 1 }); let room;
  for (const r of (await mgr.get(`${P}/rooms`)).items) { try { await sana.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined); await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: full, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp) + k), nationality: 'PK' }] }); room = r; break; } catch { /* the next room */ } }
  if (!room) throw new Error('no free room: reset the local demo');
  const order = async (menuItemId, quantity, ready) => { const o = await hira.post(`${P}/fnb/orders`, { reservationRoomId: b.line, lines: [{ menuItemId, quantity }] }); if (ready) { await mgr.post(`${P}/fnb/orders/${o.id}/prepare`); await mgr.post(`${P}/fnb/orders/${o.id}/ready`); } return o; };
  const folio = () => mgr.get(`${P}/reservations/${b.id}/folio`); const pay = async (amount) => mgr.post(`${P}/reservations/${b.id}/payments`, { kind: 'PAYMENT', method: 'CARD_SLIP', amount, reference: `RRN${stamp}${++k}`, approvalCode: 'AB12' }, { 'idempotency-key': `of-${stamp}-${k}` });
  return { ...b, name: full, room, order, folio, pay, food: async () => (await folio()).postings.filter((p) => p.txnCode === 'FNB').length, at: `/reservations/${b.id}/check-out?line=${b.line}` };
}
const one = await guest('Leaving Guest'); const two = await guest('Phone Guest'); const o1 = await one.order(karahi, 1, true); const o2 = await one.order(omelette, 2, false);
await one.pay((await one.folio()).projection.balanceAtEndOfStay.amount);

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const open = async (viewport) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage(); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('hira@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 }); return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(700); };
const shot = (page, n) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/openfood-${n}.png`, fullPage: true }) : null);
const axe = async (page, n) => { await page.evaluate(AXE); const v = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] }).then((r) => r.violations.map((x) => `${x.id}: ${x.nodes[0].html.slice(0, 120)}`))); check(`accessible: ${n}`, v.length === 0, v.join(' | ')); };
const TITLE = 'Kitchen orders that are not on the bill yet'; const off = async (page) => { const b = page.locator('.actionbar').getByRole('button', { name: /Check out|Settle/ }); return (await b.count()) > 0 && (await b.evaluateAll((l) => l.every((e) => e.disabled || e.getAttribute('aria-disabled') === 'true'))); };

try {
  setDay(addDays(bd, 1));
  const desk = await open({ width: 1280, height: 900 }); await go(desk, one.at); const li = (what) => desk.locator('.openfood li', { hasText: what });
  check('the check-out lists both orders with their prices and where they stand', await seen(desk.getByText(TITLE)) && /PKR\s?1,800.*Ready/s.test(await li(KARAHI).innerText()) && /PKR\s?900.*New/s.test(await li(OMELETTE).innerText()));
  check('it says what to do, and nobody can be checked out yet', await seen(desk.locator('.actionbar').getByText('say for each kitchen order whether the guest had it')) && await off(desk)); await shot(desk, 'asked'); await axe(desk, 'check-out with open orders');

  await li(KARAHI).getByRole('button', { name: 'The guest had it' }).click(); check('the guest had it: it leaves the list and stands on the bill', await gone(li(KARAHI)) && await seen(desk.locator('table.bill').getByText(`Karahi ${stamp}`, { exact: false }))); await desk.waitForTimeout(800); check('still nobody leaves: one order is left', await off(desk) && await li(OMELETTE).getByRole('button', { name: 'Not delivered' }).isEnabled());
  await li(OMELETTE).getByRole('button', { name: 'Not delivered' }).click(); const no = li(OMELETTE).getByRole('button', { name: 'Yes, not delivered' }); check('not delivered: a reason is needed', await no.isDisabled()); await axe(desk, 'why it was not delivered'); await shot(desk, 'why');
  await li(OMELETTE).getByLabel(/Reason/).fill('The guest was in a hurry'); await no.click(); check('then the question is gone', await gone(desk.getByText(TITLE)));
  const orders = (await mgr.get(`${P}/fnb/reservations/${one.id}/orders`)).items; const [a, c] = [o1, o2].map((o) => orders.find((x) => x.id === o.id)); check('one was delivered, one cancelled with the reason', a.status === 'DELIVERED' && c.status === 'CANCELLED' && c.cancelReason === 'The guest was in a hurry'); check('only the karahi is on the bill', (await one.food()) === 1);
  check('now the food is asked for like everything else on the bill', await seen(desk.locator('.actionbar').getByRole('button', { name: /^Settle PKR/ }))); await shot(desk, 'owes');
  await one.pay((await one.folio()).projection.balanceLeavingToday.amount); await desk.reload(); const leave = desk.locator('.actionbar button.primary'); await seen(desk.locator('.actionbar').getByText(/Paid in full/), 20000); await leave.click();
  check('paid, the guest leaves', await desk.waitForFunction(() => window.location.hash.includes('done=checkout'), null, { timeout: 15000 }).then(() => true, () => false)); const f = (await one.folio()).folio; check('the bill is closed at nothing owed, food included', f.status === 'CLOSED' && Number(f.balance.amount) === 0 && (await one.food()) === 1, JSON.stringify(f.balance));

  // a waiter was quicker; and on a phone, in Urdu
  const o3 = await two.order(karahi, 1, true); await two.order(omelette, 2, false); const phone = await open({ width: 390, height: 844 }); await go(phone, two.at); const row = (what) => phone.locator('.openfood li', { hasText: what }); await seen(row(KARAHI));
  await mgr.post(`${P}/fnb/orders/${o3.id}/deliver`); await row(KARAHI).getByRole('button', { name: 'The guest had it' }).click({ timeout: 3000 }).catch(() => undefined); check('somebody else answered first: it leaves the list, and is on the bill once', await gone(row(KARAHI), 20000) && (await two.food()) === 1);
  await setLang(phone, 'ur'); await go(phone, two.at); const ask = phone.getByText('کچن کے آرڈر جو ابھی بل میں نہیں'); check('in Urdu', await seen(ask)); await ask.first().scrollIntoViewIfNeeded(); check('it fits a phone', await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)); await axe(phone, 'check-out on a phone in Urdu'); await shot(phone, 'urdu');
  await row(OMELETTE).getByRole('button', { name: 'مہمان کو مل گیا تھا' }).click(); check('and it works there too', await gone(row(OMELETTE)) && (await two.food()) === 2);
} finally { setDay(bd); psql(`update staff_user set preferred_locale = 'en' where email = 'hira@sunset.local'`); await browser.close(); }
console.log(fail.length ? `\n${fail.length} FAILED` : '\nall passed'); process.exit(fail.length ? 1 : 0);
