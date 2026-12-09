// Browser test: a new person is welcomed on Today, finds the guide for their kind of work, ticks the first-day steps, searches the guides, and reaches the "Report a problem" form from Help.
import { chromium } from 'playwright';
const BASE = process.env.STAFF_URL ?? 'http://localhost:3001';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
async function login(email, viewport = { width: 1280, height: 1000 }) {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 10000 });
  return page;
}
// front desk
const hira = await login('hira@sunset.local');
check('a new person is welcomed on Today', await hira.getByText(/Welcome to Stay360, Hira/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await hira.getByRole('link', { name: 'Show me how' }).click();
await hira.getByRole('heading', { name: 'Start here: your first day' }).waitFor({ timeout: 10000 });
check('the front-desk guide has check in and check out', (await hira.getByText('Check a guest in').count()) > 0 && (await hira.getByText('Check a guest out').count()) > 0);
check('a front-desk person is not told to close the books or add staff', (await hira.getByText('Add your team').count()) === 0);
await hira.getByRole('checkbox').first().check();
await hira.getByText(/1 of \d+ done/).waitFor({ timeout: 5000 }); check('ticking a step counts progress', true);
await hira.reload(); await hira.getByRole('heading', { name: 'Start here: your first day' }).waitFor();
check('progress is remembered', await hira.getByText(/1 of \d+ done/).count() > 0);
await hira.getByLabel('Search the guides').fill('group');
check('searching narrows the guides', (await hira.locator('details summary', { hasText: 'Group bookings' }).count()) === 1);
await hira.locator('details summary', { hasText: 'Group bookings' }).click();
check('a guide explains the steps', await hira.getByText(/cutoff/).first().isVisible());
await hira.evaluate(() => { window.location.hash = '/today'; });
check('the welcome card does not come back', (await hira.getByText(/Welcome to Stay360/).count()) === 0);
await hira.evaluate(() => { window.location.hash = '/reservations?tab=groups'; });
await hira.getByRole('link', { name: 'Help with this screen' }).click();
check('"Help with this screen" opens the matching guide', await hira.locator('details[open] summary', { hasText: 'Group bookings' }).waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
await hira.getByRole('link', { name: 'Report a problem' }).first().click();
check('Report a problem opens from Help', await hira.getByRole('dialog').getByLabel('Short title').waitFor({ timeout: 8000 }).then(() => true).catch(() => false));
// housekeeper on a phone, in Urdu-capable shell
const bilal = await login('bilal@sunset.local', { width: 390, height: 780 });
await bilal.evaluate(() => { window.location.hash = '/help'; });
await bilal.getByRole('heading', { name: 'Start here: your first day' }).waitFor({ timeout: 10000 });
check('housekeeping sees cleaning steps, not front-desk ones', (await bilal.getByText('Clean a room').count()) > 0 && (await bilal.getByText('Check a guest in').count()) === 0);
check('no horizontal scrolling on a phone', await bilal.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
