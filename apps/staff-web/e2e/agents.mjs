// Browser test: Finance → Commission agents. The owner adds one agent paid a percentage and one paid per booking; a booking takes an agent and changes it; the list shows in Urdu.
// Run after scripts/reset-dev.sh: it enrols the owner's second factor.
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { session, book, BASE } from './lib.mjs';

const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shot = async (page, name) => { if (process.env.SHOTS) { mkdirSync(process.env.SHOTS, { recursive: true }); await page.screenshot({ path: `${process.env.SHOTS}/${name}.png`, fullPage: true }); } };

const owner = await session('owner@sunset.local');
const { secret } = await owner.post('/v1/auth/mfa/enroll'); const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);                       // a code is accepted once: sign in with the next one
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 })).newPage(); page.setDefaultTimeout(15000);
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase'); await page.locator('form button.primary').click();
await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor();

await go('/finance?tab=agents'); await page.getByRole('heading', { name: 'Commission agents' }).waitFor(); check('the Commission agents tab opens', true);
const form = page.locator('form.card'); const add = async (name, phone, kind, value) => {
  await form.getByLabel('Name', { exact: true }).fill(name); await form.getByLabel(/^Phone/).fill(phone); await form.getByLabel('How they are paid').selectOption(kind); await form.getByRole('textbox', { name: kind === 'PERCENT' ? 'Percentage (%)' : 'Amount' }).fill(value);
  await form.getByRole('button', { name: 'Add an agent' }).click(); await page.getByRole('row').filter({ hasText: name }).waitFor();
};
await add('Ali Khan', '0300 1112223', 'PERCENT', '10'); await add('Bilal Travels', '0321 4445556', 'PER_BOOKING', '2000');
check('a percentage shows', await page.getByText('10% of the room charge').isVisible()); check('a fixed amount shows', await page.getByText('PKR 2,000.00 per booking').isVisible());
await page.getByRole('button', { name: 'Change Bilal Travels' }).click(); await page.getByRole('dialog').getByLabel('How they are paid').selectOption('PER_NIGHT'); await page.getByRole('dialog').getByRole('textbox', { name: 'Amount' }).fill('500'); await page.getByRole('dialog').getByRole('button', { name: 'Save' }).click();
await page.getByText('PKR 500.00 per room per night').waitFor(); check('terms can be changed', true); await shot(page, 'agents-en');

const props = (await owner.get('/v1/properties')).items; const pid = (await page.evaluate(() => Object.values(localStorage).find((v) => /^"?[0-9a-f-]{36}"?$/.test(v))))?.replaceAll('"', '') ?? props[0].id; const p = props.find((x) => x.id === pid) ?? props[0];
const b = await book(owner, p.id, { name: `Agent Guest ${Date.now() % 10000}`, arrival: String(p.businessDate).slice(0, 10), type: process.env.E2E_ROOM_TYPE ?? 'EXE' });
await go(`/reservations/${b.id}`); const pick = page.getByLabel('Commission agent', { exact: true }); await pick.waitFor();
await pick.selectOption({ label: 'Ali Khan (0300 1112223)' }); await page.waitForTimeout(1500);
check('the booking takes the agent', (await owner.get(`/v1/properties/${p.id}/reservations/${b.id}`)).agent?.name === 'Ali Khan'); await shot(page, 'booking');
await go('/reservations?tab=bookings'); await page.getByRole('button', { name: 'New booking' }).first().click(); await page.getByLabel(/Brought by an agent/).waitFor(); check('a new booking asks for the agent', true);
await page.getByLabel(/Brought by an agent/).selectOption({ index: 1 }); await page.waitForTimeout(300); await shot(page, 'new-booking');
await page.locator('label').filter({ hasText: /^Booked via/ }).locator('select').selectOption('OTA_AGODA'); check('an online travel agency booking does not', await page.getByLabel(/Brought by an agent/).count() === 0);
await page.keyboard.press('Escape');
await go('/finance?tab=agents'); await page.getByRole('row').filter({ hasText: 'Ali Khan' }).getByRole('link', { name: 'See and pay' }).click(); await page.getByRole('heading', { name: 'OTA and agent commission' }).waitFor();
check('See and pay opens that agent', (await page.getByLabel('Commission agent').last().locator('option:checked').innerText()) === 'Ali Khan'); await shot(page, 'commission');
await owner.post('/v1/auth/locale', { locale: 'ur' }); await page.evaluate(() => localStorage.setItem('hos.locale', 'ur'));
await page.reload();
await go('/finance?tab=agents'); const urdu = await page.getByRole('heading', { name: 'کمیشن ایجنٹ' }).waitFor().then(() => true).catch(() => false); check('the list reads in Urdu', urdu); await shot(page, 'agents-ur');
await browser.close(); if (fail.length) { console.log('FAILED', fail); process.exit(1); } console.log('ALL PASS');
