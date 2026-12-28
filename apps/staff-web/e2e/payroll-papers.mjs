// Browser test: what payroll hands out. After the owner approves, the accountant opens the payslips and prints them, downloads the bank list, and reads the report in English and in Urdu.
// Run after scripts/reset-dev.sh: it enrols the second factor of the owner and the accountant.
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { BASE, mainNav, PASSWORD, session, setLang } from './lib.mjs';

const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const SHOTS = process.env.SHOTS; const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const enrol = async (s) => { const { secret } = await s.post('/v1/auth/mfa/enroll'); await s.post('/v1/auth/mfa/confirm', { code: totp(secret, stepNow() - 1) }); return secret; };       // the step before, so the sign-in just after can use this one

const api = await session('accountant@sunset.local'); const owner = await session('owner@sunset.local'); const { branches } = await api.get('/v1/books'); const month = branches[0].businessDate.slice(0, 7); const tag = Date.now().toString().slice(-5);
const staff = [['Farah', 0, 'CASH', '32000'], ['Ghulam', 0, 'BANK', '45000'], ['Hina', 1, 'BANK', '60000']]; const ids = {};
for (const [n, b, payMethod, salary] of staff) ids[n] = (await api.post('/v1/payroll/employees', { fullName: `${n} ${tag}`, jobTitle: 'Housekeeper', branchId: branches[b].id, joinedOn: '2026-01-01', payMethod, salary, ...(payMethod === 'BANK' ? { bankName: 'HBL', accountTitle: n, accountNumber: '00123456789012345' } : {}) })).id;
await api.post('/v1/payroll/advances', { employeeId: ids.Farah, amount: '9000', date: branches[0].businessDate, monthly: '3000' });
const { id } = await api.post('/v1/payroll/runs', { month }); const l = (await api.get(`/v1/payroll/runs/${id}`)).lines.find((x) => x.name.startsWith('Farah'));
await api.put(`/v1/payroll/runs/${id}/lines/${l.id}`, { unpaidDays: 2, overtime: '1500', bonus: '1000', salesBonus: '500', advance: '3000', tax: '200', note: null }); await api.post(`/v1/payroll/runs/${id}/submit`); await enrol(owner); await owner.post(`/v1/payroll/runs/${id}/decide`, { approve: true });

const secret = await enrol(api); const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 }, acceptDownloads: true })).newPage(); page.setDefaultTimeout(12_000); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('accountant@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click(); await mainNav(page).waitFor();
const open = async (h) => { await page.evaluate((x) => { window.location.hash = x; }, h); }; const shot = async (n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true }); }; const row = (n) => page.getByRole('row').filter({ hasText: `${n} ${tag}` });

await open(`/payroll?tab=runs&run=${id}`); await row('Farah').waitFor(); await shot('s4-run'); const got = page.waitForEvent('download'); await page.getByRole('button', { name: /^Bank list for Excel \(2\)/ }).click(); const file = await got;
check('the bank list is an Excel file', /^bank-list-PR-\d+-.*\.xlsx$/.test(file.suggestedFilename())); if (SHOTS) await file.saveAs(`${SHOTS}/bank.xlsx`);
await page.getByRole('button', { name: `Payslip of Farah ${tag}` }).click(); const slip = page.getByRole('article'); await slip.waitFor(); const text = await slip.innerText();
check('one person’s payslip, in both languages', (await slip.count()) === 1 && text.includes('Salary for this month') && text.includes('اس مہینے کی تنخواہ') && text.includes('6,000')); await shot('s4-slip');
await page.getByRole('button', { name: 'Back to the pay run' }).click(); await page.getByRole('button', { name: 'Payslips for everyone' }).click(); await slip.first().waitFor(); check('a payslip for each person', (await slip.count()) >= 3);
await page.emulateMedia({ media: 'print' }); check('only the payslips are printed', !(await page.getByRole('button', { name: 'Print or save as PDF' }).isVisible()) && !(await mainNav(page).isVisible().catch(() => false)) && !(await page.getByText('Help with this screen').isVisible()) && (await slip.first().isVisible())); if (SHOTS) await page.pdf({ path: `${SHOTS}/slips.pdf`, preferCSSPageSize: true }); await page.emulateMedia({ media: 'screen' });

await open('/payroll?tab=reports'); await row('Farah').waitFor(); check('the report has the total cost of a person', /32,867/.test(await row('Farah').innerText())); await shot('s4-report'); check('the report fits the screen', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)); await page.emulateMedia({ media: 'print' }); check('the report prints without the menus', !(await page.getByRole('button', { name: 'Download for Excel' }).isVisible()) && !(await page.getByRole('tablist').first().isVisible().catch(() => false)) && (await row('Farah').isVisible())); if (SHOTS) await page.pdf({ path: `${SHOTS}/report.pdf`, preferCSSPageSize: true }); await page.emulateMedia({ media: 'screen' });
const two = page.waitForEvent('download'); await page.getByRole('button', { name: 'Download for Excel' }).click(); const rep = await two; check('the report downloads for Excel', /^payroll-.*\.xlsx$/.test(rep.suggestedFilename())); if (SHOTS) await rep.saveAs(`${SHOTS}/report.xlsx`);
await setLang(page, 'ur'); await page.getByRole('heading', { name: 'رپورٹیں' }).waitFor(); await shot('s4-report-ur'); await setLang(page, 'en'); await page.keyboard.press('Escape');
await page.setViewportSize({ width: 390, height: 800 }); const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1); await page.waitForTimeout(400); check('the report fits a phone', await fits());
await open(`/payroll?tab=runs&run=${id}`); await page.getByRole('button', { name: `Payslip of Farah ${tag}` }).click(); await slip.waitFor(); await shot('s4-phone'); check('a payslip fits a phone', await fits());
await browser.close(); if (fail.length) { console.error('\nFAILED:', fail); process.exit(1); } console.log('\nall good');
