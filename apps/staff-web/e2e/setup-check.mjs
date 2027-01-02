// Browser test: the accounts setup check. The accountant opens it from Finance, sees what is missing, puts one thing right from the link and sees it turn to ready; in English, in Urdu and on a phone.
// Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { BASE, mainNav, PASSWORD, session, setLang } from './lib.mjs';

const SHOTS = process.env.SHOTS; const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const api = await session('accountant@sunset.local'); const { branches } = await api.get('/v1/books'); const br = branches[0]; const start = `${br.businessDate.slice(0, 7)}-01`;
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage(); page.setDefaultTimeout(12_000); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('page error'); });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('accountant@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await mainNav(page).waitFor();
const open = async (h) => { await page.evaluate((x) => { window.location.hash = x; }, h); }; const shot = async (n) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}.png`, fullPage: true }); }; const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

await open('/finance?tab=setup'); await page.getByRole('heading', { name: 'Accounts setup check' }).waitFor(); await page.getByRole('status').filter({ hasText: 'ready' }).waitFor(); await shot('su-en');
check('it starts from the first of the hotel’s month', (await page.getByLabel('Start from').inputValue()) === start); check('no text is missing', !/\bsu\.\w/.test(await page.locator('main').innerText())); check('the page fits the screen', await fits());
const card = page.locator('.card').filter({ has: page.getByRole('heading', { name: br.name, exact: true }) }); const line = (n) => card.locator('li').filter({ hasText: n }); const cashbook = line('Opening balance in the Cash Book');
check('the branch has no Cash Book opening yet', /Missing/.test(await cashbook.innerText())); await cashbook.getByRole('link').click(); await page.waitForURL(/tab=cashbook/); await page.getByRole('heading', { name: 'Cash Book', exact: true }).first().waitFor(); await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(500); check('“Open” goes to the Cash Book', true);
await api.put('/v1/books/openings', { book: 'CASH', branchId: br.id, asOf: start, amount: '1000' }).catch((e) => console.log('opening:', e.message)); await page.goBack(); await page.getByRole('button', { name: 'Check again' }).waitFor(); await cashbook.filter({ hasText: 'Ready' }).waitFor(); check('once entered it is ready', /1,000/.test(await cashbook.innerText()));
await page.getByLabel('Show only what needs work').check(); await cashbook.waitFor({ state: 'detached' }); check('only what needs work is left', (await page.locator('.setup-list .badge.clean').count()) === 0); await page.getByLabel('Show only what needs work').uncheck();
await page.getByLabel('Start from').fill('2020-01-01'); await cashbook.filter({ hasText: 'Look at this' }).waitFor(); check('an earlier day: the book starts too late', /after 1 January 2020/.test(await cashbook.innerText())); await page.getByLabel('Start from').fill(start); await cashbook.filter({ hasText: 'Ready' }).waitFor();
await setLang(page, 'ur'); await page.getByRole('heading', { name: 'اکاؤنٹس کی تیاری کی جانچ' }).waitFor(); await page.locator('.setup-list').first().waitFor(); await shot('su-ur'); await setLang(page, 'en'); await page.keyboard.press('Escape');
await page.setViewportSize({ width: 390, height: 800 }); await page.waitForTimeout(400); check('the page fits a phone', await fits()); await shot('su-phone');
await browser.close(); if (fail.length) { console.error('\nFAILED:', fail); process.exit(1); } console.log('\nall good');
