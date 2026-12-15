// Browser test: a guest who is in the house wants to stay two more nights. The desk extends the stay at the rates now in force, gives a discount on the extra nights in the same step, and the bill follows.
// Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, cnic, addDays } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
for (const n of ['101', '102', '103', '104']) await sana.put(`${P}/housekeeping/rooms/${rooms[n]}/status`, { status: 'CLEAN' });
const b = await book(hira, pid, { name: `Extend Guest ${stamp}`, phone: `0300${stamp}8`, arrival: bd, type: 'STD', nights: 2 });
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms['104'], occupants: [{ fullName: `Extend Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] });
const before = (await hira.get(`${P}/reservations/${b.id}`)).lines[0];

const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b.id);
await page.getByRole('button', { name: 'Extend stay' }).first().click();
await page.getByLabel('New departure date').fill(addDays(before.departure, 2));
check('the extra nights are priced at the rates in force', await page.getByText(/2 extra night\(s\) at today's rates/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('the guest\'s own room is kept', await page.getByText(/Room 104 is free for the extra nights/).first().waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
await page.getByLabel(/Discount on the extra nights/).fill('10');
check('the screen shows the price after the discount', await page.getByText(/discount 10%: each extra night is charged/).waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
await page.getByLabel('Discount type').selectOption('OFF'); await page.getByLabel(/Amount off each night/).last().fill('1000');
check('an amount off is shown the same way', await page.getByText(/discount PKR 1,000.*each extra night is charged/).waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
await page.getByLabel('Discount type').selectOption('PCT'); await page.getByLabel(/Discount on the extra nights/).fill('10');
await page.getByLabel(/^Why/).first().selectOption('LONG_STAY').catch(async () => { await page.locator('select').last().selectOption({ index: 1 }); });
await page.getByRole('button', { name: /^Extend to/ }).click();
check('the stay is extended', await page.getByText(/Stay extended by 2 night/).waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
const after = (await hira.get(`${P}/reservations/${b.id}`)).lines[0];
check('the departure moved two nights', after.departure === addDays(before.departure, 2) && after.assignedRoom?.number === '104');
const extra = Number(after.total.amount) - Number(before.total.amount);
check('the bill grew by two nights less 10%', extra > 0 && Math.abs(extra - 2 * (Number(before.total.amount) / before.nights) * 0.9) < 1);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
