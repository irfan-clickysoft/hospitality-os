// Browser test, Phase 2 D4 slice 2: turndown, touch-ups, charges from the housekeeping phone, and drivers for pick-ups. The owner switches touch-ups
// and evening turndown on in the housekeeping settings (a right the branch manager does not have), sends a clean room for a touch-up and makes the turndown list; on the rates page lets housekeeping
// post the minibar; on Today gives the guest's airport pick-up a driver, sends the details by WhatsApp and marks the trip done. Sana, the housekeeping
// supervisor, posts two bottles to the guest's bill from her phone, in English and in Urdu. Everything is put back afterwards.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { BASE, PASSWORD, session, addDays, setLang, book, cnic } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const hira = await session('hira@sunset.local');
const sana = await session('sana@sunset.local');
const owner = await session('owner@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const hk = `${base}/housekeeping`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);
const board = () => mgr.get(`${hk}/board`);
const b0 = await board();
const orig = { requireInspection: b0.requireInspection, pickup: b0.pickup, turndown: b0.turndown, turndownAt: b0.turndownAt };
const turndownsBefore = new Set(b0.rooms.flatMap((r) => r.tasks.filter((t) => t.type === 'TURNDOWN').map((t) => t.id)));

// the minibar item (not yet for housekeeping), a pick-up, and a driver: kept between runs, switched off at the end
const ITEM = 'Minibar water E2E';
const addons = (await mgr.get(`${base}/addons`)).items;
let water = addons.find((a) => a.code === 'E2E-MBW');
water = water ? await mgr.patch(`${base}/addons/${water.id}`, { status: 'ACTIVE', hkPost: false, version: water.version })
  : await mgr.post(`${base}/addons`, { code: 'E2E-MBW', name: ITEM, txnCode: 'MINIBAR', price: '150' });
let apt = addons.find((a) => a.kind === 'TRANSFER' && a.status === 'ACTIVE');
const aptMade = !apt;
if (!apt) { const old = addons.find((a) => a.code === 'E2E-APT'); apt = old ? await mgr.patch(`${base}/addons/${old.id}`, { status: 'ACTIVE', version: old.version }) : await mgr.post(`${base}/addons`, { code: 'E2E-APT', name: 'Airport pick-up', kind: 'TRANSFER', txnCode: 'TRANSPORT_THIRDPARTY', price: '3000' }); }
const DRIVER = 'Akram E2E';
let driver = (await mgr.get(`${base}/drivers`)).items.find((d) => d.name === DRIVER);
driver = driver ? await mgr.patch(`${base}/drivers/${driver.id}`, { active: true, phone: '0300 1234567', vehicle: 'White Corolla' }) : await mgr.post(`${base}/drivers`, { name: DRIVER, phone: '0300 1234567', vehicle: 'White Corolla' });

// a guest in the house with a pick-up this evening
const q0 = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, 2), adults: 2, children: 0, residency: 'RESIDENT' });
const type = q0.options.filter((o) => o.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0].roomType.code;
const guestName = `Turndown Guest ${tag}`;
const b = await book(hira, pid, { name: guestName, arrival: bd, nights: 2, type });
await mgr.post(`${base}/rooms/auto-assign`, { date: bd });
const room = (await mgr.get(`${base}/reservations/${b.id}`)).lines[0].assignedRoom;
await sana.put(`${hk}/rooms/${room.id}/status`, { status: 'CLEAN' }).catch(() => {});
await hira.post(`${base}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: room.id, occupants: [{ fullName: guestName, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(tag) % 700), nationality: 'PK' }] });
const pick = await hira.post(`${base}/reservations/${b.id}/extras`, { lineId: b.line, addonId: apt.id, serviceDate: bd, serviceTime: '23:30', transfer: { flight: 'PK-301', place: 'Arrivals hall', passengers: 2 } });

// a vacant clean room to send for a touch-up; if none is clean, one that is dirty now is made clean for the test and made dirty again after it
const b1 = await board();
let spare = b1.rooms.find((r) => r.occupancy === 'VACANT' && (r.hkStatus === 'CLEAN' || r.hkStatus === 'INSPECTED') && !r.arrivingToday && !r.tasks.some((t) => t.status === 'PENDING' || t.status === 'IN_PROGRESS'));
let spareWas = spare?.hkStatus;
if (!spare) { spare = b1.rooms.find((r) => r.occupancy === 'VACANT' && r.hkStatus === 'DIRTY' && r.id !== room.id); spareWas = 'DIRTY'; await mgr.put(`${hk}/rooms/${spare.id}/status`, { status: 'CLEAN' }); }

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let charge = null;
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});

  // 1. the housekeeping settings, under the board
  await page.evaluate(() => { window.location.hash = '/housekeeping?tab=board'; });
  await page.getByRole('heading', { name: 'Housekeeping board' }).waitFor();
  await page.getByText('Housekeeping settings').click();
  await page.getByLabel(/Use "Needs a touch-up"/).check();
  await page.getByLabel('Evening turndown').selectOption('ALL');
  await page.getByLabel(/Turndown list made at/).fill('19:00');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByText('Settings saved').waitFor();
  const s1 = await board();
  check('the settings are saved: touch-ups on, turndown for every room at 19:00', s1.pickup === true && s1.turndown === 'ALL' && s1.turndownAt === '19:00' && s1.requireInspection === orig.requireInspection);

  // 2. a clean room is sent for a touch-up
  await page.getByRole('button', { name: new RegExp(`^Room ${spare.number} `) }).click();
  const sheet = page.getByRole('dialog', { name: `Room ${spare.number}` });
  await sheet.getByRole('button', { name: 'Needs a touch-up', exact: true }).click();
  await page.getByLabel('What needs doing (optional)').fill('Shown to a walk-in guest');
  await page.getByRole('button', { name: 'Send for a touch-up' }).click();
  await page.waitForTimeout(800);
  const s2 = await board(); const sp = s2.rooms.find((r) => r.id === spare.id);
  check('the room waits for a touch-up, with an urgent-enough task', sp.hkStatus === 'PICKUP' && sp.tasks.some((t) => t.type === 'PICKUP' && t.status === 'PENDING' && t.notes === 'Shown to a walk-in guest'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  check('the board counts the room under "Needs a touch-up"', await page.getByRole('button', { name: /^Needs a touch-up \d+/ }).isVisible());
  check('the tile shows the touch-up', (await page.getByRole('button', { name: new RegExp(`^Room ${spare.number} Needs a touch-up`) }).count()) === 1);

  // 3. the turndown list, made by hand
  await page.getByRole('button', { name: 'Make the turndown list now' }).click();
  await page.getByText(/turndown tasks made/).waitFor();
  const s3 = await board();
  check('the guest’s room has its evening turndown', s3.rooms.find((r) => r.id === room.id).tasks.some((t) => t.type === 'TURNDOWN' && t.status === 'PENDING'));
  check('the room in the house still reads as it did (a turndown does not make it dirty)', s3.rooms.find((r) => r.id === room.id).hkStatus !== 'DIRTY');
  if (shots) await page.screenshot({ path: `${shots}/d4s2-board.png`, fullPage: false });

  // 4. on the rates page: housekeeping may post the minibar water
  await page.evaluate(() => { window.location.hash = '/admin?tab=rates'; });
  const row = page.getByRole('listitem', { name: ITEM });
  await row.waitFor();
  await row.getByRole('button', { name: 'Change' }).click();
  await page.getByLabel(/Housekeeping can post this/).check();
  await page.getByRole('button', { name: 'Save extra' }).click();
  await row.getByText('housekeeping posts it').waitFor();
  check('the extra is marked for housekeeping', (await mgr.get(`${base}/addons`)).items.find((a) => a.id === water.id).hkPost === true);

  // 5. Today: the pick-up gets its driver, the message to the driver, and the trip done
  await page.evaluate(() => { window.location.hash = '/today'; });
  const due = page.getByRole('region', { name: /Pick-ups and extras/ });
  await due.waitFor();
  const trip = due.getByRole('listitem', { name: apt.name }).filter({ hasText: guestName });
  await trip.waitFor();
  await trip.getByLabel(`Driver: ${apt.name}`).selectOption(driver.id);
  const send = trip.getByRole('link', { name: 'Send to driver' });
  await send.waitFor();
  const href = await send.getAttribute('href');
  check('the message goes to the driver on WhatsApp with the flight and the place', href.startsWith('https://wa.me/923001234567?text=') && decodeURIComponent(href).includes('Flight: PK-301') && decodeURIComponent(href).includes('Where: Arrivals hall') && decodeURIComponent(href).includes(guestName));
  await trip.getByRole('button', { name: 'Mark trip done' }).click();
  await trip.getByText('Trip done').waitFor();
  const t5 = (await mgr.get(`${base}/extras`)).items.find((x) => x.id === pick.id);
  check('the trip is done, with its driver', t5.tripDone === true && t5.driver?.name === DRIVER);
  check('the drivers list is under the day’s extras', await due.getByText(/^Drivers \(\d+\)/).isVisible());
  if (shots) { await trip.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/d4s2-today.png`, fullPage: false }); }
  await ctx.close();

  // 6. Sana, on her phone: two bottles to the guest's bill
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const p2 = await phone.newPage();
  p2.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await p2.goto(BASE);
  await p2.getByLabel(/Company code/).fill('sunset'); await p2.getByLabel(/^Email/).fill('sana@sunset.local'); await p2.getByLabel(/^Password/).fill(PASSWORD); await p2.locator('form button.primary').click();
  await p2.waitForTimeout(1500);
  const sel2 = p2.getByLabel(/Choose a property|Property/).first(); if (await sel2.count()) await sel2.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  await p2.evaluate(() => { window.location.hash = '/housekeeping?tab=charges'; });
  await p2.getByRole('heading', { name: 'Post a charge to a room' }).waitFor();
  await p2.getByLabel('Room', { exact: true }).selectOption(room.id);
  await p2.getByRole('button', { name: `One more: ${ITEM}` }).click();
  await p2.getByRole('button', { name: `One more: ${ITEM}` }).click();
  check('the count shows two', (await p2.getByLabel(`How many: ${ITEM}`).textContent()) === '2');
  await p2.getByLabel('Note for the desk (optional)').fill('Two small bottles');
  if (shots) await p2.screenshot({ path: `${shots}/d4s2-phone-charge.png`, fullPage: false });
  await p2.getByRole('button', { name: `Post 300 to room ${room.number}` }).click();
  await p2.getByText(`300.00 posted to the bill of room ${room.number}.`).waitFor();
  const bill = await mgr.get(`${base}/reservations/${b.id}/folio`);
  charge = bill.postings.find((x) => x.sourceType === 'HOUSEKEEPING' && x.description === ITEM);
  check('the charge is on the guest’s bill, from housekeeping', !!charge && charge.amount.amount === '300.00' && charge.quantity === 2);
  check('the phone lists what was posted today', await p2.getByRole('list', { name: 'Posted today' }).getByText(`${room.number}`, { exact: true }).first().isVisible());

  // 7. the same screen in Urdu
  await setLang(p2, 'ur');
  await p2.getByRole('heading', { name: 'کمرے کے بل میں چارج ڈالیں' }).waitFor();
  check('the charge screen reads in Urdu', await p2.getByText('آج ڈالے گئے').isVisible());
  if (shots) await p2.screenshot({ path: `${shots}/d4s2-phone-ur.png`, fullPage: false });
  await setLang(p2, 'en');
  await phone.close();
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]);
  if (shots) { let i = 0; for (const c of browser.contexts()) for (const pg of c.pages()) await pg.screenshot({ path: `${shots}/d4s2-error-${i++}.png` }).catch(() => {}); }
} finally {
  await browser.close();
  await sana.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  // everything put back: the touch-up and the turndowns called off, the settings as they were, the charge taken off, the stay undone and cancelled
  const bz = await board().catch(() => null);
  for (const r of bz?.rooms ?? []) for (const t of r.tasks) {
    if ((t.status === 'PENDING' || t.status === 'IN_PROGRESS') && ((t.type === 'TURNDOWN' && !turndownsBefore.has(t.id)) || (t.type === 'PICKUP' && r.id === spare.id)))
      await mgr.post(`${hk}/tasks/${t.id}/cancel`, { reason: 'Browser test' }).catch((e) => console.log('cancel task', e.code));
  }
  if (spareWas === 'DIRTY') await mgr.put(`${hk}/rooms/${spare.id}/status`, { status: 'DIRTY' }).catch(() => {});
  await owner.put(`${hk}/settings`, orig).catch((e) => console.log('settings', e.code));
  const bill = await mgr.get(`${base}/reservations/${b.id}/folio`).catch(() => null);
  const toReverse = (bill?.postings ?? []).filter((x) => x.sourceType === 'HOUSEKEEPING' && !x.reversed);
  if (toReverse.length) {   // taking a charge off needs a fresh second factor: the owner sets one up for the moment, and it is removed again below
    const en = await owner.post('/v1/auth/mfa/enroll').catch((e) => { console.log('mfa', e.code); return null; });
    if (en) await owner.post('/v1/auth/mfa/confirm', { code: totp(en.secret, Math.floor(Date.now() / 30_000)) }).catch((e) => console.log('mfa confirm', e.code));
    for (const x of toReverse) await owner.post(`${base}/folios/${bill.folio.id}/postings/${x.id}/reverse`, { reason: 'Browser test' }).catch((e) => console.log('reverse', e.code));
    psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local')`);
  }
  await hira.post(`${base}/reservations/${b.id}/rooms/${b.line}/undo-check-in`, { reason: 'Browser test' }).catch((e) => console.log('undo', e.code));
  await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch((e) => console.log('cancel', e.code));
  const w = (await mgr.get(`${base}/addons`).catch(() => ({ items: [] }))).items.find((a) => a.id === water.id);
  if (w) await mgr.patch(`${base}/addons/${w.id}`, { status: 'INACTIVE', hkPost: false, version: w.version }).catch((e) => console.log('addon', e.code));
  if (aptMade) { const a = (await mgr.get(`${base}/addons`)).items.find((x) => x.id === apt.id); await mgr.patch(`${base}/addons/${a.id}`, { status: 'INACTIVE', version: a.version }).catch(() => {}); }
  await mgr.patch(`${base}/drivers/${driver.id}`, { active: false }).catch(() => {});
  const after = await board().catch(() => null);
  console.log('put back:', JSON.stringify({ settings: after && { requireInspection: after.requireInspection, pickup: after.pickup, turndown: after.turndown, turndownAt: after.turndownAt }, spare: after?.rooms.find((r) => r.id === spare.id)?.hkStatus }));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
