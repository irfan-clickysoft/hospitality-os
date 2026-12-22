// Browser test: finance rejects a bank transfer (wrong screenshot). The person who recorded it is told in the bell and on the booking, until a correct payment is recorded.
// Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local'); const fin = await session('accountant@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const b = await book(hira, pid, { name: `Reject Guest ${stamp}`, phone: `0300${stamp}3`, arrival: addDays(bd, 4), type: 'STD', nights: 1 });
const accts = (await hira.get(`${P}/payment-accounts`)).items ?? [];
const rec = await hira.post(`${P}/reservations/${b.id}/payments`, { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '3000', reference: `TRF${stamp}`, counterparty: 'Test Bank', ...(accts[0] ? { paymentAccountId: accts[0].id } : {}) }, { 'idempotency-key': `rj-${stamp}` });
await fin.post(`${P}/payments/${rec.payment.id}/verify`, { approve: false, note: 'Wrong screenshot: it shows another amount' });

const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('hira@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
await page.getByRole('button', { name: /Alerts/ }).first().click();
check('the bell tells the person who recorded it', await page.getByText(/payment for .* was rejected/i).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
check('it says why', (await page.getByText(/Wrong screenshot/).count()) > 0);
await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b.id);
const notice = page.getByText(/^A payment of .* was rejected$/);          // the booking's own notice, not the line in the bell, which is still open
check('the booking shows the rejection with a way to record the correct payment', await notice.waitFor({ timeout: 15000 }).then(() => true).catch(() => false) && (await page.getByRole('button', { name: 'Record a payment' }).count()) > 0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
