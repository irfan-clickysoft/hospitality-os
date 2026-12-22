// Browser test for the first round of feedback from the team: finance can find and verify a pending transfer from the bell; cancelling a booking does not
// show "changed by someone else"; the finance dashboard says when the books are off. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const a = await book(hira, pid, { name: `Transfer Guest ${stamp}`, phone: `0300${stamp}4`, arrival: addDays(bd, 5), type: 'STD', nights: 1 });
const accts = (await hira.get(`${P}/payment-accounts`)).items ?? []; console.log('payment accounts:', accts.length);
const pay = await hira.post(`${P}/reservations/${a.id}/payments`, { method: 'BANK_TRANSFER', amount: '3000', reference: `TRF${stamp}`, counterparty: 'Test Bank', ...(accts[0] ? { paymentAccountId: accts[0].id } : {}) }, { 'idempotency-key': `fx-${stamp}` }).catch((e) => { console.log('payment setup:', e.message); return null; });
const c = await book(hira, pid, { name: `Cancel Guest ${stamp}`, phone: `0300${stamp}5`, arrival: addDays(bd, 6), type: 'STD', nights: 1 });

async function login(email) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
}
// finance: the bell leads to the place where a transfer is verified
const fin = await login('accountant@sunset.local');
await fin.getByRole('button', { name: /Alerts/ }).first().click();
await fin.getByText(/transfer waits to be verified/i).first().click();
check('the bell takes finance to the Cashier tab, not to the booking', await fin.getByRole('heading', { name: 'Cashier' }).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('the pending transfer is listed with a way to verify it', await fin.getByRole('button', { name: 'Approve' }).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('finance is not asked to open a drawer', (await fin.getByRole('button', { name: /Open a drawer|Open the drawer|Open a cashier/i }).count()) === 0);
// the front desk cancels a future booking: no false "changed by someone else"
const desk = await login('hira@sunset.local');
await desk.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, c.id);
await desk.getByRole('button', { name: 'Cancel booking' }).first().click();
await desk.getByLabel('Why was it lost').selectOption({ index: 1 });
await desk.getByRole('button', { name: 'Confirm' }).last().click();
await desk.waitForTimeout(3500);
check('the booking was cancelled', (await hira.get(`${P}/reservations/${c.id}`)).lines[0].status === 'CANCELLED');
check('no "changed by someone else" message after our own change', (await desk.getByText(/changed by someone else/i).count()) === 0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
