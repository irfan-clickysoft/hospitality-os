// Browser test: a wedding whose guests come and go on different days (rooms held night by night, changed later, another room type added); a guest who stays on
// after the group on a booking of their own; and the one-step move onto that booking on the group's last day, in the same room.
// Accessibility (axe) of the new sheets in light, dark, on a phone and in Urdu. Run after scripts/reset-dev.sh, with the API started with STEP_UP_DISABLED=1.
// It closes one day at Boulevard (night audit), as reopenday.mjs does.
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { session, BASE, PASSWORD, addDays, cnic, setLang } from './lib.mjs';
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const SHOTS = process.env.SHOTS ?? '/tmp/groupdates'; mkdirSync(SHOTS, { recursive: true });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const seen = (loc, ms = 10000) => loc.first().waitFor({ timeout: ms }).then(() => true).catch(() => false);
async function audit(page, name) {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(async () => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  console.log(`${bad.length ? 'FAIL' : 'PASS'} axe · ${name} — ${r.passes.length} rules passed, ${bad.length} serious/critical, ${r.violations.length - bad.length} minor`);
  for (const v of bad) { console.log(`   ${v.id}: ${v.help}`); for (const n of v.nodes.slice(0, 3)) console.log(`     ${n.target.join(' ')}`); fail.push(`axe ${name}: ${v.id}`); }
}
const stamp = Date.now().toString().slice(-6);
const owner = await session('owner@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await owner.get(`${P}/night-audit/status`)).businessDate;
const types = Object.fromEntries((await owner.get(`${P}/room-types`)).items.map((x) => [x.code, x]));
const groupByName = async (name) => { const g = (await owner.get(`${P}/groups`)).items.find((x) => x.name === name); return g ? owner.get(`${P}/groups/${g.id}`) : null; };

const ctx = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
const page = await ctx.newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(700); };

// 1. A new group, rooms night by night: guests arrive on different days, and the wedding night takes every Executive room
const wedding = `Wedding ${stamp}`; const first = addDays(bd, 3), dep = addDays(bd, 7);
await go('/reservations?tab=groups');
await page.getByRole('button', { name: 'New group' }).click();
let dlg = page.getByRole('dialog').last();
await dlg.getByLabel('Group name').fill(wedding); await dlg.getByLabel('Contact person').fill('Bride family'); await dlg.getByLabel('Cutoff date').fill(addDays(bd, 2));
await dlg.getByLabel('First night').fill(first); await dlg.getByLabel('Departure (the last guests leave)').fill(dep);
await dlg.getByLabel('Add a room type').selectOption(types.EXE.id);
const nightInputs = dlg.locator('fieldset table input');
check('one row per night, first night to departure', await seen(nightInputs) && (await nightInputs.count()) === 4);
const freeCol = await dlg.locator('fieldset table tbody tr td:nth-of-type(1)').allTextContents();
check('each night shows the Executive rooms still free', freeCol.length === 4 && freeCol.every((x) => Number(x) >= 4));
for (const [i, n] of [1, 3, 4, 2].entries()) await nightInputs.nth(i).fill(String(n));
check('the total is counted as you type', await seen(dlg.getByText('10 room-nights · at most 4 rooms a night')));
await dlg.getByRole('button', { name: 'Clear' }).click(); await dlg.getByRole('button', { name: 'All free rooms' }).click();
check('"All free rooms" takes the whole house each night', (await Promise.all([0, 1, 2, 3].map((i) => nightInputs.nth(i).inputValue()))).every((v) => Number(v) >= 4));
for (const [i, n] of [1, 3, 4, 2].entries()) await nightInputs.nth(i).fill(String(n));
await nightInputs.nth(2).fill('99');
check('a night above what is free is marked at once', await seen(dlg.getByText(/only \d+ free/)) && await dlg.getByRole('button', { name: 'Create group' }).isDisabled());
await nightInputs.nth(2).fill('4');
await page.screenshot({ path: `${SHOTS}/group-new-plan.png`, fullPage: false });
await audit(page, 'light · new group, rooms night by night');
await dlg.getByRole('button', { name: 'Create group' }).click();
check('the new group opens', await seen(page.getByRole('dialog').last().getByText(new RegExp(`GRP-\\d+ · ${wedding}`))));
let g = await groupByName(wedding);
check('the group holds 1, 3, 4 and 2 Executive rooms on its four nights', JSON.stringify(g?.blocks[0]?.plan.map((n) => n.rooms)) === '[1,3,4,2]');
dlg = page.getByRole('dialog').last();
check('the group shows rooms held each night', await seen(dlg.getByRole('row', { name: /Held 1 3 4 2/ })));
await page.screenshot({ path: `${SHOTS}/group-sheet-plan.png`, fullPage: false });

// 2. The plan changes: one more room on the first night, and a night added at the end
await dlg.getByRole('button', { name: 'Change rooms per night' }).click();
let ps = page.getByRole('dialog').last();
await ps.getByLabel('Departure (the last guests leave)').fill(addDays(dep, 1));
const pIn = ps.locator('fieldset table input');
check('the added night appears', await seen(pIn.nth(4)));
await pIn.nth(0).fill('2'); await pIn.nth(4).fill('1');
await page.screenshot({ path: `${SHOTS}/group-change-plan.png`, fullPage: false });
await audit(page, 'light · change rooms per night');
await ps.getByRole('button', { name: 'Save rooms' }).click();
check('saved', await seen(page.getByText('Rooms saved.')));
g = await groupByName(wedding);
check('the block now holds 2, 3, 4, 2, 1', JSON.stringify(g.blocks[0].plan.filter((n) => n.rooms > 0).map((n) => n.rooms)) === '[2,3,4,2,1]' && g.blocks[0].departure === addDays(dep, 1));

// 3. Another room type for part of the stay
dlg = page.getByRole('dialog').last();
await dlg.getByRole('button', { name: 'Add a room type' }).click();
ps = page.getByRole('dialog').last();
await ps.getByLabel('Room type').selectOption(types.DLX.id);
await ps.getByLabel('First night').fill(addDays(bd, 4)); await ps.getByLabel('Departure (the last guests leave)').fill(addDays(bd, 6));
await ps.getByLabel('Same every night').fill('1'); await ps.getByRole('button', { name: 'Fill' }).click();
await ps.getByRole('button', { name: 'Add rooms' }).click();
await page.waitForTimeout(1200);
g = await groupByName(wedding);
const dlx = g.blocks.find((b) => b.roomTypeId === types.DLX.id);
check('a Deluxe room is held on two nights', !!dlx && JSON.stringify(dlx.plan.map((n) => n.rooms)) === '[1,1]');

// 4. A guest of the wedding with their own dates takes rooms only on those nights
const wg = await owner.post('/v1/guests', { fullName: `Wedding Guest ${stamp}`, phone: `0302${stamp}1`, nationality: 'PK' });
const wq = await owner.post(`${P}/quotes`, { arrival: addDays(bd, 4), departure: addDays(bd, 6), adults: 2, children: 0, residency: 'RESIDENT', groupId: g.id, roomTypeId: types.EXE.id });
await owner.post(`${P}/groups/${g.id}/reservations`, { guestId: wg.id, source: 'PHONE', lines: [{ quoteToken: wq.options.find((o) => o.roomType.code === 'EXE').quoteToken }] }, { 'idempotency-key': `gd-${stamp}-1` });
await page.keyboard.press('Escape'); await page.waitForTimeout(600);
await page.getByRole('row', { name: new RegExp(wedding) }).getByRole('button').first().click();
check('the booked nights show against the plan', await seen(page.getByRole('dialog').last().getByRole('row', { name: /Booked 0 1 1 0 0/ })));

// 5. A guest of another group, in the house tonight, stays on two more nights on a booking of their own
const rack = await owner.get(`${P}/rack?days=5&from=${addDays(bd, -1)}`);     // from yesterday: a guest due out today is not on a rack that starts today
const occupied = new Set((await owner.get(`${P}/reservations?view=in-house&limit=100`)).items.map((x) => x.assignedRoom).filter(Boolean));   // the rack leaves out guests past their departure
const freeRoom = rack.rooms.find((r) => r.stays.length === 0 && r.blocks.length === 0 && r.occupancy === 'VACANT' && !occupied.has(r.number));
if (!freeRoom) { console.log('no room is free for the next four nights: run after scripts/reset-dev.sh'); process.exit(1); }
const roomId = freeRoom.id; const roomNo = freeRoom.number; const T = Object.values(types).find((x) => x.id === freeRoom.roomTypeId);
const hkOf = async () => (await owner.get(`${P}/rack?days=1`)).rooms.find((r) => r.id === roomId)?.hkStatus;
await sana.put(`${P}/housekeeping/rooms/${roomId}/status`, { status: 'CLEAN' }).catch(() => {});
const mehndi = await owner.post(`${P}/groups`, { name: `Mehndi ${stamp}`, contactName: 'Groom family', cutoffDate: bd, blocks: [{ roomTypeId: T.id, nights: [{ date: bd, rooms: 1 }] }] });
const mg = await owner.post('/v1/guests', { fullName: `Stay On Guest ${stamp}`, phone: `0302${stamp}2`, nationality: 'PK' });
const mq = await owner.post(`${P}/quotes`, { arrival: bd, departure: addDays(bd, 1), adults: 2, children: 0, residency: 'RESIDENT', groupId: mehndi.id, roomTypeId: T.id });
const m = await owner.post(`${P}/groups/${mehndi.id}/reservations`, { guestId: mg.id, source: 'PHONE', lines: [{ quoteToken: mq.options.find((o) => o.roomType.id === T.id).quoteToken }] }, { 'idempotency-key': `gd-${stamp}-2` });
await owner.post(`${P}/reservations/${m.id}/rooms/${m.lines[0].id}/check-in`, { roomId, occupants: [{ fullName: `Stay On Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + 7), nationality: 'PK' }] });
const hkBefore = await hkOf();
await page.keyboard.press('Escape'); await go(`/reservations/${m.id}`);
check('the booking says which group it belongs to', await seen(page.getByText(new RegExp(`Group GRP-\\d+`))));
check('a group guest is not offered "Extend stay"', await page.getByRole('button', { name: 'Extend stay' }).count() === 0);
await page.getByRole('button', { name: 'Stay on (own booking)' }).click();
let so = page.getByRole('dialog').last();
check('today’s rate is the default', await so.getByLabel('Today’s rate').isChecked());
await so.getByLabel('Leaves on').fill(addDays(bd, 3));
check('the extra nights are priced', await seen(so.getByText('2 extra night(s)')));
check('the guest keeps their room', await seen(so.getByText(`Room ${roomNo} is free for these nights: the guest stays in it.`)));
await page.screenshot({ path: `${SHOTS}/stay-on.png`, fullPage: false });
await audit(page, 'light · stay on');
await so.getByRole('button', { name: /^Book until/ }).click();
check('the guest’s own booking is made', await seen(so.getByText(/Booked .+: 2 night\(s\) in room/)));
const gb = await owner.get(`${P}/reservations/${m.id}`);
const own = gb.lines[0].stayOn ? await owner.get(`${P}/reservations/${gb.lines[0].stayOn.reservationId}`) : null;
check('the group booking is unchanged and points to the guest’s own booking', gb.lines[0].departure === addDays(bd, 1) && !!own);
check('the guest’s own booking is not in the group, continues the group stay, same room', !!own && !own.group && own.lines[0].continues?.reservationId === m.id && own.lines[0].assignedRoom?.number === roomNo);
await so.getByRole('button', { name: 'Close', exact: true }).last().click();
check('the group booking shows the stay that follows', await seen(page.getByText(/Stays on after the group/)));

// 6. The group's last day: one step onto the guest's own booking (the day is closed first, as the night audit would)
const closeDrawer = async (counted) => { const cs = (await owner.get(`${P}/cashier/sessions/current`)).session; if (cs) await owner.post(`${P}/cashier/sessions/${cs.id}/close`, { counted, note: 'e2e: group changeover test' }); };
await closeDrawer('0.00');     // a drawer left open by an earlier run would stop the night audit
const st = await owner.get(`${P}/night-audit/status`);
const run = await owner.post(`${P}/night-audit/runs`, { overrides: st.needsOverride.map((kind) => ({ kind, reason: 'e2e: group changeover test' })) });
check('the day is closed', run.status === 'COMPLETED');
// what the desk was asked to do as the guest leaves the group stay, and as their own stay begins: the move waits for both, as check-out and check-in do
const lanyard = `Take back the group lanyard ${stamp}`, keyCard = `New key card ${stamp}`;
await owner.post(`${P}/reservations/${m.id}/alerts`, { moment: 'CHECK_OUT', message: lanyard }); await owner.post(`${P}/reservations/${own.id}/alerts`, { moment: 'CHECK_IN', message: keyCard });
await page.reload(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 }); await page.waitForTimeout(800);
// two kitchen orders that nobody marked as delivered: one the guest had, one still being made
const plate = (await owner.post(`${P}/fnb/menu`, { category: 'Mains', name: `Halwa puri ${stamp}`, price: '700' })).id; const plates = []; for (const quantity of [1, 2]) plates.push(await owner.post(`${P}/fnb/orders`, { reservationRoomId: gb.lines[0].id, lines: [{ menuItemId: plate, quantity }] }));
await page.getByRole('button', { name: 'Move to own booking' }).click();
let cv = page.getByRole('dialog').last();
check('it explains the one step and the same room', await seen(cv.getByText(new RegExp(`They stay in room ${roomNo}`))));
const food = cv.locator('.openfood li'); check('it lists the kitchen orders that are on no bill yet', await seen(cv.getByText('Kitchen orders that are not on a bill yet')) && (await food.count()) === 2 && (await cv.getByRole('button', { name: 'Not delivered' }).count()) === 0); await page.screenshot({ path: `${SHOTS}/changeover-food.png`, fullPage: false });
await food.filter({ hasText: `1 × Halwa puri ${stamp}` }).getByRole('button', { name: 'The guest had it' }).click(); await page.waitForTimeout(1500); check('the one the guest had goes on the group stay’s bill', (await food.count()) === 1 && (await owner.get(`${P}/reservations/${m.id}/folio`)).postings.filter((p) => p.txnCode === 'FNB').length === 1);
const move = cv.getByRole('button', { name: `Move to ${own.confirmationNo}` });
check('the group stay’s check-out alert and the own booking’s check-in alert pop up', await seen(cv.getByText('Before check-out')) && await seen(cv.getByText(lanyard)) && await seen(cv.getByText('Before check-in')) && await seen(cv.getByText(keyCard)));
check('the move waits until they are marked done', await move.isDisabled());
await page.screenshot({ path: `${SHOTS}/changeover-alerts.png`, fullPage: false });
for (const text of [lanyard, keyCard]) { await cv.getByRole('listitem').filter({ hasText: text }).getByRole('button', { name: 'Done', exact: true }).click(); await cv.getByText(text).waitFor({ state: 'detached', timeout: 10000 }).catch(() => {}); }
check('marked done, they go and the move can be made', !(await cv.getByText(lanyard).count()) && !(await cv.getByText(keyCard).count()) && await move.isEnabled());
await move.click();
check('an unpaid group stay is stopped, with what to do', await seen(cv.getByText('The bill is not settled.')) && await seen(cv.getByText(/Take the payment on this booking, or move its charges to the group bill/)));
await page.screenshot({ path: `${SHOTS}/changeover-balance.png`, fullPage: false });
const folio = (await owner.get(`${P}/reservations/${m.id}/folio`)).folio;
await owner.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'e2e' }).catch(() => undefined);
await owner.post(`${P}/folios/${folio.id}/payments`, { method: 'CASH', amount: folio.balance.amount }, { 'idempotency-key': `gd-${stamp}-pay` });
await closeDrawer(folio.balance.amount);
await cv.getByRole('button', { name: `Move to ${own.confirmationNo}` }).click();
check('the guest is moved', await seen(cv.getByText(`The guest is now on ${own.confirmationNo}, in room ${roomNo}.`)));
await page.screenshot({ path: `${SHOTS}/changeover-done.png`, fullPage: false });
await cv.getByRole('button', { name: 'Close', exact: true }).last().click(); await page.waitForTimeout(1200);
check('the group booking page shows the stay checked out and links on to the guest’s own booking', await seen(page.getByText(/Stays on after the group/)) && await seen(page.getByRole('link', { name: own.confirmationNo })));
await page.screenshot({ path: `${SHOTS}/changeover-after.png`, fullPage: false });
const after = await owner.get(`${P}/reservations/${own.id}`); const gbAfter = await owner.get(`${P}/reservations/${m.id}`);
check('the order still being made came along to the guest’s own booking', (await owner.get(`${P}/fnb/reservations/${own.id}/orders`)).items.map((o) => o.id).join() === plates[1].id);
check('group stay checked out, own booking checked in, same room', gbAfter.lines[0].status === 'CHECKED_OUT' && after.lines[0].status === 'CHECKED_IN' && after.lines[0].assignedRoom?.number === roomNo);
check('the room was not sent for cleaning', (await hkOf()) === hkBefore);

// 7. The new screens in dark, on a phone and in Urdu
const state = await ctx.storageState();
for (const [label, opts] of [['dark', { colorScheme: 'dark', viewport: { width: 1280, height: 1000 } }], ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]]) {
  const c = await browser.newContext({ ...opts, storageState: state }); const p2 = await c.newPage(); await p2.goto(BASE); await p2.getByRole('navigation').first().waitFor({ timeout: 15000 });
  await p2.evaluate(() => { window.location.hash = '/reservations?tab=groups'; }); await p2.waitForTimeout(900);
  await p2.getByRole('button', { name: 'New group' }).click(); const d2 = p2.getByRole('dialog').last();
  await d2.getByLabel('First night').fill(first); await d2.getByLabel('Departure (the last guests leave)').fill(dep); await d2.getByLabel('Add a room type').selectOption(types.STD.id);
  await d2.locator('fieldset table input').first().waitFor();
  await p2.screenshot({ path: `${SHOTS}/group-new-${label}.png`, fullPage: false }); await audit(p2, `${label} · new group`);
  await c.close();
}
const cu = await browser.newContext({ viewport: { width: 1280, height: 1000 }, storageState: state }); const pu = await cu.newPage(); await pu.goto(BASE); await pu.getByRole('navigation').first().waitFor({ timeout: 15000 });
await setLang(pu, 'ur'); await pu.waitForTimeout(500);
await pu.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, own.id); await pu.waitForTimeout(1200);
check('Urdu: the guest’s own booking says it continues the group stay', await seen(pu.getByText('گروپ قیام کا تسلسل، بکنگ')));
await pu.evaluate(() => { window.location.hash = '/reservations?tab=groups'; }); await pu.waitForTimeout(900);
await pu.getByRole('button', { name: 'نیا گروپ' }).click(); const du = pu.getByRole('dialog').last();
await du.getByLabel('پہلی رات').fill(addDays(bd, 3)); await du.getByLabel('روانگی (آخری مہمان جائیں)').fill(addDays(bd, 6)); await du.getByLabel('کمرے کی قسم شامل کریں').selectOption(types.STD.id);
check('Urdu: rooms night by night', await seen(du.getByText('کمرے، رات بہ رات')) && await seen(du.getByRole('button', { name: 'تمام خالی کمرے' })));
await pu.screenshot({ path: `${SHOTS}/group-new-ur.png`, fullPage: false }); await audit(pu, 'Urdu · new group');
await pu.keyboard.press('Escape'); await pu.waitForTimeout(400); await setLang(pu, 'en'); await pu.waitForTimeout(400); await cu.close();

// tidy up: the wedding is cancelled so its rooms go back on sale
await owner.post(`${P}/groups/${g.id}/cancel`, { cancelBookings: true, reason: 'e2e clean-up', code: 'OTHER', initiator: 'PROPERTY', waiveFee: true }).catch((e) => console.log('clean-up:', e.message));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
