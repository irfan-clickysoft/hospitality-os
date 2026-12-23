// Browser test: the guest calls to change a booking that has not arrived. The desk changes the dates (seeing the cost first), sets an expected arrival time, then changes the price of the nights.
// Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate; const arr = addDays(bd, 6);
const b = await book(hira, pid, { name: `Edit Guest ${stamp}`, phone: `0300${stamp}9`, arrival: arr, type: 'STD', nights: 2 });
const get = async () => (await hira.get(`${P}/reservations/${b.id}`));
const before = (await get()).lines[0]; const t0 = Number(before.total.amount);

const page = await (await browser.newContext({ viewport: { width: 1280, height: 1200 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b.id);
await page.getByRole('button', { name: 'Change dates or guests' }).first().click();
const dlg = page.getByRole('dialog').last();
await dlg.getByLabel('Departure').fill(addDays(arr, 3));
await dlg.getByLabel(/Expected arrival time/).fill('21:30');
check('it shows the new total before anything is saved', await page.getByText('New room total').waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('the booking has not changed yet', (await get()).lines[0].departure === before.departure);
await dlg.getByLabel('Why is it being changed').fill('Guest called to stay one more night');
await page.getByRole('button', { name: 'Save the change' }).click();
check('the change is saved', await page.getByText('The booking was changed.').waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
const after = await get(); const l1 = after.lines[0];
check('the departure moved a day and the total grew by a night', l1.departure === addDays(arr, 3) && Math.abs(Number(l1.total.amount) - (t0 + t0 / 2)) < 1);
check('the expected arrival time was saved', after.expectedArrival === '21:30');
await page.getByRole('button', { name: 'Close' }).last().click().catch(() => {});
await page.getByRole('button', { name: 'Change the price of the remaining nights' }).first().click();
await page.getByRole('dialog').last().getByLabel('Percent off').fill('10').catch(async () => { await page.getByRole('dialog').last().locator('input[inputmode="decimal"]').first().fill('10'); });
await page.getByRole('dialog').last().getByLabel(/Reason for discount/).selectOption({ index: 1 });
await page.getByRole('button', { name: 'Give the discount' }).click();
check('the price of the nights can be changed before arrival', await page.getByText(/Done: \d+ night/).waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
check('the total fell by 10%', Math.abs(Number((await get()).lines[0].total.amount) - Number(l1.total.amount) * 0.9) < 1);

// a booking a manager gave 40% off, changed by the front desk, who may give 10%
{
  const mgr = await session('manager@sunset.local'); const a2 = addDays(bd, 40 + (Number(stamp) % 200));
  const q = await mgr.post(`${P}/quotes`, { arrival: a2, departure: addDays(a2, 2), adults: 2, channel: 'PHONE', discountPct: 40 }); const o = q.options.find((x) => x.bookable && x.quoteToken);
  const r = await mgr.post(`${P}/reservations`, { guest: { fullName: `Forty Off ${stamp}`, phone: `0301${stamp}8`, nationality: 'PK' }, source: 'PHONE', lines: [{ quoteToken: o.quoteToken }], discountReason: { code: 'MANAGER_DISCRETION' } }, { 'idempotency-key': `eb-${stamp}` });
  const price = () => mgr.get(`${P}/reservations/${r.id}`).then((x) => Number(x.lines[0].total.amount)); const was = await price();
  const desk = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(); desk.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await desk.goto(BASE); await desk.getByLabel(/Company code/).fill('sunset'); await desk.getByLabel(/^Email/).fill('hira@sunset.local'); await desk.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await desk.locator('form button.primary').click(); await desk.getByRole('navigation').first().waitFor({ timeout: 15000 });
  await desk.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, r.id); await desk.getByRole('button', { name: 'Change dates or guests' }).first().click();
  const d = desk.getByRole('dialog').last(); await d.getByLabel('Why is it being changed').fill('Guest wants to stay longer'); await d.getByLabel('Departure').fill(addDays(a2, 6));
  check('the desk is told that a manager has to add nights at that discount, and cannot save it', await d.getByText('only a manager can add nights to it').waitFor({ timeout: 10000 }).then(() => true).catch(() => false) && await d.getByRole('button', { name: 'Save the change' }).isDisabled());
  if (process.env.SHOTS) await desk.screenshot({ path: `${process.env.SHOTS}/needs-manager.png` });
  await d.getByLabel('Arrival', { exact: true }).fill(addDays(a2, 1)); await d.getByLabel('Departure').fill(addDays(a2, 3)); await d.getByText('New room total').waitFor({ timeout: 10000 }); await d.getByRole('button', { name: 'Save the change' }).click();
  await desk.getByText('The booking was changed.').waitFor({ timeout: 15000 });
  check('the same two nights on other dates are the desk’s to move, at the agreed price', (await price()) === was);
}
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
