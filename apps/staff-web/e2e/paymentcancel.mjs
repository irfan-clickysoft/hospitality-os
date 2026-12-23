// Browser test: putting a wrong payment right before the night audit. The front desk asks finance to cancel cash it never received and closes its drawer; the drawer
// screen and the night audit both say it is waiting; finance sees that the count fits, approves, and the drawer is corrected. A branch finance manager cancels a
// payment without the desk asking, also on a bill that is already closed; the accountant reopens a closed bill and closes it again.
// It adds a finance manager to the demo, moves Boulevard's business day one day forward to check the guest out, and undoes both at the end.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, book, cnic, BASE, PASSWORD, addDays, setLang } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-qAtc', q], { encoding: 'utf8' }).trim();
const shots = process.env.SHOTS ?? '.';

const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const FM = `finance${stamp}@sunset.local`;
psql(`WITH a AS (SELECT * FROM staff_user WHERE email = 'accountant@sunset.local' LIMIT 1), u AS (INSERT INTO staff_user (tenant_id, email, full_name, password_hash, status, preferred_locale) SELECT tenant_id, '${FM}', 'Bilal Ahmed (branch finance)', password_hash, 'ACTIVE', 'en' FROM a RETURNING id, tenant_id)
  INSERT INTO role_assignment (tenant_id, user_id, role_id, scope_type, scope_id) SELECT u.tenant_id, u.id, r.id, 'PROPERTY', '${pid}' FROM u JOIN role r ON r.tenant_id = u.tenant_id AND r.key = 'branch_finance_manager'`);

const stay = async (name, k) => {
  let b = null;
  for (const type of ['DLX', 'STD', 'EXE', 'FAM', 'STE']) { b = await book(mgr, pid, { name, phone: `0300${stamp}${k}`, arrival: bd, nights: 1, type }).catch(() => null); if (b) break; }
  if (!b) throw new Error('no room free: reset the local demo');
  const ln = (await mgr.get(`${P}/reservations/${b.id}`)).lines[0]; const type = ln.roomTypeId ?? ln.roomType?.id;
  for (const r of (await mgr.get(`${P}/rooms`)).items.filter((x) => x.roomTypeId === type)) {
    await mgr.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
    try { await mgr.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + 31 * k), nationality: 'PK' }] }); return b; } catch { /* taken: the next one */ }
  }
  throw new Error('no free room of the booked type: reset the local demo');
};
const pay = (s, id, body) => s.post(`${P}/reservations/${id}/payments`, { kind: 'PAYMENT', ...body }, { 'idempotency-key': `pc-${Math.random().toString(36).slice(2)}` });
const bill = (id) => mgr.get(`${P}/reservations/${id}/folio`);
const slip = (amount) => ({ method: 'CARD_SLIP', amount, reference: `RRN${stamp}${Math.floor(Math.random() * 900 + 100)}`, approvalCode: 'AB12' });

const open = async (email, viewport = { width: 1280, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation').first().waitFor();
  return page;
};
const go = (page, hash) => page.evaluate((h) => { window.location.hash = h; }, hash);
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const shot = (page, name) => page.screenshot({ path: `${shots}/cancel-${name}.png` });

try {
  const hira = await session('hira@sunset.local');
  const cur = (await hira.get(`${P}/cashier/sessions/current`)).session;
  if (cur) await hira.post(`${P}/cashier/sessions/${cur.id}/close`, { counted: '0' });
  const drawer = (await hira.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk', note: 'Test drawer' })).id;
  const wrong = `Wrong Entry ${stamp}`; const b = await stay(wrong, 1);
  await pay(hira, b.id, { method: 'CASH', amount: '5000' });

  // 1. the desk asks finance to cancel it, then closes its drawer
  const desk = await open('hira@sunset.local');
  await go(desk, `/reservations/${b.id}?tab=bill`);
  await desk.getByRole('button', { name: 'Ask to cancel' }).click();
  check('front desk: cancelling directly is not offered', (await desk.getByRole('button', { name: /Cancel entry/ }).count()) === 0);
  let sheet = desk.getByRole('dialog');
  check('front desk: told that cash has to be approved before the night audit', /before the night audit/.test(await sheet.innerText()));
  await sheet.getByLabel(/Reason/).fill('Guest had no cash, paid nothing');
  await sheet.getByRole('button', { name: 'Send to finance' }).click();
  await sheet.waitFor({ state: 'detached' });
  const rq = (await bill(b.id)).requests[0];
  await go(desk, '/reservations?tab=cashier');
  await desk.getByRole('button', { name: 'Count and close' }).first().click();
  sheet = desk.getByRole('dialog');
  await sheet.getByText('Waiting for finance to cancel').waitFor({ timeout: 10000 });
  const warned = await sheet.innerText();
  check('front desk: warned before closing the drawer, with the request and the amount', warned.includes(rq.no) && warned.includes(wrong) && /5,000/.test(warned) && /Finance can cancel these until the night audit/.test(warned));
  await shot(desk, '1-close-drawer');
  await sheet.getByLabel(/Cash you counted/).fill('0');
  await sheet.getByRole('button', { name: 'Count and close' }).click();
  await desk.getByRole('dialog').getByText('Expected').first().waitFor({ timeout: 10000 });
  check('the drawer closed 5,000 short', (await hira.get(`${P}/cashier/sessions/${drawer}`)).variance.amount === '-5000.00');

  // 2. whoever closes the day is told
  const boss = await open('manager@sunset.local');
  await go(boss, '/reports?tab=nightaudit');
  await boss.getByText('Payments waiting to be cancelled').first().waitFor({ timeout: 15000 });
  check('night audit: warned that a cancellation is waiting', (await boss.locator('body').innerText()).includes(`${rq.no} · ${wrong} · PKR 5,000 · Cash`) && /cash can only be refunded/.test(await boss.locator('body').innerText()));
  await boss.getByText('Payments waiting to be cancelled').first().scrollIntoViewIfNeeded(); await shot(boss, '2-night-run');

  // 3. finance sees that the count fits, and approves after the drawer is closed
  const fin = await open(FM);
  await go(fin, '/finance?tab=refunds');
  const card = fin.locator('.rq-card', { hasText: rq.no }); await card.waitFor({ timeout: 10000 });
  const seen = await card.innerText();
  check('finance: sees the closed drawer, short now and right without this payment', /already closed: Front desk/.test(seen) && /PKR 5,000 short/.test(seen) && /Matches/.test(seen) && /this cash was not in it/.test(seen));
  await shot(fin, '3-finance');
  await card.getByRole('button', { name: 'Approve and cancel the payment' }).click();
  await fin.locator('.rq-card', { hasText: rq.no }).getByRole('button', { name: /Approve/ }).waitFor({ state: 'detached', timeout: 10000 });
  const fixed = await hira.get(`${P}/cashier/sessions/${drawer}`);
  check('the payment is off the bill and the drawer matches its count', (await bill(b.id)).payments[0].status === 'VOIDED' && fixed.variance.amount === '0.00' && fixed.corrections.length === 1);
  await go(desk, '/today'); await go(desk, '/reservations?tab=cashier');
  await go(boss, '/reservations?tab=cashier');
  await boss.locator('button.row-card', { hasText: 'Front desk' }).first().click();
  const details = boss.getByText('Corrected after closing');
  check('manager: the drawer says it was corrected, by whom and why', await details.waitFor({ timeout: 6000 }).then(async () => /cancelled by Bilal Ahmed.*Guest had no cash/.test(await boss.getByRole('dialog').innerText())).catch(() => false));
  await shot(boss, '4-drawer');

  // 4. the finance manager cancels a payment nobody asked about; a count that says the cash was there makes them think again
  await hira.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'Front desk', note: 'Second drawer' });
  await pay(hira, b.id, { method: 'CASH', amount: '700' });
  const d2 = (await hira.get(`${P}/cashier/sessions/current`)).session.id; await hira.post(`${P}/cashier/sessions/${d2}/close`, { counted: '700' });
  await go(fin, `/reservations/${b.id}?tab=bill`);
  check('finance: the cancelled payment says who cancelled it and why', await fin.getByText(/Cancelled by Bilal Ahmed.*Guest had no cash/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
  await fin.getByRole('button', { name: /Cancel entry/ }).click();
  sheet = fin.getByRole('dialog');
  await sheet.getByText(/this cash was in the drawer/).waitFor({ timeout: 10000 });
  check('finance: warned when the count says the cash was really there', /refund it instead/.test(await sheet.innerText()));
  await shot(fin, '5-doubt');
  await sheet.locator('.actions').getByRole('button', { name: 'Close' }).click();

  // 5. a closed bill: cancelling opens it, and it closes by itself once paid
  const total = (await bill(b.id)).projection.balanceAtEndOfStay.amount;
  await pay(mgr, b.id, slip(total));
  psql(`UPDATE property SET business_date = '${addDays(bd, 1)}' WHERE id = '${pid}'`);
  await mgr.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-out`, {});
  check('the guest leaves and the bill closes', (await bill(b.id)).folio.status === 'CLOSED');
  await go(fin, '/today'); await go(fin, `/reservations/${b.id}?tab=bill`);
  await fin.getByText(/This bill was closed on/).waitFor({ timeout: 10000 });
  check('branch finance: may cancel a payment but not reopen the bill for other changes', (await fin.getByRole('button', { name: 'Reopen the bill' }).count()) === 0);
  const line = fin.locator('li,tr', { hasText: 'Card' }).filter({ has: fin.getByRole('button', { name: /Cancel entry/ }) }).last();
  await line.getByRole('button', { name: /Cancel entry/ }).click();
  sheet = fin.getByRole('dialog');
  await sheet.getByText(/This bill is closed. Cancelling the payment opens it again/).waitFor({ timeout: 10000 });
  await shot(fin, '6-closed-bill');
  await sheet.getByLabel(/Reason/).fill('Slip belongs to another guest'); await sheet.getByRole('button', { name: 'Cancel this payment' }).click();
  await fin.getByText(/This bill closes by itself once it is settled/).waitFor({ timeout: 10000 });
  check('the bill is open again with what the guest owes', (await bill(b.id)).folio.status === 'OPEN' && (await bill(b.id)).folio.balance.amount === total);
  await pay(mgr, b.id, slip(total));
  check('paid with the right slip: the bill closed itself', (await bill(b.id)).folio.status === 'CLOSED');

  // 6. the accountant reopens a closed bill and closes it again, on a phone, in Urdu too
  const acc = await open('accountant@sunset.local', { width: 390, height: 844 });
  await go(acc, `/reservations/${b.id}?tab=bill`);
  await acc.getByRole('button', { name: 'Reopen the bill' }).click();
  sheet = acc.getByRole('dialog');
  await sheet.getByLabel(/Reason/).fill('Laundry was charged twice'); await shot(acc, '7-reopen-phone');
  await sheet.getByRole('button', { name: 'Reopen the bill' }).click();
  await acc.getByRole('button', { name: 'Close the bill' }).waitFor({ timeout: 10000 });
  await acc.getByRole('button', { name: 'Close the bill' }).scrollIntoViewIfNeeded(); await shot(acc, '8-settled-phone');
  check('phone: no sideways scroll on the bill', await fits(acc));
  await acc.getByRole('button', { name: 'Close the bill' }).click();
  await acc.getByText(/This bill was closed on/).waitFor({ timeout: 10000 });
  check('accountant: reopened the bill and closed it again', (await bill(b.id)).folio.status === 'CLOSED');
  await setLang(acc, 'ur');
  await acc.getByRole('button', { name: 'بل دوبارہ کھولیں' }).waitFor({ timeout: 10000 });
  await acc.getByRole('button', { name: /اندراج منسوخ/ }).last().click(); await acc.getByRole('dialog').getByText(/یہ بل بند ہے۔ ادائیگی منسوخ/).waitFor({ timeout: 10000 });
  await shot(acc, '9-urdu-phone'); check('Urdu: the same, right to left, no sideways scroll', await fits(acc));

  // 7. the day has moved on: that cash can only be refunded now
  await acc.getByRole('dialog').locator('.actions button').last().click();
  const cash = (await bill(b.id)).payments.find((p) => p.method === 'CASH' && p.status === 'CAPTURED');
  const late = await (await session(FM)).get(`${P}/payments/${cash.id}/void-check`);
  check('after the night audit: cash can only be refunded', late.can === false && late.why === 'USE_REFUND');
} finally {
  psql(`UPDATE property SET business_date = '${bd}' WHERE id = '${pid}'`);
  psql(`UPDATE staff_user SET preferred_locale = 'en' WHERE email = 'accountant@sunset.local'; UPDATE staff_user SET status = 'DISABLED' WHERE email = '${FM}'`);
}
await browser.close();
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
