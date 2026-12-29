// Browser test, Phase 2 D3 slice 2: the manager lets guests check themselves in and out (Guest information); a guest arriving today sends their
// details on the booking page, the desk marks them checked on the booking, the guest pays and checks in on their phone; the desk sees the task to
// hand over the key. A guest leaving today pays and checks out on their booking page, in Urdu. Everything is put back: the branch's guest
// information, the bookings (checked out), the tasks, and the till opened for the payments.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { BASE, PASSWORD, session, addDays, cnic } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const mgr = await session('manager@sunset.local');
const hira = await session('hira@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);
const infoBefore = psql(`SELECT coalesce(guest_info::text, '') FROM property WHERE id = '${pid}'`);
process.on('exit', () => {                                                                   // whatever happens: the branch's guest information is put back
  psql(infoBefore ? `UPDATE property SET guest_info = '${infoBefore.replace(/'/g, "''")}'::jsonb WHERE id = '${pid}'` : `UPDATE property SET guest_info = NULL WHERE id = '${pid}'`);
});
const stay = async (name, k) => {
  const g = await mgr.post('/v1/guests', { fullName: name, phone: `0309${tag}${k}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, 1), adults: 1, children: 0, residency: 'RESIDENT' });
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, ik());
  const token = (await mgr.get(`${base}/reservations/${r.id}/guest-link`)).token;
  return { id: r.id, line: r.lines[0].id, guestId: g.id, token, name };
};
let till = null;                                                                              // a till opened for this test, emptied and closed at the end
const pay = async (id, amount) => {
  if (!till) { const own = await hira.get(`${base}/cashier/sessions/current`); till = own.session ? { id: own.session.id, mine: false } : { id: (await hira.post(`${base}/cashier/sessions`, { openingFloat: '0' })).id, mine: true }; }
  await hira.post(`${base}/reservations/${id}/payments`, { method: 'CASH', amount }, ik());
};
const ready = async (b) => {                                                                  // the room given to them is clean, as housekeeping would have it
  await mgr.post(`${base}/rooms/auto-assign`, { date: bd });
  const room = (await mgr.get(`${base}/reservations/${b.id}`)).lines[0].assignedRoom;
  await (await session('sana@sunset.local')).put(`${base}/housekeeping/rooms/${room.id}/status`, { status: 'CLEAN' }).catch(() => {});
  return room;
};
const status = async (b) => (await mgr.get(`${base}/reservations/${b.id}`)).lines[0].status;
const selfOf = async (b) => (await (await fetch(`${BASE}/v1/guest/booking/${b.token}`)).json()).selfService;

const b1 = await stay(`Self Arrival ${tag}`, 1);                                              // arrives today
const b2 = await stay(`Self Leaver ${tag}`, 2);                                               // checked in by the desk; leaves on the day the clock now shows
const room2 = await ready(b2);
await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-in`, { roomId: room2.id, occupants: [{ fullName: b2.name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(tag) % 700), nationality: 'PK' }] });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  // 1. the manager switches both on
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  await page.evaluate(() => { window.location.hash = '/admin?tab=guestinfo'; });
  await page.getByRole('group', { name: 'Checking in and out on the booking page' }).waitFor();
  await page.getByLabel('Guests may check themselves in on their booking page').check();
  await page.getByLabel('Guests may check themselves out on their booking page').check();
  await page.getByRole('button', { name: 'Save guest information' }).first().click();
  await page.getByText('Saved. Guests see it straight away.').first().waitFor();
  const gi = await mgr.get(`${base}/guest-info`);
  check('guest information keeps both switches', gi.selfCheckIn === true && gi.selfCheckOut === true);
  if (shots) await page.locator('#gi-self').screenshot({ path: `${shots}/d3s-guestinfo.png` });

  // 2. the arriving guest, on a phone: first their details
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
  const gp = await phone.newPage();
  gp.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await gp.goto(`${BASE}/#/b/${b1.token}`);
  const sec = gp.getByRole('region', { name: 'Check in', exact: true });
  await sec.waitFor();
  check('the page asks for their details first', await sec.getByText('First send your details and ID for the hotel to check.').isVisible());
  await fetch(`${BASE}/v1/guest/booking/${b1.token}/pre-checkin`, { method: 'PUT', headers: { 'content-type': 'application/json', origin: BASE },
    body: JSON.stringify({ guests: [{ fullName: b1.name, ageGroup: 'ADULT', nationality: 'PK', idType: 'CNIC', idNumber: cnic((Number(tag) + 1) % 700) }], agree: true }) });
  await gp.reload(); await sec.waitFor();
  check('then that the hotel is checking them', await sec.getByText(/The hotel is checking the details you sent/).isVisible());

  // 3. the desk marks them checked on the booking
  await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b1.id);
  const pre = page.getByRole('region', { name: 'The guest sent their details before arriving' });
  await pre.waitFor();
  check('the booking shows what the guest sent', await pre.getByText(b1.name).isVisible());
  if (shots) await pre.screenshot({ path: `${shots}/d3s-desk-before.png` });
  await pre.getByRole('button', { name: 'Details checked' }).click();
  await pre.getByText(/^✓ Checked by /).waitFor();
  check('the mark shows who checked them', (await pre.getByText(/^✓ Checked by /).innerText()).includes('Checked by'));
  if (shots) await pre.screenshot({ path: `${shots}/d3s-desk-checked.png` });

  // 4. the guest pays what is left, the room is made ready, and they check in on their phone
  await gp.reload(); await sec.waitFor();
  const owe = await selfOf(b1);
  check('the page asks them to pay first', owe.checkIn.why === 'PAY' && await sec.getByText(/Please pay what is left on your booking first/).isVisible());
  await pay(b1.id, owe.checkIn.owed.amount);
  const room1 = await ready(b1);
  await gp.reload(); await sec.waitFor();
  await sec.getByText('Everything is ready. You can check in now.').waitFor();
  if (shots) await sec.screenshot({ path: `${shots}/d3s-guest-ready.png` });
  await sec.getByRole('button', { name: 'Check in now' }).click();
  await gp.getByText(`You are checked in to room ${room1.number}.`, { exact: false }).waitFor();
  check('the guest is checked in to the room given to them', await status(b1) === 'CHECKED_IN');
  if (shots) await gp.getByRole('region', { name: 'Check in', exact: true }).screenshot({ path: `${shots}/d3s-guest-done.png` });

  // 5. the desk sees the task to hand over the key
  await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b1.id);
  await page.reload();
  const traces = page.getByRole('region', { name: 'Traces' });
  await traces.getByText(`Checked in on their booking page: hand over the key to room ${room1.number}`).waitFor();
  check('the desk has the key task, added automatically', await traces.getByText('Added automatically').first().isVisible());
  check('the pre-check-in panel is gone once they are in', (await page.getByRole('region', { name: 'The guest sent their details before arriving' }).count()) === 0);

  // 6. the guest leaving today checks out in Urdu, once paid
  await gp.goto(`${BASE}/#/b/${b2.token}`);
  const out = gp.getByRole('region', { name: 'Check out', exact: true });
  await out.waitFor();
  const owe2 = await selfOf(b2);
  if (owe2.checkOut.why === 'PAY') {
    check('the leaver is asked to pay first', await out.getByText(/Please pay what is left on your bill first/).isVisible());
    await pay(b2.id, owe2.checkOut.owed.amount);
  }
  await gp.reload(); await out.waitFor();
  await gp.getByRole('button', { name: /اردو/ }).first().click();
  const outUr = gp.getByRole('region', { name: 'چیک آؤٹ', exact: true });
  await outUr.waitFor();
  check('in Urdu, right to left', (await gp.evaluate(() => document.documentElement.dir)) === 'rtl');
  await outUr.getByText('آپ کا بل ادا ہو چکا ہے۔ آپ ابھی چیک آؤٹ کر سکتے ہیں۔').waitFor();
  if (shots) await outUr.screenshot({ path: `${shots}/d3s-guest-out-ur.png` });
  await outUr.getByRole('button', { name: 'ابھی چیک آؤٹ کریں' }).click();
  await gp.getByText(/آپ چیک آؤٹ ہو گئے ہیں/).waitFor();
  check('the leaver is checked out', await status(b2) === 'CHECKED_OUT');
  const hk = psql(`SELECT hk_status FROM room WHERE id = '${room2.id}'`);
  check('their room is to be cleaned', hk === 'DIRTY');
  const t2 = (await mgr.get(`${base}/reservations/${b2.id}/traces`)).items;
  check('the desk has the task to collect the key', t2.some((x) => x.message === `Checked out on their booking page: collect the key of room ${room2.number}`));
  if (shots) await gp.screenshot({ path: `${shots}/d3s-guest-out-done-ur.png` });
} finally {
  await browser.close();
  // the tasks go, the arrival checks out, the till is emptied and closed
  for (const b of [b1, b2]) for (const t of (await mgr.get(`${base}/reservations/${b.id}/traces`).catch(() => ({ items: [] }))).items ?? []) await mgr.post(`${base}/traces/${t.id}/remove`, {}).catch((e) => console.log('trace', e.code));
  if (await status(b1) === 'CHECKED_IN') await mgr.post(`${base}/reservations/${b1.id}/rooms/${b1.line}/check-out`, { reason: 'Browser test' }).catch((e) => console.log('check-out', e.code, e.message));
  if (await status(b1) === 'CONFIRMED') await mgr.post(`${base}/reservations/${b1.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch((e) => console.log('cancel', e.code));
  if (await status(b2) === 'CHECKED_IN') {
    const owes = (await selfOf(b2).catch(() => null))?.checkOut?.owed?.amount;
    if (owes) await pay(b2.id, owes).catch((e) => console.log('pay', e.code));
    await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-out`, { reason: 'Browser test' }).catch((e) => console.log('check-out', e.code, e.message));
  }
  if (till?.mine) {
    const fig = await mgr.get(`${base}/cashier/sessions/${till.id}`).catch(() => null);
    if (Number(fig?.expected?.amount ?? 0) > 0) await hira.post(`${base}/cashier/sessions/${till.id}/drops`, { amount: fig.expected.amount, note: 'Banked after the test' }).catch((e) => console.log('drop', e.code));
    await hira.post(`${base}/cashier/sessions/${till.id}/close`, { counted: '0' }).catch((e) => console.log('close till', e.code));
  }
}
console.log(fail.length ? `FAILED: ${fail.join('; ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
