// Browser test: the monthly pay run. The accountant prepares it and adds a bonus, the owner sends it back, then approves it; the accountant marks people as paid,
// finds the payment in the Bank Book and undoes one. Run after scripts/reset-dev.sh: it enrols the owner's second factor.
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { BASE, mainNav, PASSWORD, session } from './lib.mjs';

const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const SHOTS = process.env.SHOTS; const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const signIn = async (email, secret) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage(); page.setDefaultTimeout(12_000); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  if (secret) { await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click(); }
  await mainNav(page).waitFor(); return page;
};
const shot = async (page, n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true }); };
const open = async (page, h) => { await page.evaluate((x) => { window.location.hash = x; }, h); };

const api = await session('accountant@sunset.local'); const list = await api.get('/v1/books'); const [b1, b2] = list.branches; const month = b1.businessDate.slice(0, 7);
const tag = Date.now().toString().slice(-5); const people = [[`Asma ${tag}`, b1, 'CASH', '30000'], [`Babar ${tag}`, b1, 'BANK', '45000'], [`Celia ${tag}`, b2, 'BANK', '60000']];
for (const [fullName, b, payMethod, salary] of people) await api.post('/v1/payroll/employees', { fullName, jobTitle: 'Housekeeper', branchId: b.id, joinedOn: '2026-01-01', payMethod, salary, ...(payMethod === 'BANK' ? { bankName: 'HBL', accountNumber: '1234-5678901' } : {}) });
const asma = (await api.get('/v1/payroll/employees')).items.find((e) => e.fullName === people[0][0]); await api.post('/v1/payroll/advances', { employeeId: asma.id, amount: '1000', date: b1.businessDate });
const owner = await session('owner@sunset.local'); const { secret } = await owner.post('/v1/auth/mfa/enroll'); const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });

const page = await signIn('accountant@sunset.local'); await open(page, '/payroll?tab=runs'); await page.getByRole('heading', { name: 'Pay runs' }).waitFor();
await page.getByLabel('Month', { exact: true }).fill(month); await page.getByRole('button', { name: 'Prepare payroll' }).click(); await page.getByRole('heading', { name: new RegExp(`Payroll for ${month}`) }).waitFor();
const row = (p, n) => p.getByRole('row').filter({ hasText: `${n} ${tag}` });
check('everyone is on the list with their salary', /30,000/.test(await row(page, 'Asma').innerText()) && /60,000/.test(await row(page, 'Celia').innerText()));
await row(page, 'Asma').getByRole('button').click(); const sheet = page.getByRole('dialog');
await sheet.getByLabel('Unpaid days').fill('2'); await sheet.getByLabel('Bonus', { exact: true }).fill('5000'); await sheet.getByLabel('Advance taken back').fill('1000'); await shot(page, 'line'); await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' });
await row(page, 'Asma').getByText('32,000').waitFor(); check('unpaid days, a bonus and an advance change what is paid', true); await shot(page, 'draft');
const link = await page.evaluate(() => window.location.hash.slice(1));
await page.getByRole('button', { name: 'Send for approval' }).click(); await page.getByText('Waiting for approval').first().waitFor(); check('after sending, nothing can be edited', (await page.getByRole('button', { name: /^This month for/ }).count()) === 0 && (await page.getByRole('button', { name: 'Approve' }).count()) === 0);

await new Promise((r) => setTimeout(r, Math.max(0, (s0 + 1) * 30_000 - Date.now() + 1500)));           // a code is accepted once: sign in with the next one
const boss = await signIn('owner@sunset.local', secret);
await open(boss, '/finance?tab=accounts'); await boss.getByRole('button', { name: 'Load the standard hotel chart' }).click(); await boss.getByText('Cash in Hand').first().waitFor();
await open(boss, '/finance?tab=posting'); await boss.getByRole('button', { name: 'Turn on' }).click(); await boss.getByText(/Posting entries dated from/).first().waitFor();
await open(boss, '/inbox'); await boss.getByText(/Payroll to approve/).first().waitFor(); check('the owner finds it in the inbox', true);
await boss.getByRole('main').getByRole('link').filter({ hasText: /Payroll to approve|Open/ }).first().click(); await boss.getByRole('heading', { name: new RegExp(`Payroll for ${month}`) }).waitFor(); check('the inbox opens the pay run', true);
await boss.getByRole('button', { name: 'Send back' }).click(); await boss.getByRole('dialog').getByLabel('Reason').fill('Check the bonus'); await boss.getByRole('dialog').getByRole('button', { name: 'Send back' }).click(); await boss.getByText('Being prepared').waitFor();
await open(page, '/today'); await open(page, link); await page.getByText('Sent back: Check the bonus').waitFor(); check('the accountant sees why it came back', true);
await page.getByRole('button', { name: 'Send for approval' }).click(); await page.getByText('Waiting for approval').first().waitFor();
await open(boss, '/today'); await open(boss, link); await boss.getByRole('button', { name: 'Approve' }).click(); await shot(boss, 'approve'); await boss.getByRole('button', { name: 'Yes, approve' }).click(); await boss.getByText('Approved, to be paid').waitFor(); check('the owner approves it and it is in the ledger', await boss.getByText(/JV-/).first().isVisible());

await open(page, '/today'); await open(page, link); await page.getByRole('button', { name: 'Choose everyone paid by bank' }).click(); await shot(page, 'pick'); await page.getByRole('button', { name: /^Mark \d+ as paid/ }).click();
const pay = page.getByRole('dialog'); const from = pay.getByLabel('Paid from'); await from.locator('option').nth(2).waitFor({ state: 'attached' }); const bankId = await from.locator('option').nth(2).getAttribute('value'); await from.selectOption(bankId); await pay.getByLabel(/^Reference/).fill('TRX-77'); await shot(page, 'pay');
await pay.getByRole('button', { name: 'Save the payment' }).click(); await pay.waitFor({ state: 'detached' }); await row(page, 'Celia').getByText('Paid', { exact: true }).waitFor(); check('the people paid by bank are marked as paid', await row(page, 'Babar').getByText('Paid', { exact: true }).isVisible());
await page.getByRole('button', { name: 'Choose everyone paid in cash' }).click(); await page.getByRole('button', { name: /^Mark \d+ as paid/ }).click(); await pay.getByRole('button', { name: 'Save the payment' }).click(); await pay.waitFor({ state: 'detached' });
await page.getByText('Everyone is paid.').waitFor(); check('once all are paid the run says so', true); await shot(page, 'paid');
const book = JSON.stringify(await api.get(`/v1/books/bank?accountId=${bankId}&from=${month}-01&to=${b1.businessDate}`)); check('the Bank Book has the payment without names', book.includes(`Salaries for ${month}`) && !book.includes('Babar'));
await page.getByRole('button', { name: /^Undo payment CB-/ }).first().click(); await pay.getByLabel('Reason').fill('Not collected'); await pay.getByRole('button', { name: 'Undo the payment' }).click(); await page.getByText('Undone: Not collected').waitFor(); check('an undone payment stays on the list and is owed again', await page.getByText('Approved, to be paid').isVisible());
await page.setViewportSize({ width: 390, height: 800 }); await page.waitForTimeout(400); await shot(page, 'run-phone'); check('the page fits a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
await page.setViewportSize({ width: 1280, height: 900 }); await open(page, '/payroll?tab=runs'); await page.getByRole('cell', { name: month }).first().waitFor(); await shot(page, 'runs');
await browser.close(); if (fail.length) { console.error('\nFAILED:', fail); process.exit(1); } console.log('\nall good');
