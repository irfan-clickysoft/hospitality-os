// Browser test: the owner adds a bank account and, in the same form, ticks the branches that use it and what it is for;
// Finance → Banks then shows it set up for those branches. Run after scripts/reset-dev.sh, API started with STEP_UP_DISABLED=1 (or an enrolled owner).
import { chromium } from 'playwright';
import { session, BASE } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const owner = await session('owner@sunset.local');
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1300 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
await page.evaluate(() => { window.location.hash = '/admin?tab=accounts'; });
const name = `Bank Al Falah ${stamp}`;
await page.getByRole('button', { name: /New account|Add an account|Add account/ }).first().click();
const dlg = page.getByRole('dialog').last();
await dlg.getByLabel('Account name').fill(name);
check('the form asks which branches use it, all ticked to start with', await dlg.getByRole('region', { name: 'Branches and use' }).waitFor({ timeout: 8000 }).then(() => true).catch(() => false)
  && await dlg.getByLabel('Sunset BnB Creek').isChecked() && await dlg.getByLabel('Sunset BnB Ramna').isChecked());
await dlg.getByLabel('Sunset BnB Boulevard').uncheck();
await dlg.getByRole('button', { name: 'Save' }).click();
await page.getByText(name).first().waitFor({ timeout: 10000 });
const banks = (await owner.get('/v1/finance/banks')).items; const bank = banks.find((b) => b.name === name);
check('Finance sees it set up for Creek and Ramna', !!bank && bank.purpose === 'COLLECTIONS' && bank.accountType === 'CURRENT' && bank.branches.map((b) => b.name).sort().join('|') === 'Sunset BnB Creek|Sunset BnB Ramna');
await page.evaluate(() => { window.location.hash = '/finance?tab=banks'; });
check('Finance → Banks lists its branches', await page.getByText(name).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false)
  && await page.locator('li, .card', { hasText: name }).first().getByText(/Sunset BnB Creek, Sunset BnB Ramna|Sunset BnB Ramna, Sunset BnB Creek/).count() > 0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
