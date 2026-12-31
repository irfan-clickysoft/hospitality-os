// Browser test: a guest who paid for the whole stay leaves a day early. The front desk (who may not refund) asks finance for the night not stayed
// from the check-out page and checks the guest out straight away; the accountant approves it under Finance → Refunds; the desk then pays the cash out
// of its own drawer from the bill, and the bill closes. It moves Boulevard's business day forward one day to make the guest "early", and undoes it at the end.
// Approving refunds asks for a fresh code: it sets up the accountant's authenticator app, and takes it away again when it ends.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, book, cnic, BASE, PASSWORD, addDays, authenticator, nextCode } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const shots = process.env.SHOTS ?? '.';

const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const guest = `Refund Guest ${stamp}`;

const rooms = (await mgr.get(`${P}/rooms`)).items;
let b = null;
for (const type of ['DLX', 'STD', 'EXE', 'FAM', 'STE']) { b = await book(mgr, pid, { name: guest, phone: `0300${stamp}7`, arrival: bd, nights: 2, type }).catch(() => null); if (b) break; }
if (!b) throw new Error('no room free for two nights: reset the local demo');
const ln = (await mgr.get(`${P}/reservations/${b.id}`)).lines[0];
const rtId = ln.roomTypeId ?? ln.roomType?.id;
let room = null;
for (const r of rooms.filter((x) => x.roomTypeId === rtId)) {
  await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
  try { await mgr.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: guest, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + 23), nationality: 'PK' }] }); room = r; break; } catch { /* taken: try the next */ }
}
if (!room) throw new Error('no free room of the booked type: reset the local demo');
await mgr.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk' }).catch(() => undefined);
const total = (await mgr.get(`${P}/reservations/${b.id}/folio`)).projection.balanceAtEndOfStay;
await mgr.post(`${P}/reservations/${b.id}/payments`, { kind: 'PAYMENT', method: 'CASH', amount: total.amount }, { 'idempotency-key': `ra-${stamp}` });

const tomorrow = addDays(bd, 1);
psql(`UPDATE property SET business_date = '${tomorrow}' WHERE id = '${pid}'`);
const open = async (email, secret) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  if (secret) { const code = page.getByLabel('Enter your 6-digit code'); await code.waitFor(); await code.fill(await nextCode(secret)); await page.locator('form button.primary').click(); }
  await page.getByRole('navigation').first().waitFor();
  return page;
};
const go = (page, hash) => page.evaluate((h) => { window.location.hash = h; }, hash);
try {
  const credit = (await mgr.get(`${P}/reservations/${b.id}/folio`)).projection.balanceLeavingToday.amount.replace('-', '');
  const shown = Number(credit).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }).replace('.', '\\.');

  // 1. the front desk asks finance from the check-out page, and the guest leaves at once
  const desk = await open('hira@sunset.local');
  await go(desk, `/reservations/${b.id}`);
  await desk.locator('.head-actions').getByRole('link', { name: /Check out/ }).click();
  await desk.getByText(/more than the bill/).waitFor();
  check('front desk: the manager-only refund button is not offered', (await desk.getByRole('button', { name: new RegExp(`^Refund PKR`) }).count()) === 0);
  await desk.getByRole('button', { name: new RegExp(`Ask finance to refund PKR ${shown}`) }).click();
  const sheet = desk.getByRole('dialog');
  check('the request starts at the credit', (await sheet.getByLabel(/Amount/).inputValue()) === Number(credit).toFixed(2));
  check('it is paid back in cash, as the guest paid', (await sheet.getByLabel(/Paid back by/).inputValue()) === 'CASH');
  await sheet.getByLabel(/Reason/).fill('Left early, family emergency: last night refunded');
  await sheet.getByRole('button', { name: 'Send to finance' }).click();
  await desk.getByText(/asked for: the guest can check out/).waitFor({ timeout: 10000 });
  check('front desk: the page says the refund is asked for and the guest can go', true);
  await desk.getByLabel(/Why is the guest leaving early/).fill('Family emergency');
  const outBtn = desk.getByRole('region', { name: 'Check out' }).getByRole('button', { name: 'Check out' });
  check('front desk: check out is offered with the refund pending', (await outBtn.getAttribute('aria-disabled')) === 'false');
  check('front desk: the bar says a refund is asked for, not "paid in full"', (await desk.getByText(/Paid in full/).count()) === 0 && (await desk.getByText(/Refund asked of finance — ready to check out/).count()) === 1);
  await desk.screenshot({ path: `${shots}/refund-1-desk-asked.png`, fullPage: true });
  await outBtn.click();
  await desk.getByText(/Checked out at \d\d:\d\d/).waitFor();
  let f = await mgr.get(`${P}/reservations/${b.id}/folio`);
  const rq = f.requests[0];
  check(`checked out; the bill stays open with the credit and ${rq?.no} waiting for approval`, f.folio.status === 'OPEN' && f.folio.balance.amount === `-${Number(credit).toFixed(2)}` && rq?.status === 'REQUESTED');

  // 2. the accountant approves it under Finance → Refunds
  const secret = await authenticator(await session('accountant@sunset.local'));
  const fin = await open('accountant@sunset.local', secret);
  // the code she gave on signing in is from more than 15 minutes ago: the list asks for a fresh one in place, and opens once it is given
  psql(`UPDATE user_session SET mfa_verified_at = now() - interval '20 minutes' WHERE user_id = (SELECT id FROM staff_user WHERE email = 'accountant@sunset.local') AND revoked_at IS NULL`);
  await go(fin, '/finance?tab=refunds');
  await fin.getByRole('heading', { name: 'Confirm it is you' }).waitFor({ timeout: 10000 });
  check('finance: an old code: the list asks for a fresh one where it would be, with a box to type it', (await fin.getByLabel('Enter your 6-digit code').count()) === 1 && (await fin.getByText('A fresh verification code is needed.').count()) === 0);
  await fin.getByLabel('Enter your 6-digit code').fill(await nextCode(secret));
  await fin.getByRole('button', { name: 'Verify' }).click();
  const card = fin.locator('.rq-card', { hasText: rq.no });
  await card.waitFor({ timeout: 10000 });
  check('finance: the request shows the guest, the branch, the reason and who asked', (await card.innerText()).includes(guest) && (await card.innerText()).includes('Boulevard') && (await card.innerText()).includes('family emergency') && /Hira/i.test(await card.innerText()));
  await fin.screenshot({ path: `${shots}/refund-2-finance.png`, fullPage: true });
  await card.getByRole('button', { name: 'Approve' }).click();
  await fin.getByRole('heading', { name: /Approved: to be paid out at the desk/ }).waitFor({ timeout: 10000 });
  check('finance: approved, now waiting for the desk to pay it out', (await fin.locator('.rq-card', { hasText: rq.no }).getByText(/The desk pays it out/).count()) === 1);

  // 3. the desk sees it in the bell, opens the bill and pays the cash out of its own drawer
  const hira = await session('hira@sunset.local');
  const inbox = await hira.get(`${P}/inbox`);
  check('front desk: "pay it out" is in the inbox', inbox.items.some((i) => i.kind === 'REFUND_TO_PAY' && i.reservationId === b.id));
  await hira.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk' }).catch(() => undefined);   // her own drawer
  await go(desk, `/reservations/${b.id}?tab=bill`);
  await desk.reload();
  const pay = desk.getByRole('button', { name: new RegExp(`Pay out PKR ${shown} from your drawer`) });
  await pay.waitFor({ timeout: 10000 });
  await pay.click();
  await desk.getByText('Refunded').first().waitFor({ timeout: 10000 });
  await desk.screenshot({ path: `${shots}/refund-3-paid.png`, fullPage: true });
  f = await mgr.get(`${P}/reservations/${b.id}/folio`);
  check('paid out: the bill is closed at zero with the cash refund on it', f.folio.status === 'CLOSED' && f.folio.balance.amount === '0.00' && f.payments.some((p) => p.kind === 'REFUND' && p.method === 'CASH' && p.amount.amount === Number(credit).toFixed(2)) && f.requests[0].status === 'DONE');
  check('no sideways scroll', await desk.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
} finally {
  psql(`UPDATE property SET business_date = '${bd}' WHERE id = '${pid}'`);
}
await browser.close();
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
