// Browser test, US review step 3: a new guest is found, priced, roomed, signed for, paid and checked in on one screen; once by keyboard alone; and nobody is booked twice.
import { chromium } from 'playwright';
import { BASE, PASSWORD, adminSql, authenticator, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS; const tag = String(Date.now()).slice(-7);
const word = () => Array.from({ length: 9 }, () => 'bcdfghjklmnpqrstvwxz'[Math.floor(Math.random() * 20)]).join(''); const a = `${word()} ${word()}`, b = `${word()} ${word()}`, c = `${word()} ${word()}`;
const hira = await session('hira@sunset.local'); const pid = (await hira.get('/v1/properties')).items[0].id; const P = `/v1/properties/${pid}`;
// the type with the most rooms free: all of them cleaned (run it with --reset), except one, so that a tile has a reason
const rackOf = () => hira.get(`${P}/rack?days=1`); let rack = await rackOf(); const empty = (t) => rack.rooms.filter((r) => r.roomTypeId === t.id && r.occupancy === 'VACANT' && !r.arrivingToday);
const type = rack.roomTypes.sort((x, y) => Math.min(empty(y).length, y.availability[0].available) - Math.min(empty(x).length, x.availability[0].available))[0];
adminSql(`UPDATE room SET hk_status = 'INSPECTED' WHERE id IN (${empty(type).map((r) => `'${r.id}'`).join(',')})`); const dirty = empty(type).at(-1); dirty.hkStatus = 'INSPECTED'; console.log(`${type.name}: ${empty(type).length} rooms`);
adminSql(`UPDATE room SET hk_status = 'DIRTY' WHERE id = '${dirty.id}'`); process.on('exit', () => adminSql(`UPDATE room SET hk_status = '${dirty.hkStatus}' WHERE id = '${dirty.id}' AND hk_status = 'DIRTY'`));
// a made-up tax, so that the price has one: 10 % on the room
const owner = await session('owner@sunset.local'); await authenticator(owner); const code = `WKTEST${tag}`; const tax = await owner.post('/v1/tax/codes', { code, name: 'Room tax (test)', jurisdiction: code, version: { rateBp: 1000, appliesTo: ['ROOM', 'ROOM_EXTRAS'], effectiveFrom: '2026-01-01' } });
adminSql(`UPDATE tax_code_version SET created_by = gen_random_uuid() WHERE id = '${tax.version.id}'`); await owner.post(`/v1/tax/versions/${tax.version.id}/approve`, { advisorRef: 'TEST', legalBasis: 'Browser test, not law' }); await owner.put(`${P}/tax-jurisdiction`, { jurisdiction: code });
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage(); page.setDefaultTimeout(15_000);
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
const shot = (n) => (shots ? page.waitForTimeout(350).then(() => page.screenshot({ path: `${shots}/onewalkin-${n}.png` })) : null);
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill('hira@sunset.local'); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
const open = async () => { await page.evaluate(() => { window.location.hash = '/today'; }); await page.evaluate(() => { window.location.hash = '/reservations?tab=bookings&new=walkin'; }); await page.locator('.wk-tile').nth(1).waitFor(); await page.locator('.wk-total').waitFor(); };
const box = page.getByRole('dialog', { name: 'Walk-in' }); const bookingsOf = async (name) => (await hira.get(`${P}/reservations?q=${encodeURIComponent(name)}&limit=20`)).items;

// 1. mouse or finger: everything on one screen
await open(); let t0 = Date.now();
check('the search is where typing starts', await page.evaluate(() => document.activeElement?.getAttribute('type') === 'search'));
await box.getByRole('searchbox').fill(a); await box.getByText(/No guest found/).waitFor(); await box.getByLabel('Phone').first().click();
check('the name searched for is not typed twice', (await box.getByLabel(/^Full name/).first().inputValue()) === a);
await box.getByLabel('Phone').first().fill(`0308-${tag}`); await box.getByLabel('Street address').fill('12 Clifton Road'); await box.getByLabel('City').fill('Karachi'); await box.getByLabel('ID number').first().fill('3520212345671');
await box.getByLabel(/Room type/).selectOption(type.id); await box.locator('.wk-tile', { hasText: dirty.number }).waitFor();
const off = box.locator('.wk-tile', { hasText: dirty.number }); check('a room to be cleaned is greyed out and says why', (await off.innerText()).includes('Dirty') && await off.locator('input').isDisabled());
await box.locator('.wk-tile.ready').first().click(); const room = (await box.locator('.wk-tile.on .wk-no').innerText()).trim();
const total = (await box.locator('.wk-total').innerText()).replace(/[^\d.]/g, ''); const before = Number((await box.locator('.card.inner .big').first().innerText()).replace(/[^\d.]/g, '')); check('the tax and the total for the stay are shown', await box.getByText('10%').isVisible() && Math.abs(Number(total) - before * 1.1) < 1);
await box.getByRole('button', { name: 'Card (slip)' }).click(); check('the amount starts as the whole stay', Number(await box.getByLabel(/^Amount/).inputValue()) === Number(total));
await shot('1-desk');
await box.getByRole('button', { name: /Book and check in/ }).click(); check('a card slip without its numbers is not accepted', await box.locator('.has-error').count() >= 2 && (await bookingsOf(a)).length === 0); await shot('2-missing');
await box.getByLabel(/Slip reference/).fill(`RRN${tag}`); await box.getByLabel(/Approval code/).fill('A1B2C3'); await box.getByLabel(/Card last 4/).fill('4242');
await box.getByRole('button', { name: 'Sign on screen' }).click(); await box.getByLabel(/has read and accepts/).check();
const pad = box.locator('canvas'); await pad.scrollIntoViewIfNeeded(); const r = await pad.boundingBox(); await page.mouse.move(r.x + 30, r.y + 60); await page.mouse.down(); await page.mouse.move(r.x + 90, r.y + 20, { steps: 6 }); await page.mouse.move(r.x + 160, r.y + 70, { steps: 6 }); await page.mouse.up(); await shot('3-signed');
await box.getByRole('button', { name: /Book and check in/ }).click(); await box.getByText(`${a} is checked in to room ${room}`).waitFor(); console.log(`took ${Math.round((Date.now() - t0) / 1000)} s by script`); await shot('4-done');
check('paid and signed in the same step', await box.getByText(/received · RCT-/).isVisible() && await box.getByText('The registration card is signed.').isVisible());
const made = (await bookingsOf(a))[0]; const g = (await hira.get(`/v1/guests/search?q=${encodeURIComponent(a)}`)).items.find((x) => x.fullName === a); check('the address is on the profile', (await hira.get(`/v1/guests/${g.id}`)).address?.city === 'Karachi');

// 2. the same guest again: the stay they have is pointed out; someone with their phone is asked about
await box.getByRole('button', { name: 'Another walk-in' }).click(); await box.getByRole('searchbox').fill(a); await box.getByRole('button', { name: new RegExp(a) }).click();
await box.getByText('Is this guest booked already?').waitFor(); check('a guest in the house is pointed out, with the room', await box.getByText(`In the house, room ${room}`).isVisible()); await shot('5-already');
check('the address on file is filled in', await box.getByLabel('City').inputValue() === 'Karachi');
await box.getByRole('button', { name: 'Not this person' }).click(); await box.getByLabel(/Room type/).selectOption(type.id); await box.getByLabel(/^Full name/).first().fill(b); await box.getByLabel('Phone').first().fill(`0308-${tag}`); await box.getByLabel('ID number').first().fill('3520212345671');
await box.getByText('same phone or email').waitFor(); await box.getByRole('button', { name: /Book and check in/ }).click(); await box.getByText('This phone or e-mail is already on file').waitFor(); await shot('6-shared');
check('nobody is added before the desk answers', !(await hira.get(`/v1/guests/search?q=${encodeURIComponent(b)}`)).items.some((x) => x.fullName === b));
await box.getByRole('button', { name: 'A different person: check in anyway' }).click(); await box.getByText(new RegExp(`${b} is checked in to room`)).waitFor(); check('the desk can say it is a different person', (await bookingsOf(b)).length === 1);
await box.getByRole('button', { name: 'Close' }).last().click();

// 3. by keyboard alone
await open(); t0 = Date.now(); const k = page.keyboard; const on = () => page.evaluate(() => { const e = document.activeElement; return `${e?.tagName}:${e?.getAttribute('type') ?? ''}:${e?.getAttribute('name') ?? ''}:${e?.closest('.field')?.querySelector('label')?.textContent ?? e?.closest('label')?.textContent ?? e?.textContent ?? ''}`; });
const tabTo = async (re, max = 60) => { for (let i = 0; i < max; i++) { if (re.test(await on())) return true; await k.press('Tab'); } return false; };
await k.type(c); await box.getByText(/No guest found/).waitFor(); await k.press('Tab');
let ok = await tabTo(/Phone/); await k.type(`0309-${tag}`); ok &&= await tabTo(/ID number/); await k.type('3520212345671');
ok &&= await tabTo(/wk-room/); await k.press('ArrowDown'); const kroom = (await box.locator('.wk-tile.on .wk-no').innerText()).trim();
ok &&= await tabTo(/Card \(slip\)/); await k.press('Enter'); ok &&= await tabTo(/Slip reference/); await k.type(`KEY${tag}`); ok &&= await tabTo(/Approval code/); await k.type('Z9');
check('every field is reached with the Tab key', ok); await shot('7-keyboard'); await k.press('Control+Enter'); await box.getByText(`${c} is checked in to room ${kroom}`).waitFor(); check('a guest is checked in and has paid by keyboard alone', (await bookingsOf(c)).length === 1); console.log(`took ${Math.round((Date.now() - t0) / 1000)} s by script`);
check('the next button is focused', await page.evaluate(() => document.activeElement?.textContent?.includes('Open') ?? false));
await box.getByRole('button', { name: 'Close' }).last().click();

// 4. a tablet and a phone
console.log('screens'); for (const [name, width, height] of [['tablet', 820, 1180], ['phone', 390, 844]]) { await page.setViewportSize({ width, height }); await open(); await shot(`8-${name}`); check(`fits a ${name}`, await page.evaluate(() => { const s = document.querySelector('.sheet'); return s.scrollWidth <= s.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth; })); await box.getByRole('button', { name: 'Cancel' }).last().click(); }
await browser.close(); if (!made) fail.push('no booking');
if (fail.length) { console.log(`\n${fail.length} failed`); process.exit(1); } console.log('\nall passed');
