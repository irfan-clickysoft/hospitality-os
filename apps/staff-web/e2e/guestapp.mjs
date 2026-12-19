// Browser test: guest sign-in. From a booking page the guest goes to "all your stays", signs in with a code sent by email, sees bookings at two branches,
// opens one and signs out. Run after scripts/reset-dev.sh, with the API started with MAIL_FROM set and MAIL_DEV_OUTBOX pointing at a file (read here as MAIL_OUTBOX).
import { readFileSync, existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { session, BASE, addDays } from './lib.mjs';
const OUTBOX = process.env.MAIL_OUTBOX;
if (!OUTBOX) { console.log('Set MAIL_OUTBOX to the API\'s MAIL_DEV_OUTBOX file'); process.exit(2); }
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const email = `guest${stamp}@example.com`;
const owner = await session('owner@sunset.local');
const props = (await owner.get('/v1/me/properties')).items;
const blvd = props.find((p) => p.name.endsWith('Boulevard')).id, creek = props.find((p) => p.name.endsWith('Creek')).id;
const g = await owner.post('/v1/guests', { fullName: `Hina Malik ${stamp}`, phone: `0301${stamp}3`, email, nationality: 'PK' });
const bookAt = async (pid, offset) => {
  const bd = (await owner.get(`/v1/properties/${pid}/today`)).businessDate;
  const q = await owner.post(`/v1/properties/${pid}/quotes`, { arrival: addDays(bd, offset), departure: addDays(bd, offset + 2), adults: 2, children: 0, residency: 'RESIDENT' });
  const r = await owner.post(`/v1/properties/${pid}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, { 'idempotency-key': `ga-${stamp}-${offset}` });
  return r;
};
const r1 = await bookAt(blvd, 5), r2 = await bookAt(creek, 20);
const { token } = await owner.get(`/v1/properties/${blvd}/reservations/${r1.id}/guest-link`);
const codeFor = (to) => { if (!existsSync(OUTBOX)) return null; const lines = readFileSync(OUTBOX, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.to === to); return lines.at(-1)?.text.match(/\b(\d{6})\b/)?.[1] ?? null; };

const page = await (await browser.newContext({ viewport: { width: 390, height: 860 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(`${BASE}/#/b/${token}`);
const all = page.getByRole('link', { name: /See all your stays with/ });
check('the booking page offers "all your stays"', await all.waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await all.click();
check('it opens the guest app sign-in', await page.getByRole('heading', { name: 'Sign in' }).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await page.getByLabel('Email address').fill(email);
await page.getByRole('button', { name: 'Send me a code' }).click();
check('the guest is told a code is on its way (address masked)', await page.getByText(/g\*+@example\.com/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await page.waitForTimeout(500);
const code = codeFor(email);
check('a 6-digit code was emailed', !!code);
await page.getByLabel('6-digit code').fill(code ?? '000000');
await page.getByRole('button', { name: 'Sign in' }).click();
check('signed in, the guest is greeted by name', await page.getByText('Hello, Hina').waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
const coming = page.getByRole('region', { name: 'Coming up' });
check('both bookings are listed, at both branches', (await coming.getByText(r1.confirmationNo).count()) === 1 && (await coming.getByText(r2.confirmationNo).count()) === 1
  && (await coming.getByText(/Boulevard/).count()) === 1 && (await coming.getByText(/Creek/).count()) === 1);
check('no sideways scroll on a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await page.screenshot({ path: `${process.env.SHOTS ?? '/tmp'}/guestapp.png`, fullPage: true }).catch(() => {});
await coming.locator('li', { hasText: r2.confirmationNo }).getByRole('button', { name: 'Open' }).click();
check('opening a stay shows its booking page', await page.locator('.gb-ref').filter({ hasText: r2.confirmationNo }).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await page.goBack();
await page.getByRole('button', { name: 'Sign out' }).waitFor({ timeout: 10000 });
await page.getByRole('button', { name: 'Sign out' }).click();
check('signing out goes back to sign-in', await page.getByRole('heading', { name: 'Sign in' }).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
const me = await page.evaluate(async () => (await fetch('/v1/guest-app/me')).status);
check('and the session is really over', me === 401);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
