// Browser test: the audit trail (Reports) opens for an owner with a second factor, and says clearly why when it cannot. With no authenticator app, the code is asked
// for on the page, setting the app up is offered (there and for a sensitive action elsewhere), and the prompt never follows the person to another screen.
// Once the app is set up from the prompt, a later check asks for its code. Run after scripts/reset-dev.sh; the owner's app is taken away again when it ends.
import { chromium } from 'playwright';
import { BASE, removeAuthenticator, nextCode, adminSql } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
process.on('exit', () => removeAuthenticator('owner@sunset.local'));   // however the test ends: later tests sign the owner in without a code
const login = async (page, code) => {
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click();
  if (code) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(await code()); await page.locator('form button.primary').click(); }
  await page.getByRole('navigation').first().waitFor({ timeout: 8000 });
};
// 1. no second factor set up yet: the page must say so, not load for ever
const p1 = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
p1.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await login(p1); await p1.evaluate(() => { window.location.hash = '/reports?tab=trail'; });
const go = async (hash) => { await p1.evaluate((h) => { window.location.hash = h; }, hash); await p1.waitForTimeout(600); };
const seen = (l) => l.first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
check('the page asks for the code instead of loading for ever', await seen(p1.getByRole('heading', { name: 'Confirm it is you' })));
check('on the page itself, not in a sheet over it', await p1.getByRole('dialog').count() === 0);
check('with no authenticator app it offers to set one up, and to try again', await p1.getByRole('button', { name: 'Set up the authenticator app' }).isVisible() && await p1.getByRole('button', { name: 'Try again' }).isVisible());
// a sensitive action elsewhere (the foreign-guest register needs a fresh code): the prompt offers the app, not a code box nobody can fill
const download = async () => { await go('/reports?tab=downloads'); await p1.locator('li', { hasText: 'Foreign-guest register' }).getByRole('button', { name: 'Download' }).click(); };
const prompt = p1.getByRole('dialog', { name: 'Confirm it is you' });
await download();
check('a sensitive action offers to set up the app', await seen(prompt.getByRole('button', { name: 'Set up the authenticator app' })));
check('not a box for a code they do not have', await prompt.getByLabel('Enter your 6-digit code').count() === 0);
await go('/today');
check('leaving the screen takes the prompt with it', await p1.getByRole('dialog').count() === 0);
await download(); await prompt.getByRole('button', { name: 'Set up the authenticator app' }).click();
const acct = p1.getByRole('dialog').filter({ hasText: 'Second factor (verification code)' });
check('setting it up opens the account panel', await seen(acct) && await acct.getByRole('button', { name: 'Set up', exact: true }).isVisible());
// set the app up there: confirming it counts as the fresh check, so the download then goes ahead without asking again
await acct.getByRole('button', { name: 'Set up', exact: true }).click();
const secret = (await acct.locator('strong').filter({ hasText: /^[A-Z2-7 ]{16,}$/ }).first().innerText()).replace(/\s+/g, '');
await acct.getByLabel('Enter your 6-digit code').fill(await nextCode(secret)); await acct.getByRole('button', { name: 'Confirm', exact: true }).click();
await acct.getByText('Keep these recovery codes', { exact: false }).waitFor();
const downloaded = p1.waitForEvent('download', { timeout: 10000 }).then(() => true).catch(() => false);
await acct.getByRole('button', { name: 'Close' }).last().click();
check('once the app is set up, the download goes ahead', await downloaded);
// the check runs out (simulated: the last code 20 minutes ago): the prompt now asks for the code, it does not offer to set the app up again
adminSql(`UPDATE user_session SET mfa_verified_at = now() - interval '20 minutes' WHERE revoked_at IS NULL AND user_id = (SELECT id FROM staff_user WHERE email = 'owner@sunset.local')`);
await download();
check('a later check asks for the code from the new app', await seen(prompt.getByLabel('Enter your 6-digit code')) && await prompt.getByRole('button', { name: 'Set up the authenticator app' }).count() === 0);
const code = await nextCode(secret);   // may wait for the next 30-second step: each code is accepted once
const again = p1.waitForEvent('download', { timeout: 10000 }).then(() => true).catch(() => false);
await prompt.getByLabel('Enter your 6-digit code').fill(code); await prompt.getByRole('button', { name: 'Verify' }).click();
check('and after the code the download goes ahead', await again);
// 2. with a second factor (the one set up above), signing in with its code
const p2 = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
p2.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await login(p2, () => nextCode(secret)); await p2.evaluate(() => { window.location.hash = '/reports?tab=trail'; });
check('the audit trail lists entries', await p2.locator('li.card strong[dir=ltr]').first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
