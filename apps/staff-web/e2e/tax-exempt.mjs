// Browser test, Phase 2 D1 slice 4: on the Rates page the owner says a plan's prices include tax (and switches it back); on a booking's bill tab the
// owner records a guest's tax exemption certificate, asked again for the second factor, and removes a wrong one with a reason; the desk sees the
// certificate but cannot record one; the block reads in Urdu. The owner is given a second factor for the run, taken away at the end; the booking is cancelled.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { BASE, PASSWORD, session, book } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-5);
const bar = (await mgr.get(`${base}/rate-plans`)).items.find((p) => p.kind === 'BASE' && p.status === 'ACTIVE');
const wasIncl = !!bar.pricesIncludeTax;
const b = await book(mgr, pid, { name: `Exempt Guest ${tag}`, phone: `0336${String(Date.now()).slice(-7)}`, arrival: bd, nights: 2 });
const owner = await session('owner@sunset.local');
await owner.post('/v1/auth/locale', { locale: 'en' });
const { secret } = await owner.post('/v1/auth/mfa/enroll');
const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const signIn = async (email, secret) => {
    const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    if (secret) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click(); }
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
  const page = await signIn('owner@sunset.local', secret);

  // 1. the Rates page: the base plan says whether its prices include tax
  await go(page, '/admin?tab=rates');
  const incl = page.getByLabel('Prices include tax');
  await incl.waitFor({ timeout: 15000 });
  if (await incl.isChecked()) { await incl.click(); await page.waitForTimeout(800); }
  await incl.click();
  await page.waitForTimeout(1200);
  check('the plan is saved as priced with tax included', (await mgr.get(`${base}/rate-plans/${bar.id}`)).pricesIncludeTax === true);
  check('the switch explains what it does', await page.getByText(/A quote then shows each night as its amount before tax/).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1t-1-rates.png`, fullPage: false });
  await page.getByLabel('Prices include tax').click(); await page.waitForTimeout(1200);
  check('and switched back', (await mgr.get(`${base}/rate-plans/${bar.id}`)).pricesIncludeTax === false);

  // 2. the bill tab: a certificate recorded, asked again for the second factor
  await go(page, `/reservations/${b.id}?line=${b.line}&tab=bill`);
  const card = page.getByRole('region', { name: 'Tax exemption' });
  await card.waitFor({ timeout: 15000 });
  check('the block says no certificate is recorded', await card.getByText('No certificate is recorded.').isVisible());
  const codes = (await mgr.get(`${base}/reservations/${b.id}/tax-exemptions`)).codes;
  await card.getByLabel('Certificate number').fill(`EX-${tag}`);
  await card.getByLabel('Issued by').fill('Sindh Revenue Board');
  if (codes.length) await card.getByLabel(codes[0], { exact: true }).check();
  await card.getByRole('button', { name: 'Record certificate' }).click();
  const code = page.getByLabel('Enter your 6-digit code');
  if (await code.isVisible({ timeout: 4000 }).catch(() => false)) { await code.fill(totp(secret, stepNow())); await page.getByRole('dialog').getByRole('button').filter({ hasText: /Confirm|Continue|Verify/ }).first().click(); }
  await card.getByText(/Recorded\. The taxes it covers are no longer charged/).waitFor({ timeout: 10000 });
  const items = (await mgr.get(`${base}/reservations/${b.id}/tax-exemptions`)).items;
  check('the certificate is recorded for every night of the stay', items.length === 1 && items[0].certificateNo === `EX-${tag}` && items[0].validFrom === bd && (codes.length ? items[0].covers[0] === codes[0] : true));
  check('it shows on the booking', await card.getByRole('listitem', { name: `EX-${tag}` }).isVisible());
  if (shots) await card.screenshot({ path: `${shots}/d1t-2-certificate.png` });

  // 3. a wrong one is removed, with a reason
  await card.getByText('Record certificate').first().click().catch(() => {});
  await card.getByLabel('Certificate number').fill(`WRONG-${tag}`); await card.getByLabel('Issued by').fill('Nobody');
  await card.getByRole('button', { name: 'Record certificate' }).click();
  await card.getByRole('listitem', { name: `WRONG-${tag}` }).waitFor({ timeout: 10000 });
  await card.getByRole('button', { name: `Remove certificate WRONG-${tag}` }).click();
  await card.getByLabel('Why is it removed?').fill('Recorded by mistake');
  await card.getByRole('button', { name: 'Remove it' }).click();
  await page.waitForTimeout(1200);
  const after = (await mgr.get(`${base}/reservations/${b.id}/tax-exemptions`)).items;
  check('the wrong certificate is removed and kept on record', after.find((x) => x.certificateNo === `WRONG-${tag}`)?.removedAt != null && after.find((x) => x.certificateNo === `EX-${tag}`)?.removedAt == null);

  // 4. the desk sees it, cannot record one
  const desk = await signIn('hira@sunset.local');
  await go(desk, `/reservations/${b.id}?line=${b.line}&tab=bill`);
  const dcard = desk.getByRole('region', { name: 'Tax exemption' });
  await dcard.waitFor({ timeout: 15000 });
  check('the desk sees the certificate', await dcard.getByRole('listitem', { name: `EX-${tag}` }).isVisible());
  check('the desk has no form to record one', (await dcard.getByRole('button', { name: 'Record certificate' }).count()) === 0);

  // 5. phone width and Urdu
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  check('no sideways scroll on a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  if (shots) await page.screenshot({ path: `${shots}/d1t-3-phone.png`, fullPage: false });
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.getByRole('button', { name: 'Your profile' }).click(); await page.getByRole('button', { name: 'اردو' }).click();
  await page.getByRole('heading', { name: 'ٹیکس استثنا' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('the block has its Urdu title', await page.getByRole('heading', { name: 'ٹیکس استثنا' }).isVisible());
  if (shots) await page.getByRole('region', { name: 'ٹیکس استثنا' }).screenshot({ path: `${shots}/d1t-4-urdu.png` }).catch(() => {});
  check('the page reads right to left', await page.evaluate(() => document.documentElement.dir === 'rtl'));
  await page.getByRole('button', { name: 'آپ کی پروفائل' }).click().catch(() => {}); await page.getByRole('button', { name: 'English' }).click().catch(() => {});
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); } finally {
  await browser.close();
  await owner.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local')`);
  const now = await mgr.get(`${base}/rate-plans/${bar.id}`).catch(() => null);
  if (now && now.pricesIncludeTax !== wasIncl) await mgr.patch(`${base}/rate-plans/${bar.id}`, { pricesIncludeTax: wasIncl, version: now.version }).catch((e) => console.log('plan', e.code));
  await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch((e) => console.log('cancel', e.code, e.message));
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
