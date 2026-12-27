// Browser test, Phase 2 D4 slice 1: beds and room moves. On a booking the desk sets the beds the guest wants and plans a move to another room for the
// next night; the rack shows the room held, Today lists the move for tomorrow, and the booking shows it in Urdu too; the desk calls it off and the room
// is free again. At check-in the room list says which room is suggested and why. Everything is put back: both bookings are cancelled.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { BASE, PASSWORD, session, addDays, setLang } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);

const stay = async (name, k, nights = 3) => {
  const g = await mgr.post('/v1/guests', { fullName: name, phone: `0309${tag}${k}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, nights), adults: 2, children: 0, residency: 'RESIDENT' });
  const opt = q.options.find((o) => o.roomType.code === 'EXE') ?? q.options[0];
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, ik());
  return { id: r.id, line: r.lines[0].id, type: opt.roomType.id, name };
};
const made = [];
const b1 = await stay(`Move Guest ${tag}`, 1); made.push(b1);
const b2 = await stay(`Arrival Guest ${tag}`, 2, 1); made.push(b2);
const free = (await mgr.get(`${base}/available-rooms?roomTypeId=${b1.type}&arrival=${bd}&departure=${addDays(bd, 3)}`)).items;
const [roomA, roomB] = [free[0], free[1]];
await mgr.put(`${base}/reservations/${b1.id}/rooms/${b1.line}/assignment`, { roomId: roomA.id });
await mgr.put(`${base}/reservations/${b2.id}/rooms/${b2.line}/bed-wish`, { bedWish: 'TWIN' });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});

  // 1. on the booking: the beds the guest wants, and a move to room B from tomorrow
  await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b1.id);
  const rc = page.getByRole('region', { name: 'Beds and room moves' });
  await rc.waitFor();
  await rc.getByLabel('Beds the guest wants').selectOption('DOUBLE');
  await page.waitForTimeout(600);
  check('the bed wish is saved', (await mgr.get(`${base}/reservations/${b1.id}`)).lines[0].bedWish === 'DOUBLE');
  await rc.getByRole('button', { name: 'Plan a move' }).click();
  check('the first night offered is tomorrow', await rc.getByLabel('First night in the new room').inputValue() === addDays(bd, 1));
  const roomSel = rc.getByLabel('New room', { exact: true });
  await roomSel.locator(`option[value="${roomB.id}"]`).waitFor({ state: 'attached' });
  await roomSel.selectOption(roomB.id);
  await rc.getByLabel('Why').fill('Air conditioning to be repaired');
  if (shots) await page.screenshot({ path: `${shots}/d4-plan-form.png`, fullPage: false });
  await rc.getByRole('button', { name: 'Plan the move' }).click();
  await rc.getByText(`From room ${roomA.number} to room ${roomB.number} on`).waitFor();
  check('the planned move shows on the booking', await rc.getByText(`Room ${roomB.number} is held for this guest from`).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4-planned.png`, fullPage: false });
  const rack = await mgr.get(`${base}/rack?from=${bd}&days=4`);
  check('the rack shows room B held from tomorrow', rack.rooms.find((r) => r.id === roomB.id).stays.some((s) => s.status === 'MOVE_IN' && s.from === addDays(bd, 1)));
  check('room B is not free from tomorrow', !(await mgr.get(`${base}/available-rooms?roomTypeId=${b1.type}&arrival=${addDays(bd, 1)}&departure=${addDays(bd, 2)}`)).items.some((x) => x.id === roomB.id));

  // 2. in Urdu
  await setLang(page, 'ur');
  check('the section reads in Urdu', await page.getByRole('region', { name: 'بستر اور کمرے کی تبدیلی' }).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4-planned-ur.png`, fullPage: false });
  await setLang(page, 'en');

  // 3. Today lists the move for tomorrow
  await page.evaluate(() => { window.location.hash = '/today'; });
  const due = page.getByRole('region', { name: /^Room moves/ });
  await due.waitFor();
  const item = due.getByRole('list', { name: 'Tomorrow' }).getByRole('listitem', { name: `${b1.name} ${roomA.number} ${roomB.number}` });
  check('Today lists the move under tomorrow', await item.isVisible());
  if (shots) await due.screenshot({ path: `${shots}/d4-today.png` });

  // 4. the desk calls the move off; room B is free again
  await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b1.id);
  await rc.waitFor();
  await rc.getByRole('button', { name: 'Call it off' }).click();
  await rc.getByText('No move planned.').waitFor();
  check('the move is called off', psql(`SELECT status FROM room_move WHERE reservation_id = '${b1.id}'`) === 'CANCELLED');
  check('room B is free again', (await mgr.get(`${base}/available-rooms?roomTypeId=${b1.type}&arrival=${addDays(bd, 1)}&departure=${addDays(bd, 2)}`)).items.some((x) => x.id === roomB.id));
  // 5. at check-in for the other guest (one night): the room list says which room is suggested, and why
  const f2 = (await mgr.get(`${base}/available-rooms?roomTypeId=${b2.type}&arrival=${bd}&departure=${addDays(bd, 1)}&bedWish=TWIN`)).items;
  await page.evaluate(([id, line]) => { window.location.hash = `/reservations/${id}/check-in?line=${line}`; }, [b2.id, b2.line]);
  const picker = page.getByRole('list', { name: /Choose a room/ }).first();
  await picker.waitFor();
  await page.waitForTimeout(800);
  check(`${f2.length} free room(s); a room is marked suggested when there is a choice`, f2.length > 1 ? await picker.getByText('Suggested').first().isVisible() : (await picker.getByText('Suggested').count()) === 0);
  check('each free room says whether it has the beds asked for', (await picker.getByText(/Has the beds asked for|Not the beds asked for/).count()) === f2.length && f2.length > 0);
  if (shots) await page.screenshot({ path: `${shots}/d4-checkin-picker.png`, fullPage: false });
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  for (const b of made) await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch((e) => console.log('cancel', e.code));
  const left = psql(`SELECT count(*) FROM room_move WHERE reservation_id IN ('${b1.id}','${b2.id}') AND status = 'PLANNED'`);
  if (left !== '0') { console.log('planned moves left', left); fail.push('clean-up'); }
}
console.log(fail.length ? `FAILED ${fail.length}` : 'ALL PASSED (11)');
process.exit(fail.length ? 1 : 0);
