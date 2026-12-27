// Browser test, Phase 1 A3: a group's negotiated rate, giving the day's arrivals rooms in one go, checking the group's rooms in together,
// undoing a check-out made by mistake, and the setting that keeps rooms for guaranteed guests who do not arrive.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, addDays, cnic } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${base}/today`)).businessDate;
const tag = String(Date.now()).slice(-6);
// the room type with the most rooms free tonight
const q0 = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, 1), adults: 2, children: 0, residency: 'RESIDENT' });
const rt = q0.options.filter((o) => o.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0].roomType;
console.log(`room type ${rt.code}, business date ${bd}`);
const grp = await mgr.post(`${base}/groups`, { name: `Rana party ${tag}`, contactName: 'Usman Rana', cutoffDate: bd, blocks: [{ roomTypeId: rt.id, arrival: bd, departure: addDays(bd, 1), rooms: 2 }] });

const sess = await mgr.post(`${base}/cashier/sessions`, { openingFloat: '0' }).catch(() => null);
const settle = async (b) => {
  await mgr.post(`${base}/reservations/${b.id}/rooms/${b.lines[0].id}/check-out`, { reason: 'Plans changed' }).catch(async (e) => {
    if (e.code !== 'BALANCE_DUE') throw e;
    const owes = /owes ([\d,]+(?:\.\d+)?)/.exec(e.message)?.[1]?.replace(/,/g, '');   // the night is charged as the guest leaves, so the amount comes from the answer
    await mgr.post(`${base}/reservations/${b.id}/payments`, { method: 'CASH', amount: owes }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
    await mgr.post(`${base}/reservations/${b.id}/rooms/${b.lines[0].id}/check-out`, { reason: 'Plans changed' });
  });
};
const books = [];
const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill(email); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  return page;
};
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
const page = await signIn('manager@sunset.local');
const openGroup = async () => {
  await go(page, '/reservations?tab=groups');
  await page.getByRole('row', { name: new RegExp(grp.code) }).getByRole('button', { name: 'Open' }).click();
  return page.getByRole('dialog', { name: new RegExp(grp.code) });
};

// 1. the negotiated rate, set on the group's room type, prices the bookings
let sheet = await openGroup();
await sheet.getByLabel('Group rate a night').fill('7777');
await sheet.getByRole('button', { name: 'Save' }).first().click();
await page.waitForResponse((r) => r.url().includes(`/groups/${grp.id}/blocks/`) && r.request().method() === 'PUT' && r.ok());
const g1 = await mgr.get(`${base}/groups/${grp.id}`);
check('the group rate is saved on the room type', g1.blocks[0].rate?.amount === '7777.00');
for (let n = 0; n < 2; n++) {
  const guest = await mgr.post('/v1/guests', { fullName: `Rana Guest ${tag}${n}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, 1), adults: 2, children: 0, residency: 'RESIDENT', groupId: grp.id });
  const opt = q.options.find((o) => o.roomType.id === rt.id);
  books.push(await mgr.post(`${base}/groups/${grp.id}/reservations`, { guestId: guest.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` }));
}
const d0 = await mgr.get(`${base}/reservations/${books[0].id}`);
check('a booking for the group is priced at the group rate', d0.lines[0].total.amount === '7777.00');
await page.keyboard.press('Escape');

// 2. the room board gives the day's arrivals rooms, after showing the list
await go(page, '/calendar');
await page.getByRole('button', { name: 'Give rooms to arrivals' }).click();
const auto = page.getByRole('dialog', { name: 'Give rooms to arrivals' });
await auto.getByLabel('Arrivals on').fill(bd);
await page.waitForResponse((r) => r.url().includes('/rooms/auto-assign') && r.ok());
await auto.getByText(`Rana Guest ${tag}0`).waitFor();
check('the list shows the group\'s guests before anything changes', !(await mgr.get(`${base}/reservations/${books[0].id}`)).lines[0].assignedRoom);
await auto.getByRole('button', { name: /^Give these \d+ rooms$/ }).click();
await auto.getByText(/room\(s\) given\./).waitFor();
const after = await Promise.all(books.map((b) => mgr.get(`${base}/reservations/${b.id}`)));
check('both group rooms now have a room', after.every((d) => d.lines[0].assignedRoom));
if (shots) await page.screenshot({ path: `${shots}/a3-1-autoassign.png` });
await page.keyboard.press('Escape');

// 3. the group's rooms are checked in together (the rooms are cleaned first: a room not cleaned is refused, as at the desk)
const sana = await session('sana@sunset.local');
for (const d of after) await sana.put(`${base}/housekeeping/rooms/${d.lines[0].assignedRoom.id}/status`, { status: 'CLEAN' }).catch(() => {});
sheet = await openGroup();
const rooms = sheet.getByRole('region', { name: 'Rooms of the group' });
await rooms.waitFor();
for (let n = 0; n < 2; n++) {
  await rooms.getByLabel(new RegExp(`Rana Guest ${tag}${n}$`)).check();
}
const ids = rooms.getByLabel('ID number');
await ids.nth(0).fill(cnic(Number(tag) % 700)); await ids.nth(1).fill(cnic((Number(tag) + 1) % 700));
if (shots) await page.screenshot({ path: `${shots}/a3-2-group-checkin.png` });
const ciResp = page.waitForResponse((r) => r.url().includes(`/groups/${grp.id}/check-in`));
await rooms.getByRole('button', { name: 'Check in 2 room(s)' }).click();
const ciBody = await (await ciResp).text();
await rooms.getByText('2 done, 0 not done').waitFor({ timeout: 5000 }).catch(async () => { console.log('CHECK-IN RESPONSE', ciBody.slice(0, 600)); if (shots) await page.screenshot({ path: `${shots}/a3-x.png` }); });
const inHouse = await Promise.all(books.map((b) => mgr.get(`${base}/reservations/${b.id}`)));
check('both rooms are in the house', inHouse.every((d) => d.lines[0].status === 'CHECKED_IN'));
await page.keyboard.press('Escape');

// 4. a check-out made by mistake is undone the same day, with a reason: the guest is in the house again and the bill reopens
await settle(books[0]);
await go(page, `/reservations/${books[0].id}?line=${books[0].lines[0].id}`);
await page.getByRole('button', { name: 'Undo check-out' }).click();
await page.getByLabel(/reason/i).last().fill('Checked out the wrong room');
const undone = page.waitForResponse((r) => r.url().includes('/undo-check-out'));
await page.getByRole('button', { name: 'Undo check-out' }).last().click();
check('the undo is accepted', (await undone).ok());
const back = await mgr.get(`${base}/reservations/${books[0].id}`);
check('the guest is in the house again, in the same room', back.lines[0].status === 'CHECKED_IN' && back.lines[0].assignedRoom?.id === after[0].lines[0].assignedRoom.id);
check('the bill is open again', (await mgr.get(`${base}/reservations/${books[0].id}/folio`)).folio.status === 'OPEN');
await page.getByText('In house').first().waitFor();
if (shots) await page.screenshot({ path: `${shots}/a3-3-undo.png` });

// 5. the front desk does not get the undo at all
const hira = await signIn('hira@sunset.local');
await settle(books[0]);
await go(hira, `/reservations/${books[0].id}?line=${books[0].lines[0].id}`);
await hira.getByRole('heading', { name: 'Stay' }).first().waitFor();
check('the front desk does not see Undo check-out', (await hira.getByRole('button', { name: 'Undo check-out' }).count()) === 0);

// 6. rolling no-shows is a property rule, set by the owner with the other property rules
const ownerPage = await signIn('owner@sunset.local');
await go(ownerPage, `/admin?tab=properties&p=${pid}`);
const roll = ownerPage.getByRole('region', { name: /Keeping rooms for guaranteed guests/ });
await roll.getByRole('combobox').selectOption({ label: '1 night(s)' });
await ownerPage.waitForResponse((r) => r.url().includes('/rolling-no-shows') && r.request().method() === 'PUT' && r.ok());
check('the setting is saved', (await mgr.get(`${base}/rolling-no-shows`)).nights === 1);
if (shots) await ownerPage.screenshot({ path: `${shots}/a3-4-rolling.png` });
await roll.getByRole('combobox').selectOption({ label: 'Off: mark a no-show' });
await ownerPage.waitForResponse((r) => r.url().includes('/rolling-no-shows') && r.request().method() === 'PUT' && r.ok());

} finally {
  // tidy up whatever happened: the group's rooms leave, the till closes
  for (const bk of books) await settle(bk).catch(() => {});
  if (sess) await mgr.post(`${base}/cashier/sessions/${sess.id}/close`, { counted: '0' }).catch(() => {});
}
await browser.close();
if (fail.length) { console.log(`\n${fail.length} failed`); process.exit(1); }
console.log('\nall passed');
