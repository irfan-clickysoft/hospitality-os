// Browser test: Payroll. The accountant adds a guard paid by bank, raises the salary, corrects it and records the last day; a manager does not see payroll at all.
import { chromium } from 'playwright';
import { BASE, mainNav, PASSWORD } from './lib.mjs';

const SHOTS = process.env.SHOTS; const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const signIn = async (email, viewport = { width: 1280, height: 900 }) => {
  const page = await (await browser.newContext({ viewport })).newPage(); page.setDefaultTimeout(10_000); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click(); await mainNav(page).waitFor(); return page;
};
const shot = async (page, n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png` }); };
const open = async (page, tab) => { await page.evaluate((h) => { window.location.hash = h; }, `/payroll?tab=${tab}`); };
const name = `Guard ${Date.now().toString().slice(-6)}`;

const page = await signIn('accountant@sunset.local');
check('the accountant has Payroll in the menu', await mainNav(page).getByText('Payroll', { exact: true }).first().waitFor().then(() => true, () => false));
await open(page, 'employees'); await page.getByRole('heading', { name: 'Employees' }).waitFor();
await page.getByRole('button', { name: 'Add an employee' }).click(); const form = page.getByRole('dialog'); const save = form.getByRole('button', { name: 'Save employee' });
await form.getByLabel('Full name').fill(name); await form.getByLabel('Job').fill('Security guard'); await form.getByLabel(/^Monthly salary/).fill('35000');
await form.getByLabel('Paid by').selectOption('BANK'); check('a bank account is needed to pay by bank', await save.isDisabled());
await form.getByLabel('Bank', { exact: true }).fill('SCB'); await form.getByLabel(/IBAN/).fill('PK36SCBL0000001123456703'); check('a mistyped IBAN is caught', (await form.getByText('This IBAN is not right').isVisible()) && (await save.isDisabled()));
await form.getByLabel(/IBAN/).fill('PK36 SCBL 0000 0011 2345 6702'); await shot(page, 'add'); await save.click(); await form.waitFor({ state: 'detached' });
await page.getByLabel('Find by name, job or number').fill(name); const row = page.getByRole('row').filter({ hasText: name });
check('the list shows the salary and only the last digits of the account', /35,000/.test(await row.innerText()) && /••6702/.test(await row.innerText()));
await row.getByRole('button', { name: /^Salary of/ }).click(); const pay = page.getByRole('dialog');
for (const [amount, why] of [['40000', 'Raise'], ['41500', 'Typed wrong before']]) { await pay.getByLabel(/^Monthly salary/).fill(amount); await pay.getByLabel('Reason').fill(why); await pay.getByRole('button', { name: 'Save salary' }).click(); await pay.getByRole('cell', { name: why }).waitFor(); }
check('a corrected salary stays on the list, marked', await pay.getByText('Corrected').first().isVisible()); await shot(page, 'salary');
await page.keyboard.press('Escape'); await row.getByText('41,500').waitFor(); check('the list shows the corrected salary', true);
await row.getByRole('button', { name: /^Edit/ }).click(); await page.getByRole('dialog').getByLabel(/^Last working day/).fill(await page.getByRole('dialog').getByLabel('Joined on').inputValue()); await page.getByRole('dialog').getByRole('button', { name: 'Save employee' }).click();
await row.getByText(/^Leaving/).waitFor(); check('someone in their last day is marked as leaving', true);
await page.getByLabel('Find by name, job or number').fill(''); await shot(page, 'list');
await open(page, 'accounts'); await page.getByRole('heading', { name: 'Accounts for payroll' }).waitFor(); await page.getByText('Eid Bonus').waitFor(); check('the payroll accounts are listed', true); await shot(page, 'accounts');
await page.setViewportSize({ width: 390, height: 800 }); await open(page, 'employees'); await page.getByRole('heading', { name: 'Employees' }).waitFor(); await page.waitForTimeout(400); await shot(page, 'phone');
check('the page fits a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));

const m = await signIn('manager@sunset.local'); check('a manager has no Payroll in the menu', (await mainNav(m).getByText('Payroll', { exact: true }).count()) === 0);
await browser.close(); if (fail.length) { console.error('\nFAILED:', fail); process.exit(1); } console.log('\nall good');
