// Browser test: check-out in the morning while last night's audit has not been run. The business date is still yesterday's, but the guest slept here: last night is on the bill, nobody is asked why the
// guest "leaves early", and only the owner or a General Manager can say the guest had gone before last night (with a reason and a fresh code from their authenticator: it is a price change). A guest who was due to leave yesterday is offered "Extend stay" first.
// It moves Boulevard's business date back one day, and its three stays three days back, directly in the development database (DATABASE_URL_ADMIN). Run it on a fresh demo and reset afterwards.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, book, cnic, BASE, PASSWORD, addDays, setLang, authenticator, nextCode } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const SHOTS = process.env.SHOTS;
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN ?? 'postgres://hos_admin:dev@localhost:5432/hos_dev', '-v', 'ON_ERROR_STOP=1', '-qAtc', q], { encoding: 'utf8' }).trim();
const stamp = Date.now().toString().slice(-6);
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const T = (await mgr.get(`${P}/today`)).closing.localDate; const yesterday = addDays(T, -1);
if ((await mgr.get(`${P}/today`)).businessDate !== T) throw new Error('the business date is not today: reset the local demo');
const day = (d) => { const x = new Date(`${d}T00:00:00Z`); return `${x.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' })} ${x.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`; };
const rooms = (await mgr.get(`${P}/rooms`)).items; const taken = new Set();

/** A guest in the house since three days ago, booked for `nights`, who has paid for `paid` of them by card. */
async function sleeper(name, nights, paid, k) {
  let b = null;
  for (const type of ['DLX', 'STD', 'EXE', 'FAM', 'STE']) { b = await book(mgr, pid, { name: `${name} ${stamp}`, phone: `0300${stamp}${k}`, arrival: T, nights, type }).catch(() => null); if (b) break; }
  if (!b) throw new Error('no room free: reset the local demo');
  const l = (await mgr.get(`${P}/reservations/${b.id}`)).lines[0]; const typeId = l.roomTypeId ?? l.roomType?.id; let room = null;
  for (const r of rooms.filter((x) => x.roomTypeId === typeId && !taken.has(x.id))) {
    await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
    try { await mgr.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: `${name} ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + k), nationality: 'PK' }] }); room = r; break; } catch { /* the next one */ }
  }
  if (!room) throw new Error('no free room of the booked type: reset the local demo'); taken.add(room.id);
  const whole = Number((await mgr.get(`${P}/reservations/${b.id}/folio`)).projection.balanceAtEndOfStay.amount); const night = whole / nights;
  if (paid) await mgr.post(`${P}/reservations/${b.id}/payments`, { kind: 'PAYMENT', method: 'CARD_SLIP', amount: (night * paid).toFixed(2), reference: `RRN${stamp}${k}`, approvalCode: 'AB12' }, { 'idempotency-key': `mc-${stamp}-${k}` });
  // three days back, with the room counts of those days
  psql(`BEGIN;
    INSERT INTO inventory_day SELECT (jsonb_populate_record(i, jsonb_build_object('business_date', i.business_date - 3, 'reserved', 0))).* FROM inventory_day i WHERE property_id = '${pid}' AND business_date BETWEEN '${T}' AND '${addDays(T, 2)}' ON CONFLICT DO NOTHING;
    UPDATE inventory_day SET reserved = reserved - 1 WHERE property_id = '${pid}' AND room_type_id = '${typeId}' AND business_date >= '${T}' AND business_date < '${addDays(T, nights)}';
    UPDATE inventory_day SET reserved = reserved + 1 WHERE property_id = '${pid}' AND room_type_id = '${typeId}' AND business_date >= '${addDays(T, -3)}' AND business_date < '${addDays(T, nights - 3)}';
    UPDATE stay_night SET business_date = business_date - 3 WHERE reservation_room_id = '${b.line}';
    UPDATE room_assignment SET stay_range = daterange(lower(stay_range) - 3, upper(stay_range) - 3) WHERE assignment_ref = '${b.line}';
    UPDATE reservation_room SET arrival = arrival - 3, departure = departure - 3, created_at = created_at - interval '3 days', checked_in_at = checked_in_at - interval '3 days', checked_in_business_date = checked_in_business_date - 3 WHERE id = '${b.line}';
    COMMIT;`);
  return { ...b, night, room: room.number };
}
const onTime = await sleeper('Morning Guest', 3, 3, 1), gone = await sleeper('Gone Guest', 3, 2, 2), stayed = await sleeper('Stayed Guest', 2, 2, 3);
psql(`UPDATE property SET business_date = '${yesterday}' WHERE id = '${pid}'`);

const signIn = async (email, viewport = { width: 1280, height: 1000 }, scale = 1, secret = undefined) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: scale })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  if (secret) { const code = page.getByLabel('Enter your 6-digit code'); await code.waitFor(); await code.fill(await nextCode(secret)); await page.locator('form button.primary').click(); }
  await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
};
const open = async (page, b) => { await page.evaluate((id) => { window.location.hash = `/reservations/${id}/check-out`; }, b.id); await page.locator('table.bill').waitFor(); await page.waitForTimeout(400); };
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const button = (page) => page.locator('.actionbar button.primary');
const shown = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
try {
  const desk = await signIn('hira@sunset.local', undefined, SHOTS ? 2 : 1); const ownerCode = await authenticator(await session('owner@sunset.local')); const manager = await signIn('owner@sunset.local', undefined, SHOTS ? 2 : 1, ownerCode);

  await open(desk, onTime);
  check('the desk is told last night is on the bill although its audit has not been run', await desk.getByText(`Last night is on this bill, although the night audit for ${day(yesterday)} has not been run yet.`).isVisible());
  check('a guest who paid every night is settled: no credit for last night', await desk.locator('.settle').getByText(/Paid in full/).isVisible() && (await desk.getByText(/more than the bill/).count()) === 0);
  check('nobody asks why the guest leaves early', (await desk.getByLabel(/Why is the guest leaving early/).count()) === 0);
  check('the front desk cannot take last night off, and is told who can', (await desk.getByLabel('When did the guest leave?').count()) === 0 && await desk.getByText(/ask the owner or a General Manager to check them out/).isVisible());
  await shot(desk, 'morning-desk');
  await button(desk).click(); await desk.waitForURL(/done=checkout/, { timeout: 15000 });
  const a = await mgr.get(`${P}/reservations/${onTime.id}`); const af = await mgr.get(`${P}/reservations/${onTime.id}/folio`);
  check('the guest is checked out on the booked date with three nights charged and the bill closed', a.lines[0].status === 'CHECKED_OUT' && a.lines[0].departure === T && af.postings.filter((p) => p.txnCode === 'ROOM').length === 3 && af.folio.status === 'CLOSED');

  await open(desk, gone);
  check(`a guest who has not paid for last night owes it (${shown(gone.night)})`, (await desk.locator('.settle').innerText()).includes(shown(gone.night)));
  check('and cannot be checked out before it is paid', await desk.getByRole('button', { name: 'Check out', exact: true }).last().isDisabled());

  await open(manager, gone);
  const pick = manager.getByLabel('When did the guest leave?');
  check('the owner can say when the guest left: today with last night, or yesterday without it', JSON.stringify(await pick.locator('option').allInnerTexts()) === JSON.stringify([`${day(T)}: 3 nights`, `${day(yesterday)}: 2 nights`]));
  await shot(manager, 'morning-manager');
  await pick.selectOption({ index: 1 }, { timeout: 5000 });
  await manager.locator('.settle').getByText(/Paid in full/).waitFor({ timeout: 5000 });
  check('choosing the earlier day takes last night off and settles the bill', await manager.getByText(`Not charged for the nights not stayed: PKR ${shown(gone.night)}.`).isVisible());
  check('the choice is not reported as a change made by somebody else', (await manager.getByText(/The bill changed/).count()) === 0);
  check('a reason is asked before the guest can be checked out', (await button(manager).getAttribute('aria-disabled')) === 'true');
  await manager.getByLabel(/Why is the guest leaving early/).fill('Left at 10 pm, recorded this morning');
  await shot(manager, 'morning-left-earlier');
  await button(manager).click();
  // taking a night off is a price change: it needs a code from the authenticator, unless one was entered in the last few minutes (signing in counts)
  let asked = false;
  for (let i = 0; i < 60 && !/done=checkout/.test(manager.url()); i++) { if (await manager.getByLabel('Enter your 6-digit code').isVisible().catch(() => false)) { asked = true; break; } await manager.waitForTimeout(250); }
  if (asked) { await manager.getByLabel('Enter your 6-digit code').fill(await nextCode(ownerCode)); await manager.getByRole('dialog').locator('button.primary').click(); await manager.waitForURL(/done=checkout/, { timeout: 15000 }); }
  const g = await mgr.get(`${P}/reservations/${gone.id}`);
  check('the guest is checked out as of yesterday, with two nights', g.lines[0].status === 'CHECKED_OUT' && g.lines[0].departure === yesterday);

  await open(desk, stayed);
  check('a guest who was due to leave yesterday: the desk is told to extend first', await desk.getByText(`This guest was due to leave on ${day(yesterday)}`).isVisible());
  await shot(desk, 'morning-overstay');
  await desk.getByRole('button', { name: 'Extend stay' }).click();
  const sheet = desk.getByRole('dialog'); const keep = sheet.locator('.actions button.primary');
  await sheet.getByRole('button', { name: new RegExp(day(T).slice(4)) }).waitFor({ timeout: 10000 }); await desk.waitForFunction(() => !document.querySelector('[role=dialog] .actions button.primary')?.disabled, null, { timeout: 10000 });
  await keep.click(); await sheet.getByRole('button', { name: 'Close', exact: true }).last().click({ timeout: 10000 });
  await desk.locator('.settle').getByText(new RegExp(shown(stayed.night).replace(/[.]/g, '\\.'))).waitFor({ timeout: 15000 }).catch(() => undefined);
  check(`after extending, last night is on the bill (${shown(stayed.night)} to pay) and the warning is gone`, (await desk.locator('.settle').innerText()).includes(shown(stayed.night)) && (await desk.getByText(/This guest was due to leave/).count()) === 0);

  // phone, in Urdu
  const phone = await signIn('owner@sunset.local', { width: 390, height: 844 }, 2, ownerCode); await open(phone, stayed);
  check('the page fits a phone', await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await shot(phone, 'morning-phone');
  await setLang(phone, 'ur'); await phone.waitForTimeout(500);
  check('in Urdu too', await phone.getByLabel('مہمان کب گیا؟').isVisible() && await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await shot(phone, 'morning-phone-ur');
  await setLang(phone, 'en');
} catch (e) { console.log('FAIL stopped:', e.message.split('\n')[0]); fail.push('stopped'); } finally {
  psql(`UPDATE property SET business_date = '${T}' WHERE id = '${pid}'`);
  await browser.close();
}
console.log(fail.length ? `\n${fail.length} failed` : '\nall passed'); process.exit(fail.length ? 1 : 0);
