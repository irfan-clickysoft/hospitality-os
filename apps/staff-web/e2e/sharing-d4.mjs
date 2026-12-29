// Browser test, Phase 2 D4 slice 3: shared rooms and day use. On a booking the owner adds a second guest who shares the room and pays half of each night
// on a bill of their own, then lowers it to a quarter; the section reads in Urdu too. On a one-night booking the owner makes a day use: the branch has
// no short-stay steps, so the screen says so and the owner gives the price. Today shows the day-use hours, and at check-out no reason is asked for
// leaving the day the guest came. Everything is put back: the share is ended, the check-in undone and both bookings cancelled.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { BASE, PASSWORD, session, addDays, setLang } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const mgr = await session('manager@sunset.local');
const sana = await session('sana@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);

const stay = async (name, k, nights) => {
  const g = await mgr.post('/v1/guests', { fullName: name, phone: `0308${tag}${k}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, nights), adults: 2, children: 0, residency: 'RESIDENT' });
  const opt = q.options.filter((o) => o.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0];
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, ik());
  return { id: r.id, line: r.lines[0].id, type: opt.roomType.id, name };
};
const made = [];
const b1 = await stay(`Share Booker ${tag}`, 1, 2); made.push(b1);
const b2 = await stay(`Day Guest ${tag}`, 2, 1); made.push(b2);
const SHARER = `Sharer E2E ${tag}`;
let checkedIn = false; let madeClean = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});

  // 1. a second guest shares the room and pays half of each night on a bill of their own
  await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b1.id);
  const sh = page.getByRole('region', { name: 'Sharing and day use' });
  await sh.waitFor();
  check('a booking of two nights offers no day use', (await sh.getByRole('button', { name: 'Make it a day use' }).count()) === 0);
  await sh.getByRole('button', { name: 'Add a guest sharing the room' }).click();
  await sh.getByLabel('Full name').fill(SHARER);
  await sh.getByLabel('Phone').fill(`0311${tag}9`);
  await sh.getByLabel('Share of each night (%)').fill('50');
  await sh.getByLabel('Note (optional)').fill('Colleague, pays half');
  if (shots) await page.screenshot({ path: `${shots}/d4s3-share-form.png`, fullPage: false });
  await sh.getByRole('button', { name: 'Add the guest' }).click();
  await sh.getByText('Pays 50% of each night, on bill window 2').waitFor();
  const shares = (await mgr.get(`${base}/reservations/${b1.id}/shares`)).items;
  check('the share is saved for the room', shares.length === 1 && shares[0].guest.name === SHARER && shares[0].percent === 50 && shares[0].lineId === b1.line);
  const win = (await mgr.get(`${base}/reservations/${b1.id}/windows`)).windows.find((w) => w.no === 2);
  check('their bill window is in their own name', win?.payer?.name === SHARER && win?.label === 'Shares room (line 1)');
  if (shots) await page.screenshot({ path: `${shots}/d4s3-shared.png`, fullPage: false });

  // 2. down to a quarter
  await sh.getByRole('button', { name: 'Change share' }).click();
  await sh.getByLabel(`New share for ${SHARER}, in percent`).fill('25');
  await sh.getByRole('button', { name: 'Save', exact: true }).click();
  await sh.getByText('Pays 25% of each night, on bill window 2').waitFor();
  check('the share is lowered', (await mgr.get(`${base}/reservations/${b1.id}/shares`)).items[0].percent === 25);

  // 3. in Urdu
  await setLang(page, 'ur');
  const shUr = page.getByRole('region', { name: 'شیئرنگ اور دن کا استعمال' });
  check('the section reads in Urdu', await shUr.isVisible());
  check('the share reads in Urdu', await shUr.getByText('ہر رات کا 25% ادا کرتے ہیں، بل ونڈو 2 پر').isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s3-shared-ur.png`, fullPage: false });
  await setLang(page, 'en');

  // 4. a day use on the one-night booking: no short-stay steps here, so the price is given
  await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b2.id);
  const du = page.getByRole('region', { name: 'Sharing and day use' });
  await du.waitFor();
  await du.getByRole('button', { name: 'Make it a day use' }).click();
  await du.getByLabel('From').fill('10:00');
  await du.getByLabel('Until').fill('14:00');
  await du.getByRole('button', { name: 'Save day use' }).click();
  await du.getByText(/no short-stay steps/).waitFor();
  check('without short-stay steps the screen asks for a price', await du.getByText(/no short-stay steps/).isVisible());
  await du.getByLabel('Your own price (optional)').fill('5000');
  await du.getByRole('button', { name: 'Save day use' }).click();
  await du.getByText('Day use, 10:00 to 14:00').waitFor();
  check('the price set by hand shows', await du.getByText(/^Price set by hand: /).isVisible());
  const d2 = await mgr.get(`${base}/reservations/${b2.id}`);
  check('the booking costs the day price', d2.lines[0].total.amount === '5000.00' && d2.lines[0].dayUse?.from === '10:00' && d2.lines[0].dayUse?.to === '14:00');
  if (shots) await page.screenshot({ path: `${shots}/d4s3-dayuse.png`, fullPage: false });

  // 5. Today shows the hours on the arrival
  await page.evaluate(() => { window.location.hash = '/today'; });
  await page.getByText(`Day Guest ${tag}`).first().waitFor();
  const row = page.getByRole('listitem').filter({ hasText: `Day Guest ${tag}` }).first();
  check('Today shows the day-use hours', await row.getByText(/Day use, 10:00 to 14:00/).isVisible());
  if (shots) await row.screenshot({ path: `${shots}/d4s3-today.png` });

  // 6. checked in; at check-out no reason is asked for leaving today
  const free = (await mgr.get(`${base}/available-rooms?roomTypeId=${b2.type}&arrival=${bd}&departure=${addDays(bd, 1)}`)).items;
  const room = free.find((r) => r.rank?.ready) ?? free[0];
  if (!room.rank?.ready) { madeClean = room.id; await sana.put(`${base}/housekeeping/rooms/${room.id}/status`, { status: 'CLEAN' }); }   // made dirty again afterwards
  await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-in`, { roomId: room.id, occupants: [{ fullName: b2.name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: `35202123${tag.slice(0, 4)}1`, nationality: 'PK' }] });
  checkedIn = true;
  await page.evaluate(([id, line]) => { window.location.hash = `/reservations/${id}/check-out?line=${line}`; }, [b2.id, b2.line]);
  await page.getByText(/Day use, 10:00 to 14:00: the price is already set/).waitFor();
  check('check-out explains the day use', await page.getByText(/no reason is needed for leaving today/).isVisible());
  check('check-out asks no reason for leaving early', (await page.getByLabel('Why is the guest leaving early?').count()) === 0);
  if (shots) await page.screenshot({ path: `${shots}/d4s3-checkout.png`, fullPage: false });
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  for (const s of (await mgr.get(`${base}/reservations/${b1.id}/shares`).catch(() => ({ items: [] }))).items.filter((x) => !x.ended)) await mgr.post(`${base}/reservations/${b1.id}/shares/${s.id}/end`, { reason: 'Browser test' }).catch((e) => console.log('end', e.code));
  if (checkedIn) await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/undo-check-in`, { reason: 'Browser test' }).catch((e) => console.log('undo', e.code));
  if (madeClean) await sana.put(`${base}/housekeeping/rooms/${madeClean}/status`, { status: 'DIRTY' }).catch((e) => console.log('dirty', e.code));
  for (const b of made) await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch((e) => console.log('cancel', e.code));
  const left = psql(`SELECT count(*) FROM reservation_room WHERE reservation_id IN ('${b1.id}','${b2.id}') AND status <> 'CANCELLED'`);
  check('both bookings are cancelled', left === '0');
  check('no share is left open', psql(`SELECT count(*) FROM room_share WHERE reservation_id = '${b1.id}' AND ended_at IS NULL`) === '0');
}
console.log(fail.length ? `FAILED (${fail.length})` : `ALL PASSED`);
process.exit(fail.length ? 1 : 0);
