// Browser test: a manager waives a cancellation charge that is already on the bill, and the day's sales show such charges on their own line, apart from food.
// The front desk cancels late and sees the charge but no way to waive it. The manager waives it from the booking, and a no-show charge from the bill.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, book, BASE, PASSWORD, addDays, setLang } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const shots = process.env.SHOTS ?? '.';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-qAtc', q], { encoding: 'utf8' }).trim();

const mgr = await session('manager@sunset.local'); const hira = await session('hira@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const make = async (name, k, arrival) => {
  for (const type of ['DLX', 'STD', 'EXE', 'FAM', 'STE']) { const b = await book(mgr, pid, { name, phone: `0300${stamp}${k}`, arrival, nights: 2, type }).catch(() => null); if (b) return b; }
  throw new Error('no room free: reset the local demo');
};
const sales = async () => (await mgr.get(`${P}/sales-summary`)).sales;
const num = (a) => Number(a.amount);
const shown = (a) => Math.round(num(a)).toLocaleString('en-US');

const open = async (email, viewport = { width: 1280, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation').first().waitFor();
  return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); };
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

try {
  const before = await sales();
  const late = await make(`Late Cancel ${stamp}`, 1, addDays(bd, 1)); const never = await make(`Never Came ${stamp}`, 2, bd);
  await hira.post(`${P}/reservations/${late.id}/payments`, { method: 'CARD_SLIP', kind: 'DEPOSIT', amount: '1000', reference: `RRN${stamp}`, approvalCode: 'A123', cardLast4: '4242' }, { 'idempotency-key': `wf-${stamp}` });
  await hira.post(`${P}/reservations/${late.id}/cancel`, { reason: 'Plans changed', code: 'OTHER', initiator: 'GUEST' });
  await hira.post(`${P}/reservations/${never.id}/no-show`, {});
  const fee = (await mgr.get(`${P}/reservations/${late.id}`)).penalty; const fee2 = (await mgr.get(`${P}/reservations/${never.id}`)).penalty;
  const mid = await sales();
  check('both charges are counted on their own, not under food and other', num(mid.fees) - num(before.fees) === num(fee.amount) + num(fee2.amount) && num(mid.other) === num(before.other));

  // the home page of a manager
  const m = await open('manager@sunset.local');
  const card = m.getByRole('region', { name: 'Sales and money received today' });
  await card.waitFor();
  check('the sales card has a line for cancellation and no-show charges', await card.locator('li', { hasText: 'Cancellation and no-show charges' }).getByText(shown(mid.fees)).waitFor({ timeout: 8000 }).then(() => true).catch(() => false));
  check('food and other charges does not include them', (await card.locator('li', { hasText: 'Food and other charges' }).innerText()).includes(shown(mid.other)));
  await card.screenshot({ path: `${shots}/waive-sales.png` });

  // the front desk sees the charge and cannot waive it
  const h = await open('hira@sunset.local');
  await go(h, `/reservations/${late.id}`);
  await h.getByText(/Cancellation charge: /).waitFor();
  check('the front desk sees the charge, without a way to waive it', await h.getByRole('button', { name: 'Waive the charge' }).count() === 0);

  // the manager, from the booking
  await go(m, `/reservations/${late.id}`);
  await m.getByText(/Cancellation charge: /).waitFor();
  await m.getByRole('button', { name: 'Waive the charge' }).click();
  const sheet = m.getByRole('dialog');
  check('the window says what comes off, with tax, and what the guest gets back', (await sheet.innerText()).includes(shown(fee.onBill)) && await sheet.getByText(/The guest will then have .*1,000.* to get back/).count() === 1);
  check('a reason is needed', await sheet.getByRole('button', { name: 'Waive the charge' }).isDisabled());
  await sheet.getByLabel('Reason').fill('Flight cancelled, regular guest');
  await m.screenshot({ path: `${shots}/waive-sheet.png` });
  // the server wants a fresh second factor: the code is asked for inside this window (the answer is simulated, as in flows.mjs; the waiver itself is real)
  await m.route('**/v1/auth/me', async (route) => { const r = await route.fetch(); const j = await r.json(); j.user.mfaEnabled = true; await route.fulfill({ response: r, json: j }); });
  let asked = false;
  await m.route('**/waive-fee', async (route) => { if (asked) return route.continue(); asked = true; await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ code: 'MFA_REQUIRED', detail: 'step-up' }) }); });
  await m.route('**/v1/auth/mfa/verify', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await sheet.getByRole('button', { name: 'Waive the charge' }).click();
  const code = sheet.locator('.stepup-slot').getByRole('textbox');
  check('the code is asked for inside the window, with the reason kept', await code.waitFor({ timeout: 8000 }).then(() => true).catch(() => false) && await m.getByRole('dialog').count() === 1 && await sheet.getByLabel('Reason').inputValue() === 'Flight cancelled, regular guest');
  await m.screenshot({ path: `${shots}/waive-code.png` });
  await code.fill('123456'); await sheet.locator('.stepup-slot button.primary').click();
  check('the booking says the charge is waived, and offers it no more', await m.getByText(/Cancellation charge: .*\(waived\)/).waitFor({ timeout: 8000 }).then(() => true).catch(() => false) && await m.getByRole('button', { name: 'Waive the charge' }).count() === 0);
  await m.unroute('**/v1/auth/me'); await m.unroute('**/waive-fee'); await m.unroute('**/v1/auth/mfa/verify');
  await m.getByRole('tab', { name: 'Timeline' }).click();
  check('the timeline keeps it with the reason', await m.locator('ol.timeline li', { hasText: 'Charge waived' }).getByText('Flight cancelled, regular guest').count() === 1);
  await m.getByRole('tab', { name: 'Bill' }).click();
  check('the charge stays on the bill, struck through, and the balance is what the guest gets back', await m.locator('.struck', { hasText: /ancellation fee/ }).count() === 1 && Math.abs(num((await mgr.get(`${P}/reservations/${late.id}/folio`)).folio.balance) + 1000) < 0.01);

  // the manager on a phone, from the bill, in Urdu
  const p = await open('manager@sunset.local', { width: 390, height: 844 });
  await go(p, `/reservations/${never.id}?tab=bill`);
  await p.getByRole('button', { name: 'Waive the charge' }).waitFor();
  check('on the bill, waiving takes the place of correcting for that charge', await p.locator('li', { hasText: /No-show fee/ }).getByRole('button', { name: 'Correct', exact: true }).count() === 0);
  await setLang(p, 'ur');
  await p.getByRole('button', { name: 'چارج معاف کریں' }).click();
  await p.getByRole('dialog').getByRole('textbox').fill('Called ahead');
  check('phone, Urdu: the window fits', await fits(p));
  await p.screenshot({ path: `${shots}/waive-phone-ur.png` });
  await p.getByRole('dialog').getByRole('button', { name: 'چارج معاف کریں' }).click();
  await p.getByRole('dialog').waitFor({ state: 'detached' });
  check('the no-show charge is off the bill', num((await mgr.get(`${P}/reservations/${never.id}`)).penalty.onBill) === 0);
  check('the day’s sales are back to what they were', num((await sales()).fees) === num(before.fees) && num((await sales()).total) === num(before.total));
  await setLang(p, 'en');

  // Day Review goes by the calendar day of the cancellation; the demo's business day can be another one
  psql(`UPDATE reservation SET cancelled_at = ('${bd}'::date + time '12:00') AT TIME ZONE 'Asia/Karachi' WHERE id = '${late.id}'`);
  await go(m, '/reports?tab=day');
  await m.getByLabel('Day', { exact: true }).fill(bd);
  check('Day Review shows the cancellation’s charge as waived', await m.getByRole('region', { name: 'Cancelled that day' }).locator('li', { hasText: `Late Cancel ${stamp}` }).getByText(/charge .* waived/).waitFor({ timeout: 8000 }).then(() => true).catch(() => false));
} catch (e) { console.log('ERROR', e.message); fail.push(e.message); }
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
