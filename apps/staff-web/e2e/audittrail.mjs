// Browser test: the audit trail (Reports) opens for an owner with a second factor, and says clearly why when it cannot, on the page: opening it never pops up a code prompt,
// and nothing from it follows the person to the next screen. Run after scripts/reset-dev.sh (it enrols the owner's second factor).
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { session, BASE } from './lib.mjs';

const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const psql = async (sql) => { const { execFileSync } = await import('node:child_process'); const env = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../../.env', import.meta.url), 'utf8')); return execFileSync('psql', [env.match(/DATABASE_URL_ADMIN=(.*)/)[1], '-Atc', sql]).toString().trim(); };

const owner = await session('owner@sunset.local');
const login = async (page, code) => {
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click();
  if (code) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(code()); await page.locator('form button.primary').click(); }
  await page.getByRole('navigation').first().waitFor({ timeout: 8000 });
};
// 1. no second factor set up yet: the page must say so, not load for ever, and not ask for a code the person cannot give
const p1 = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
p1.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await login(p1); await p1.evaluate(() => { window.location.hash = '/reports?tab=trail'; });
check('the page says an authenticator app is needed instead of loading for ever', await p1.getByText('An authenticator app is needed').first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('opening the screen pops nothing up', (await p1.getByRole('dialog').count()) === 0);
check('it offers to set the app up, or to try again', await p1.getByRole('button', { name: 'Set up the authenticator app' }).isVisible() && await p1.getByRole('button', { name: 'Try again' }).isVisible());
await p1.evaluate(() => { window.location.hash = '/today'; }); await sleep(1000);
check('nothing from the audit trail follows the person to the next screen', (await p1.getByRole('dialog').count()) === 0);
// 2. with a second factor
const { secret } = await owner.post('/v1/auth/mfa/enroll');
const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);
const p2 = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
p2.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await login(p2, () => totp(secret, stepNow())); await p2.evaluate(() => { window.location.hash = '/reports?tab=trail'; });
check('the audit trail lists entries', await p2.locator('li.card strong[dir=ltr]').first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
