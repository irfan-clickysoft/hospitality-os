// Browser test: Payroll. The accountant adds a guard paid by bank with his identity card, family contacts and pictures, raises the salary, corrects it and records the last day; a manager does not see payroll at all.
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
await form.getByLabel('Full name').fill(name); await form.getByLabel('Designation').fill('Security guard'); await form.getByLabel(/^Monthly salary/).fill('35000');
await form.getByLabel('Paid by').selectOption('BANK'); check('a bank account is needed to pay by bank', await save.isDisabled());
await form.getByLabel('Bank', { exact: true }).fill('SCB'); await form.getByLabel(/IBAN/).fill('PK36SCBL0000001123456703'); check('a mistyped IBAN is caught', (await form.getByText('This IBAN is not right').isVisible()) && (await save.isDisabled()));
await form.getByLabel(/IBAN/).fill('PK36 SCBL 0000 0011 2345 6702');
// the rest of the record: who he is, his card, who to call, how he is employed, and the pictures
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'); const picture = (n) => ({ name: `${n}.png`, mimeType: 'image/png', buffer: png });
await form.getByLabel("Father's name").fill('Gul Khan'); await form.getByLabel('Date of birth').fill('1990-03-05'); await form.getByLabel('Gender').selectOption('MALE');
await form.getByLabel('CNIC number').fill('3520212345671'); await form.getByLabel('CNIC expiry date').fill('2030-01-01'); check('the card number is shown the way it is printed', (await form.getByLabel('CNIC number').inputValue()) === '35202-1234567-1');
await form.getByLabel('Address').fill('House 4, Street 2'); await form.getByLabel('City').fill('Lahore'); await form.getByLabel('District').fill('Lahore'); await form.getByLabel('Village or town').fill('Kot Lakhpat'); await form.getByLabel('Mobile number').fill('0300 1234567');
const first = form.getByRole('group', { name: 'Emergency contact 1' }); await first.getByLabel('Name').fill('Gul Khan'); await first.getByLabel('Relationship').fill('Father');
check('an emergency contact needs a number too', (await form.getByText('Each emergency contact needs a name and a number').isVisible()) && (await save.isDisabled())); await first.getByLabel('Number').fill('0300 1112223');
await form.getByRole('button', { name: 'Add another contact' }).click(); const second = form.getByRole('group', { name: 'Emergency contact 2' }); await second.getByLabel('Name').fill('Amna'); await second.getByLabel('Relationship').fill('Wife'); await second.getByLabel('Number').fill('0301 4445556');
await form.getByLabel('Department').fill('Security'); await form.getByLabel('Employment').selectOption('CONTRACT'); await form.getByLabel('Contract ends on').fill('2030-12-31'); await form.getByLabel('Working days a week').selectOption('6');
await form.getByLabel('Picture of the person').setInputFiles(picture('face')); await form.getByLabel('CNIC front').setInputFiles(picture('front')); await form.getByLabel('CNIC back').setInputFiles(picture('back'));
// behind deploy/Caddyfile this is under the live Content-Security-Policy, which once refused a picture not yet sent
const shown = async (d, want) => { await page.waitForTimeout(300); return (await d.locator('.pr-pic img').evaluateAll((l) => l.filter((i) => i.complete && i.naturalWidth > 0).length)) === want; };
check('the three chosen pictures are shown before they are sent', await shown(form, 3));
await shot(page, 'add'); await save.click(); await form.waitFor({ state: 'detached' });
await page.getByLabel('Find by name, job or number').fill(name); const row = page.getByRole('row').filter({ hasText: name });
check('the list shows the salary and only the last digits of the account', /35,000/.test(await row.innerText()) && /••6702/.test(await row.innerText()));
check('the list shows the picture, the department and that he is on a contract', (await page.waitForFunction(() => { const i = document.querySelector('img.pr-face'); return !!i && i.complete && i.naturalWidth > 0; }, null, { timeout: 5000 }).then(() => true, () => false)) && /Security guard · Security/.test(await row.innerText()) && /Contractual/.test(await row.innerText()));
await row.getByRole('button', { name: /^Edit/ }).click(); const again = page.getByRole('dialog'); await again.getByLabel('CNIC number').waitFor();
check('the form opens with everything that was saved', (await again.getByLabel('CNIC number').inputValue()) === '35202-1234567-1' && (await again.getByLabel("Father's name").inputValue()) === 'Gul Khan' && (await again.getByLabel('Village or town').inputValue()) === 'Kot Lakhpat'
  && (await again.getByRole('group', { name: 'Emergency contact 2' }).getByLabel('Number').inputValue()) === '0301 4445556' && (await again.getByLabel('Working days a week').inputValue()) === '6' && (await again.getByRole('link', { name: 'View' }).count()) === 3);
check('the form offers the logins an employee can be tied to', (await again.locator('label', { hasText: /login/i }).locator('option').count()) > 1);
await shot(page, 'edit'); await again.getByRole('button', { name: 'Remove emergency contact 1' }).click(); await again.getByRole('button', { name: 'Remove: CNIC back' }).click(); await again.getByRole('button', { name: 'Save employee' }).click(); await again.waitFor({ state: 'detached' });
await row.getByRole('button', { name: /^Edit/ }).click(); await again.getByLabel('CNIC number').waitFor();
check('a contact and a picture that were removed are gone, the rest stays', (await again.getByRole('group', { name: 'Emergency contact 1' }).getByLabel('Name').inputValue()) === 'Amna' && (await again.getByRole('group', { name: 'Emergency contact 2' }).count()) === 0 && (await again.getByRole('link', { name: 'View' }).count()) === 2);
await again.getByRole('button', { name: 'Cancel' }).click(); await again.waitFor({ state: 'detached' });
// a new picture of the person is on the list at once; a picture that is refused does not hide that the rest is saved
const face = row.locator('img.pr-face'); const was = await face.getAttribute('src');
await row.getByRole('button', { name: /^Edit/ }).click(); await again.getByLabel('CNIC number').waitFor(); await again.getByLabel('Picture of the person', { exact: true }).setInputFiles(picture('newface')); await again.getByRole('button', { name: 'Save employee' }).click(); await again.waitFor({ state: 'detached' });
check('a new picture of the person is asked for under a new address', await page.waitForFunction((w) => { const i = document.querySelector(`img.pr-face[src]:not([src="${w}"])`); return !!i && !document.querySelector(`img.pr-face[src="${w}"]`) && i.complete && i.naturalWidth > 0; }, was, { timeout: 5000 }).then(() => true, () => false));
await row.getByRole('button', { name: /^Edit/ }).click(); await again.getByLabel('CNIC number').waitFor(); check('no word of a missing picture before one fails', (await again.getByText('a picture is not').count()) === 0);
await again.getByLabel('Designation').fill('Head guard'); await again.getByLabel('Picture of the person', { exact: true }).setInputFiles({ name: 'big.png', mimeType: 'image/png', buffer: Buffer.concat([png, Buffer.alloc(11 * 1024 * 1024)]) }); await again.getByRole('button', { name: 'Save employee' }).click();
check('the form says that the employee is saved and the picture is not', await again.getByText('The employee is saved, but a picture is not').waitFor().then(() => true, () => false)); await shot(page, 'picture-refused');
await again.getByRole('button', { name: 'Cancel' }).click(); await again.waitFor({ state: 'detached' }); check('after closing, the list shows what was saved', await row.getByText('Head guard').waitFor({ timeout: 5000 }).then(() => true, () => false));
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
