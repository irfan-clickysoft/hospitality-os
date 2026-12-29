// Browser test: advances and bonuses. The accountant gives an advance that comes off the monthly pay by itself, takes some back in cash, undoes that, and prepares an Eid bonus.
// Run after scripts/reset-dev.sh, so that nobody else is in a pay run for the month.
import { chromium } from 'playwright';
import { BASE, mainNav, PASSWORD, session } from './lib.mjs';

const SHOTS = process.env.SHOTS; const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const api = await session('accountant@sunset.local'); const { branches } = await api.get('/v1/books'); const day = branches[0].businessDate; const month = day.slice(0, 7); const tag = Date.now().toString().slice(-5);
for (const [n, salary] of [['Dua', '40000'], ['Ehsan', '31000']]) await api.post('/v1/payroll/employees', { fullName: `${n} ${tag}`, jobTitle: 'Cook', branchId: branches[0].id, joinedOn: '2026-01-01', payMethod: 'CASH', salary });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage(); page.setDefaultTimeout(12_000); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('accountant@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await mainNav(page).waitFor();
const open = async (h) => { await page.evaluate((x) => { window.location.hash = x; }, h); }; const shot = async (n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true }); };
const sheet = page.getByRole('dialog'); const row = (n) => page.getByRole('row').filter({ hasText: `${n} ${tag}` });

await open('/payroll?tab=advances'); await page.getByRole('button', { name: 'Give an advance' }).click(); const who = sheet.getByLabel('Employee'); await who.locator('option').filter({ hasText: `Dua ${tag}` }).waitFor({ state: 'attached' });
await who.selectOption(await who.locator('option').filter({ hasText: `Dua ${tag}` }).getAttribute('value')); await sheet.getByLabel(/^Amount/).fill('12000'); await sheet.getByLabel(/^Take off each/).fill('5000'); await shot('s3-give'); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' });
await row('Dua').waitFor(); check('the advance is on the list as owed', /12,000/.test(await row('Dua').innerText()) && /5,000/.test(await row('Dua').innerText()));

await open('/payroll?tab=runs'); await page.getByLabel('Month', { exact: true }).fill(month); await page.getByRole('button', { name: 'Prepare payroll' }).click(); await page.getByRole('heading', { name: new RegExp(`Payroll for ${month}`) }).waitFor();
check('the monthly run takes it off by itself', /Advance taken back −5,000/.test(await row('Dua').innerText()) && /35,000/.test(await row('Dua').innerText()));
await row('Dua').getByRole('button').click(); check('the sheet says what is still owed', await sheet.getByText('Still owes from advances:').isVisible()); await sheet.getByLabel('Advance taken back').fill('12001'); await sheet.getByRole('button', { name: 'Save' }).click();
await sheet.getByText(/more than this person still owes/).waitFor(); check('more than is owed cannot be taken', true); await sheet.getByRole('button', { name: 'Cancel' }).click();

await open('/payroll?tab=advances'); await row('Dua').getByText(/in a pay run not yet approved/).waitFor(); await row('Dua').getByRole('button', { name: /^Money paid back/ }).click(); await sheet.getByLabel(/^Amount/).fill('2000'); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' });
await row('Dua').getByText('10,000').waitFor(); check('money paid back lowers what is owed', true); await shot('s3-list');
await row('Dua').getByRole('button', { name: /^Advances of/ }).click(); await sheet.getByRole('row').filter({ hasText: 'Paid back' }).getByRole('button').click(); await sheet.getByLabel('Reason').fill('Typed twice'); await sheet.getByRole('button', { name: 'Yes, undo it' }).click(); await sheet.getByText('Undone: Typed twice').waitFor(); await shot('s3-history');
await sheet.getByRole('button', { name: 'Close' }).last().click(); await row('Dua').getByText('12,000').first().waitFor(); check('an undone repayment is owed again', true);

await open('/payroll?tab=runs'); await page.getByLabel('What for').selectOption('EID'); await page.getByLabel('Percent of the monthly salary').fill('50'); await shot('s3-prepare'); await page.getByRole('button', { name: 'Prepare the bonus' }).click();
await page.getByRole('heading', { name: /^Eid bonus/ }).waitFor(); check('half a salary each', /20,000/.test(await row('Dua').innerText()) && /15,500/.test(await row('Ehsan').innerText()));
await row('Ehsan').getByRole('button').click(); check('a bonus has no unpaid days', (await sheet.getByLabel('Unpaid days').count()) === 0); await sheet.getByLabel('Bonus', { exact: true }).fill('18000'); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' }); await row('Ehsan').getByText('18,000').first().waitFor(); check('one person can get another amount', true); await shot('s3-eid');
await page.getByRole('button', { name: 'Send for approval' }).click(); await page.getByText('Waiting for approval').first().waitFor(); await page.getByRole('button', { name: 'All pay runs' }).click(); await page.getByRole('cell', { name: 'Eid bonus' }).first().waitFor(); check('the list shows salaries and the bonus side by side', await page.getByRole('cell', { name: 'Monthly salaries' }).first().isVisible());
await page.setViewportSize({ width: 390, height: 800 }); await open('/payroll?tab=advances'); await row('Dua').waitFor(); await page.waitForTimeout(400); await shot('s3-phone'); check('the page fits a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
await browser.close(); if (fail.length) { console.error('\nFAILED:', fail); process.exit(1); } console.log('\nall good');
