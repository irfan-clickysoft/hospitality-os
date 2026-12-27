// Browser test: a branch whose night audit was missed. The front desk sees it on Today, the owner gets an urgent bell item that opens Night audit,
// and closing the day there updates the business day in the header at once. Run after scripts/reset-dev.sh, with the API started with STEP_UP_DISABLED=1.
// It moves Boulevard's business date back one day directly in the development database (DEV_DB_ADMIN_URL), as if last night's audit had not been run.
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { session, BASE, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const DB = process.env.DEV_DB_ADMIN_URL ?? 'postgres://hos_admin:dev@localhost:5432/hos_dev';
const owner = await session('owner@sunset.local');
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const today = (await owner.get(`${P}/today`)).closing.localDate; const missed = addDays(today, -1);
execFileSync('psql', [DB, '-qc', `UPDATE property SET business_date = '${missed}' WHERE id = '${pid}'`]);

const login = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
};

const desk = await login('hira@sunset.local');
await desk.evaluate(() => { window.location.hash = '/today'; });
check('the front desk sees that the day was not closed', await desk.getByRole('alert').filter({ hasText: `The day ${new Date(`${missed}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })} has not been closed` }).waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
check('and is told to ask the manager (the front desk does not run the audit)', (await desk.getByText('Ask the manager on duty to run the night audit.').count()) > 0);

const page = await login('owner@sunset.local');
await page.evaluate(() => { window.location.hash = '/today'; });
await page.getByRole('button', { name: /alerts|Notifications|bell/i }).first().click().catch(() => {});
const item = page.getByRole('link', { name: new RegExp(`${missed} was never closed`) }).first();
check('the owner has an urgent bell item', await item.waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await item.click();
check('which opens Night audit on the missed day', await page.getByRole('heading', { name: 'Night audit' }).waitFor({ timeout: 10000 }).then(async () => (await page.getByText(missed, { exact: true }).count()) > 0).catch(() => false));
await page.getByRole('button', { name: 'Close the day' }).click();
check('the day closes', await page.getByText('Done', { exact: true }).first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false));
const header = page.locator('.bizday');
check('the header shows the new business day straight away', await header.filter({ hasNotText: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${missed}T00:00:00Z`)) }).waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
check('and the reminder is gone', (await owner.get(`${P}/inbox`)).items.every((i) => !i.kind.startsWith('AUDIT_')));
await page.screenshot({ path: process.env.SHOT ?? '/tmp/auditreminder.png', fullPage: true }).catch(() => {});
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
