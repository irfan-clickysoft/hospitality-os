// Browser test: a guest who paid for the whole stay leaves a day early (an emergency). The check-out page must show the night not stayed as the guest's credit,
// not "paid in full": the front desk is offered to ask finance for it, and someone who may refund (here the owner) refunds exactly the credit from the same page and checks the guest out.
// It moves Boulevard's business day forward one day to make the guest "early", gives the owner a second factor to sign in with, and undoes both at the end.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { session, book, cnic, BASE, PASSWORD, addDays } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;

const rooms = (await mgr.get(`${P}/rooms`)).items;
let b = null;
for (const type of ['DLX', 'STD', 'EXE', 'FAM', 'STE']) { b = await book(mgr, pid, { name: `Early Guest ${stamp}`, phone: `0300${stamp}8`, arrival: bd, nights: 2, type }).catch(() => null); if (b) break; }
if (!b) throw new Error('no room free for two nights: reset the local demo');
const rt = (await mgr.get(`${P}/reservations/${b.id}`)).lines[0];
const rtId = rt.roomTypeId ?? rt.roomType?.id;
let room = null;
for (const r of rooms.filter((x) => x.roomTypeId === rtId)) {                       // the first room of the booked type that is free today
  await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
  try { await mgr.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: `Early Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + 11), nationality: 'PK' }] }); room = r; break; } catch { /* taken: try the next */ }
}
if (!room) throw new Error('no free room of the booked type: reset the local demo');
await mgr.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk' }).catch(() => undefined);   // the manager's own drawer, for the cash in and the cash refund
const total = (await mgr.get(`${P}/reservations/${b.id}/folio`)).projection.balanceAtEndOfStay;
await mgr.post(`${P}/reservations/${b.id}/payments`, { kind: 'PAYMENT', method: 'CASH', amount: total.amount }, { 'idempotency-key': `ec-${stamp}` });

const tomorrow = addDays(bd, 1);
psql(`UPDATE property SET business_date = '${tomorrow}' WHERE id = '${pid}'`);
try {
  const f = await mgr.get(`${P}/reservations/${b.id}/folio`);
  const credit = f.projection.balanceLeavingToday.amount.replace('-', '');
  check(`leaving on ${tomorrow}, a day early, the guest has a credit of the one night not stayed (${credit} of ${total.amount})`, Number(credit) > 0 && Math.abs(Number(credit) * 2 - Number(total.amount)) < 1);
  const shown = Number(credit).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

  const signIn = async (email, secret) => {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
    await page.locator('form button.primary').click();
    if (secret) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click(); }
    await page.getByRole('navigation').first().waitFor();
    if (secret) { const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {}); }
    await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b.id);
    await page.locator('.head-actions').getByRole('link', { name: /Check out/ }).click();
    await page.getByText(/more than the bill/).waitFor();
    return page;
  };

  // the front desk: sees the credit, is not told the bill is paid in full, and knows a manager refunds it
  const desk = await signIn('hira@sunset.local');
  check('front desk: the page says the guest paid more than the bill', (await desk.getByText(new RegExp(`paid PKR ${shown.replace('.', '\\.')} more than the bill`)).count()) === 1);
  check('front desk: no "paid in full"', (await desk.getByText(/Paid in full/).count()) === 0);
  check('front desk: the nights not stayed are shown as not charged', (await desk.getByText(new RegExp(`Not charged for the nights not stayed: PKR ${shown.replace('.', '\\.')}`)).count()) === 1);
  check('front desk: offered to ask finance to refund it (the desk does not refund by itself)', (await desk.getByRole('button', { name: new RegExp(`Ask finance to refund PKR ${shown.replace('.', '\\.')}`) }).count()) === 1 && (await desk.getByRole('button', { name: /^Refund PKR/ }).count()) === 0);
  check('front desk: check out is not offered yet', (await desk.getByRole('region', { name: 'Check out' }).getByRole('button', { name: 'Check out' }).getAttribute('aria-disabled')) === 'true');
  await desk.screenshot({ path: process.env.SHOT ?? 'early-checkout-desk.png', fullPage: true });

  // the owner (a role that may refund): refunds exactly the credit from the check-out page, then checks the guest out
  const owner = await session('owner@sunset.local');
  const { secret } = await owner.post('/v1/auth/mfa/enroll');
  const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
  await sleep((s0 + 1) * 30_000 - Date.now() + 1500);
  const page = await signIn('owner@sunset.local', secret);
  await owner.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk' }).catch(() => undefined);   // cash is paid out of the refunder's own drawer
  await page.getByRole('button', { name: new RegExp(`Refund PKR ${shown.replace('.', '\\.')}`) }).click();
  const sheet = page.getByRole('dialog');
  check('the refund starts at the credit, not the whole payment', (await sheet.getByLabel(/Amount/).inputValue()) === Number(credit).toFixed(2));
  await sheet.getByLabel(/Reason/).fill('Left early, family emergency: last night refunded');
  await sheet.getByRole('button', { name: /Confirm/ }).click();
  await page.getByText(/Paid in full/).first().waitFor({ timeout: 10000 }).catch(async (e) => { console.log('The refund form says:', (await sheet.innerText().catch(() => '(closed)')).replace(/\s+/g, ' ').slice(0, 400)); throw e; });
  check('after the refund: paid in full', true);
  await page.getByLabel(/Why is the guest leaving early/).fill('Family emergency');
  await page.getByRole('region', { name: 'Check out' }).getByRole('button', { name: 'Check out' }).click();
  await page.getByText(/Checked out at \d\d:\d\d/).waitFor();
  const after = await mgr.get(`${P}/reservations/${b.id}/folio`);
  check('checked out, bill closed at zero, with the refund on it', after.folio.status === 'CLOSED' && after.folio.balance.amount === '0.00' && after.payments.some((p) => p.kind === 'REFUND' && p.amount.amount === Number(credit).toFixed(2)));
  check('no sideways scroll', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
} finally {
  psql(`UPDATE property SET business_date = '${bd}' WHERE id = '${pid}'`);
  psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local')`);
}
await browser.close();
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
