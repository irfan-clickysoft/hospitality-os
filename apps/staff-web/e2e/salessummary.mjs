// Browser test: a manager opens the home page and sees what has been sold and received today, by how it was paid.
// Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const b = await book(hira, pid, { name: `Sales Guest ${stamp}`, phone: `0300${stamp}4`, arrival: addDays(bd, 3), type: 'STD', nights: 1 });
await hira.post(`${P}/reservations/${b.id}/payments`, { method: 'CARD_SLIP', kind: 'DEPOSIT', amount: '7000', reference: `RRN${stamp}`, approvalCode: 'A123', cardLast4: '4242' }, { 'idempotency-key': `ss-${stamp}` });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
check('the home page shows sales so far today', await page.getByRole('heading', { name: 'Sales and money received today' }).waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
const card = page.getByRole('region', { name: 'Sales and money received today' });
check('the card payment is counted under Card', await card.locator('li', { hasText: /^Card/ }).getByText(/7,000/).waitFor({ timeout: 8000 }).then(() => true).catch(() => false));
const hiraPage = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
await hiraPage.goto(BASE);
await hiraPage.getByLabel(/Company code/).fill('sunset'); await hiraPage.getByLabel(/^Email/).fill('hira@sunset.local'); await hiraPage.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await hiraPage.locator('form button.primary').click(); await hiraPage.getByRole('navigation').first().waitFor({ timeout: 15000 });
check('the front desk does not see the takings', await hiraPage.getByRole('heading', { name: 'Sales and money received today' }).count() === 0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
