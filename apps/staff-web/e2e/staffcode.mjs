// Browser test: a list that is only shown soon after a 6-digit code (the staff list) says so, instead of "Loading" for ever. The owner has no authenticator yet and is taken to set it up; later the
// code is asked for in place, a mistyped one can be typed again without being signed out, and any other failure says so and can be tried again. Also in Urdu, on a phone, and accessibility.
// Run after scripts/reset-dev.sh, with the API started WITHOUT STEP_UP_DISABLED (as in production). Needs DATABASE_URL_ADMIN: it lets the code run out, and takes the authenticator away again at the end.
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { setLang, BASE, PASSWORD } from './lib.mjs';
const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const OWNER = "(SELECT id FROM staff_user WHERE email = 'owner@sunset.local')";
const noApp = () => psql(`DELETE FROM user_recovery_code WHERE user_id = ${OWNER}; DELETE FROM user_mfa_totp WHERE user_id = ${OWNER}; UPDATE staff_user SET mfa_enabled = false WHERE id = ${OWNER}`);
const runOut = () => psql(`UPDATE user_session SET mfa_verified_at = now() - interval '20 minutes', created_at = created_at WHERE user_id = ${OWNER} AND revoked_at IS NULL`);
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const seen = (l, ms = 10000) => l.first().waitFor({ timeout: ms }).then(() => true, () => false);
let last = 0; const code = async (secret) => { let s; while ((s = Math.floor(Date.now() / 30000)) <= last) await new Promise((r) => setTimeout(r, 500)); last = s; return totp(secret, s); };
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }); const page = await ctx.newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
const shot = (n) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/staffcode-${n}.png` }) : null);
const axe = async (n) => { await page.evaluate(AXE); const v = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] }).then((r) => r.violations.map((x) => `${x.id}: ${x.nodes[0].html.slice(0, 120)}`))); check(`accessible: ${n}${v.length ? ` ${v.join(' | ')}` : ''}`, v.length === 0); };
const staff = async () => { await page.goto(`${BASE}/#/today`); await page.reload(); await page.getByRole('navigation').first().waitFor(); await page.evaluate(() => { window.location.hash = '/admin?tab=staff'; }); };
const people = () => page.getByText('hira@sunset.local');

noApp();
try {
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation').first().waitFor({ timeout: 15000 }); await staff();
  check('without an authenticator the screen says that one is needed, not "Loading"', await seen(page.getByText('your account does not have one yet')) && (await page.getByText('Loading…').count()) === 0);
  await shot('setup'); await axe('no authenticator yet');
  await page.getByRole('button', { name: 'Set up the authenticator app' }).click(); const dlg = page.getByRole('dialog').last(); await dlg.getByRole('button', { name: 'Set up' }).click();
  const secret = (await dlg.locator('strong').filter({ hasText: /^[A-Z2-7 ]{16,}$/ }).innerText()).replace(/\s/g, '');
  await dlg.getByLabel(/6-digit code/).fill(await code(secret)); await dlg.getByRole('button', { name: 'Confirm' }).click(); await dlg.getByText(/second factor is on/).waitFor(); await dlg.locator('.sheet-head button').click();
  check('once it is set up the people are listed', await seen(people()));

  runOut(); await staff();
  check('later the code is asked for in place', await seen(page.getByText('Enter it to open the list')) && (await people().count()) === 0);
  await shot('code'); await axe('the code is asked for');
  await page.getByLabel(/6-digit code/).fill('000000'); await page.getByRole('button', { name: 'Verify' }).click();
  check('a mistyped code is said to be wrong, and the person stays signed in on this page', await seen(page.locator('main .error')) && await page.getByLabel(/6-digit code/).isVisible() && (await page.getByLabel(/^Password/).count()) === 0);
  await page.getByLabel(/6-digit code/).fill(await code(secret)); await page.getByRole('button', { name: 'Verify' }).click();
  check('the right code opens the list', await seen(people()));

  await page.route('**/v1/users', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"INTERNAL","detail":"x"}' })); await staff();
  check('a failure on the server says so and offers another try', await seen(page.getByText('This could not be loaded')) && await page.getByRole('button', { name: 'Try again' }).isVisible());
  await page.unroute('**/v1/users'); await page.getByRole('button', { name: 'Try again' }).click(); check('and trying again works', await seen(people()));

  runOut(); await setLang(page, 'ur'); await page.setViewportSize({ width: 390, height: 844 }); await staff();
  check('Urdu on a phone', await seen(page.getByText('فہرست کھولنے کے لیے کوڈ لکھیں')) && await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await shot('ur'); await axe('Urdu on a phone'); await setLang(page, 'en');
} finally { noApp(); await browser.close(); }
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
