// Browser test, Phase 2 D2 slice 3: on a company's sheet the accountant gives a credit note on a bill (numbered, printable) and asks for a write-off
// above the amount one person may apply alone; the manager approves it from the Companies page; the accountant sends a payment reminder by hand and
// sees it on the company's history, and changes the receivables settings; phone width and Urdu. The accountant and the manager are given a second
// factor for the run, taken away at the end; the settings are put back, the booking cancelled and the company archived.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { BASE, PASSWORD, session } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const USERS = ['accountant@sunset.local', 'manager@sunset.local'];
const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);
const NAME = `Adjust Traders ${tag}`;
const EMAIL = `accounts${tag}@example.test`;
const tenant = psql("SELECT tenant_id FROM staff_user WHERE email = 'manager@sunset.local' LIMIT 1");
const hadPolicy = psql(`SELECT count(*) FROM ar_policy WHERE tenant_id = '${tenant}'`) !== '0';
process.on('exit', () => {                                                                   // whatever happens: the second factors go, the settings are put back
  for (const email of USERS) psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${email}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${email}')`);
  psql(hadPolicy ? `UPDATE ar_policy SET adjust_alone_up_to_minor = 500000, reminders_on = false WHERE tenant_id = '${tenant}'` : `DELETE FROM ar_policy WHERE tenant_id = '${tenant}'`);
});
// a second factor for the two people, for this run only (confirming it also verifies the manager's session here, to give the company credit)
const accS = await session('accountant@sunset.local');
const secrets = { 'accountant@sunset.local': (await accS.post('/v1/auth/mfa/enroll')).secret, 'manager@sunset.local': (await mgr.post('/v1/auth/mfa/enroll')).secret };
const s0 = stepNow();
await accS.post('/v1/auth/mfa/confirm', { code: totp(secrets['accountant@sunset.local'], s0) });
await mgr.post('/v1/auth/mfa/confirm', { code: totp(secrets['manager@sunset.local'], s0) });
const co = await mgr.post('/v1/companies', { name: NAME, contactEmail: EMAIL, termsDays: 15, creditLimit: '50000' });
const g = await mgr.post('/v1/guests', { fullName: `Adjust Guest ${tag}`, phone: `0309${tag}1`, nationality: 'PK' });
const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: new Date(Date.parse(bd) + 86400000).toISOString().slice(0, 10), adults: 1, children: 0, residency: 'RESIDENT', companyId: co.id });
const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'CORPORATE', lines: [{ quoteToken: q.options[0].quoteToken }] }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const main = (await mgr.get(`${base}/reservations/${r.id}/windows`)).windows[0];          // opens the bill
await mgr.post(`${base}/folios/${main.id}/charges`, { txnCode: 'FNB', amount: '4000', description: 'Conference lunch' });
const billed = (await mgr.post(`${base}/reservations/${r.id}/bill-to-company`, {}, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` })).item;
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let cur = null;
try {
  const signIn = async (email) => {
    const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); cur = page;
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secrets[email], stepNow())); await page.locator('form button.primary').click();
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const stepUp = async (page) => { const c = page.getByRole('dialog').getByLabel('Enter your 6-digit code'); if (await c.isVisible({ timeout: 1500 }).catch(() => false)) { await c.fill(totp(secrets[USERS[0]], stepNow())); await page.getByRole('dialog').getByRole('button').filter({ hasText: /Confirm|Continue|Verify/ }).first().click(); } };
  const openCompany = async (page) => {
    await page.evaluate(() => { window.location.hash = '/reservations?tab=companies'; });
    await page.getByLabel('Search companies').fill(NAME);
    await page.getByRole('button', { name: new RegExp(NAME) }).click();
    await page.getByRole('region', { name: 'Write-offs and credit notes' }).waitFor({ timeout: 10000 });
  };

  // 1. the accountant sets how much one person may apply alone, and switches reminders on
  const acc = await signIn('accountant@sunset.local');
  await acc.evaluate(() => { window.location.hash = '/reservations?tab=companies'; });
  const set = acc.getByRole('region', { name: 'Receivables settings' });
  await set.waitFor({ timeout: 10000 });
  await set.getByLabel('One person may write off or credit up to').fill('1000');
  await set.getByLabel('Send payment reminders automatically').check();
  await set.getByRole('button', { name: 'Save' }).click(); await stepUp(acc);
  await set.getByText('Saved.').waitFor({ timeout: 10000 });
  const pol = await mgr.get('/v1/ar/policy'); const rs = await mgr.get('/v1/ar/reminders/settings');
  check('the amount one person may apply alone is saved', pol.adjustAloneUpTo.amount === '1000.00');
  check('automatic reminders are switched on', rs.remindersOn === true);
  if (shots) await set.screenshot({ path: `${shots}/d2c-1-settings.png` });

  // 2. a credit note within the amount: applied at once, numbered, printable
  await openCompany(acc);
  await acc.getByRole('button', { name: `Write off or credit ${billed.confirmationNo ?? r.confirmationNo}` }).click();
  const form = acc.getByRole('group', { name: `Write off or credit ${billed.confirmationNo ?? r.confirmationNo}` });
  check('the form starts with what is open', (await form.getByLabel('Amount').inputValue()) === '4000.00');
  await form.getByLabel('What to do').selectOption('CREDIT_NOTE');
  await form.getByLabel('Amount').fill('1000');
  await form.getByLabel('Reason').fill('Lunch served late');
  await form.getByRole('button', { name: 'Apply' }).click(); await stepUp(acc);
  await acc.getByText('Applied.').waitFor({ timeout: 10000 });
  let list = await mgr.get(`/v1/ar/adjustments?companyId=${co.id}`);
  const cn = list.items.find((x) => x.kind === 'CREDIT_NOTE');
  check('the credit note is applied and numbered', cn?.status === 'APPLIED' && /-CN\d{6}$/.test(cn.docNo ?? ''));
  const region = acc.getByRole('region', { name: 'Write-offs and credit notes' });
  check('it is listed on the company with its number', await region.getByRole('listitem', { name: `Credit note ${cn?.docNo}` }).isVisible());
  check('it can be printed', (await region.getByRole('link', { name: `Print ${cn?.docNo}` }).getAttribute('href')) === `/v1/ar/adjustments/${cn?.id}/print`);
  check('what the company owes is lower', (await mgr.get(`/v1/companies/${co.id}`)).owed.amount === '3000.00');

  // 3. a write-off above the amount waits for a second person
  await acc.getByRole('button', { name: `Write off or credit ${billed.confirmationNo ?? r.confirmationNo}` }).click();
  check('the form now starts with what is left', (await form.getByLabel('Amount').inputValue()) === '3000.00');
  await form.getByLabel('What to do').selectOption('WRITE_OFF');
  await form.getByLabel('Reason').fill('Company has closed its office');
  await form.getByRole('button', { name: 'Apply' }).click(); await stepUp(acc);
  await acc.getByText(/sent to a second person to approve/).waitFor({ timeout: 10000 });
  const wo = region.getByRole('listitem').filter({ hasText: 'Company has closed its office' });
  check('the write-off waits for approval', await wo.first().getByText('Waiting for approval', { exact: true }).isVisible());
  check('the accountant cannot approve their own', (await region.getByRole('button', { name: 'Approve' }).count()) === 0);
  if (shots) await acc.getByRole('dialog').first().screenshot({ path: `${shots}/d2c-2-sheet.png` }).catch(async () => acc.screenshot({ path: `${shots}/d2c-2-sheet.png` }));

  // 4. a payment reminder by hand, on the company's history
  const rem = acc.getByRole('region', { name: 'Payment reminders' });
  await rem.getByRole('button', { name: 'Send a reminder now' }).click();
  await rem.getByText(`Reminder sent to ${EMAIL}.`).waitFor({ timeout: 10000 });
  check('the reminder is on the history', await rem.getByText(`Sent to ${EMAIL}`).isVisible());
  if (shots) await rem.screenshot({ path: `${shots}/d2c-3-reminders.png` });

  // 5. the manager approves the write-off from the Companies page
  const man = await signIn('manager@sunset.local');
  await man.evaluate(() => { window.location.hash = '/reservations?tab=companies'; });
  const wait = man.getByRole('region', { name: 'Write-offs and credit notes waiting for a second person' });
  await wait.waitFor({ timeout: 10000 });
  const row = wait.getByRole('listitem').filter({ hasText: NAME });
  await row.getByRole('button', { name: 'Approve' }).click();
  const c2 = man.getByRole('dialog').getByLabel('Enter your 6-digit code');
  if (await c2.isVisible({ timeout: 1500 }).catch(() => false)) { await c2.fill(totp(secrets['manager@sunset.local'], stepNow())); await man.getByRole('dialog').getByRole('button').filter({ hasText: /Confirm|Continue|Verify/ }).first().click(); }
  await row.waitFor({ state: 'detached', timeout: 10000 });
  list = await mgr.get(`/v1/ar/adjustments?companyId=${co.id}`);
  check('the write-off is approved by the manager', list.items.find((x) => x.kind === 'WRITE_OFF')?.status === 'APPLIED');
  check('the company owes nothing now', (await mgr.get(`/v1/companies/${co.id}`)).owed.amount === '0.00');

  // 6. phone width and Urdu, on the company's sheet
  await openCompany(man);
  await man.setViewportSize({ width: 390, height: 844 });
  await man.waitForTimeout(400);
  check('no sideways scroll on a phone', await man.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  if (shots) await man.screenshot({ path: `${shots}/d2c-4-phone.png`, fullPage: false });
  await man.setViewportSize({ width: 1366, height: 1000 });
  await man.keyboard.press('Escape');
  await man.getByRole('button', { name: 'Your profile' }).click(); await man.getByRole('button', { name: 'اردو' }).click();
  await man.evaluate(() => { window.location.hash = '/reservations?tab=companies'; });
  await man.getByRole('searchbox').fill(NAME);
  await man.getByRole('button', { name: new RegExp(NAME) }).click();
  const ur = man.getByRole('region', { name: 'رائٹ آف اور کریڈٹ نوٹ' });
  await ur.waitFor({ timeout: 10000 }).catch(() => {});
  check('the adjustments read in Urdu', await ur.getByText('کریڈٹ نوٹ', { exact: false }).first().isVisible());
  check('the reminders read in Urdu', await man.getByRole('region', { name: 'ادائیگی کی یاد دہانیاں' }).isVisible());
  check('the page reads right to left', await man.evaluate(() => document.documentElement.dir === 'rtl'));
  if (shots) await ur.screenshot({ path: `${shots}/d2c-5-urdu.png` }).catch(() => {});
  await man.keyboard.press('Escape');
  await man.getByRole('button', { name: 'آپ کی پروفائل' }).click().catch(() => {}); await man.getByRole('button', { name: 'English' }).click().catch(() => {});
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/d2c-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  await mgr.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  // every test company of this script (this run's, and any an earlier failed run left): what is still open written off, its bookings cancelled, archived
  psql(`UPDATE ar_policy SET adjust_alone_up_to_minor = 100000000 WHERE tenant_id = '${tenant}'`);
  for (const c of (await mgr.get(`/v1/companies?q=${encodeURIComponent('Adjust Traders')}`)).items.filter((x) => x.status !== 'ARCHIVED' && x.name.startsWith('Adjust Traders '))) {
    for (const x of (await mgr.get(`/v1/ar/adjustments?companyId=${c.id}&status=PENDING`)).items) await mgr.post(`/v1/ar/adjustments/${x.id}/decide`, { approve: false, note: 'Browser test clean-up' }).catch((e) => console.log('turn down', e.code, e.message));
    for (const it of (await mgr.get(`/v1/companies/${c.id}/items?open=true`)).items) await mgr.post(`/v1/ar/items/${it.id}/adjustments`, { kind: 'WRITE_OFF', amount: it.open.amount, reason: 'Browser test clean-up' }).catch((e) => console.log('write off', e.code, e.message));
    for (const id of psql(`SELECT id FROM reservation WHERE company_id = '${c.id}' AND status NOT IN ('CANCELLED')`).split('\n').filter(Boolean)) await mgr.post(`${base}/reservations/${id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch((e) => console.log('cancel', e.code, e.message));
    await mgr.put(`/v1/companies/${c.id}/status`, { status: 'ARCHIVED', reason: 'Browser test company' }).catch((e) => console.log('archive', e.code, e.message));
  }
}
console.log(fail.length ? `${fail.length} FAILED` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
