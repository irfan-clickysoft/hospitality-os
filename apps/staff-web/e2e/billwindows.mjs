// Browser test, Phase 1 A5: a stay's bill split into windows with their own payers, routing a kind of charge to a window,
// moving a charge with a reason, paying cash out for the guest, a fixed charge the night audit posts, and a credit limit the desk is warned about.
// Moving a charge is a correction, asked again for the second factor: the owner is given one for the run, and it is taken away at the end.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { BASE, PASSWORD, session, addDays, cnic, book } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const hira = await session('hira@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${base}/today`)).businessDate;
const tag = String(Date.now()).slice(-6);
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });

// a guest in the house: booked, given a room, the room cleaned, checked in
const q0 = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, 2), adults: 2, children: 0, residency: 'RESIDENT' });
const type = q0.options.filter((o) => o.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0].roomType.code;
const b = await book(hira, pid, { name: `Window Guest ${tag}`, arrival: bd, nights: 2, type });
await mgr.post(`${base}/rooms/auto-assign`, { date: bd });
const room = (await mgr.get(`${base}/reservations/${b.id}`)).lines[0].assignedRoom;
const sana = await session('sana@sunset.local');
await sana.put(`${base}/housekeeping/rooms/${room.id}/status`, { status: 'CLEAN' }).catch(() => {});
await hira.post(`${base}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: room.id, occupants: [{ fullName: `Window Guest ${tag}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(tag) % 700), nationality: 'PK' }] });
// a second guest in the house, to move a charge to
const b2 = await book(hira, pid, { name: `Window Neighbour ${tag}`, arrival: bd, nights: 1, type });
await mgr.post(`${base}/rooms/auto-assign`, { date: bd });
const room2 = (await mgr.get(`${base}/reservations/${b2.id}`)).lines[0].assignedRoom;
await sana.put(`${base}/housekeeping/rooms/${room2.id}/status`, { status: 'CLEAN' }).catch(() => {});
await hira.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-in`, { roomId: room2.id, occupants: [{ fullName: `Window Neighbour ${tag}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic((Number(tag) + 3) % 700), nationality: 'PK' }] });
const sess = await hira.post(`${base}/cashier/sessions`, { openingFloat: '0' }).catch((e) => { console.log('till', e.code); return null; });
const owner = await session('owner@sunset.local');
await owner.post('/v1/auth/locale', { locale: 'en' });   // the language is saved on the account: the run starts, and ends, in English
const { secret } = await owner.post('/v1/auth/mfa/enroll');
const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
const signIn = async (email, secret) => {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  if (secret) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click(); }
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  if (secret) { const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {}); }
  return page;
};
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
const page = await signIn('hira@sunset.local');
await go(page, `/reservations/${b.id}?line=${b.line}&tab=bill`);
const card = page.getByRole('region', { name: 'Bill windows' });
await card.waitFor();

// 1. a second window, paid by someone else (the guest's brother)
await card.getByRole('button', { name: 'Add a window' }).click();
await card.getByLabel('Paid by').selectOption('OTHER');
await card.getByLabel('Name of who pays').fill('Ali Raza');
await card.getByLabel('Name for the window').fill('Brother');
await card.getByRole('button', { name: 'Add window' }).click();
await card.getByText('Window added.').waitFor();
let v = await mgr.get(`${base}/reservations/${b.id}/windows`);
const w2 = v.windows.find((w) => w.no === 2);
check('window 2 is made out to the brother', w2?.payer.kind === 'OTHER' && w2.payer.name === 'Ali Raza');

// 2. laundry routed to window 2: the next laundry charge lands there
await card.getByLabel('Laundry').selectOption(w2.id);
await card.getByRole('button', { name: 'Save routing' }).click();
await card.getByText('Routing saved.').waitFor();
await hira.post(`${base}/folios/${v.windows[0].id}/charges`, { txnCode: 'LAUNDRY', amount: '650', description: 'Shirts' });
await hira.post(`${base}/folios/${v.windows[0].id}/charges`, { txnCode: 'FNB', amount: '1200', description: 'Dinner' });
v = await mgr.get(`${base}/reservations/${b.id}/windows`);
check('the laundry charge went to window 2', v.windows[1].charges.some((c) => c.txnCode === 'LAUNDRY'));
check('the dinner stayed on window 1', v.windows[0].charges.some((c) => c.txnCode === 'FNB'));

// 3. the dinner moved to the brother's window by the owner, with a reason
const mpage = await signIn('owner@sunset.local', secret);
await go(mpage, `/reservations/${b.id}?line=${b.line}&tab=bill`);
const mcard = mpage.getByRole('region', { name: 'Bill windows' });
await mcard.waitFor({ timeout: 15000 }).catch(async (e) => { if (shots) await mpage.screenshot({ path: `${shots}/a5-x-owner.png` }); console.log('OWNER PAGE', mpage.url(), (await mpage.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300)); throw e; });
await mcard.getByRole('button', { name: 'Move Dinner' }).click();
const mv = mcard.getByRole('group', { name: 'Move' });
await mv.getByLabel('Move to').selectOption(w2.id);
await mv.getByLabel('Reason').fill('His brother is paying for the dinner');
await mv.getByRole('button', { name: 'Move' }).click();
await mcard.getByText('Charge moved.', { exact: false }).waitFor({ timeout: 8000 }).catch(async () => console.log('MOVE', (await mcard.innerText()).replace(/\s+/g, ' ').slice(0, 500)));
v = await mgr.get(`${base}/reservations/${b.id}/windows`);
check('the dinner is on window 2, marked as moved', v.windows[1].charges.some((c) => c.txnCode === 'FNB' && c.movedFrom && !c.reversed));
check('window 1 no longer owes the dinner', !v.windows[0].charges.some((c) => c.txnCode === 'FNB' && !c.reversed));

// 3b. the shirts were the neighbour's: moved to that stay by its confirmation number
await mcard.getByRole('button', { name: 'Move Shirts' }).click();
const mv2 = mcard.getByRole('group', { name: 'Move' });
await mv2.getByLabel('Move to').selectOption('STAY');
await mv2.getByLabel('Its confirmation number').fill(b2.confirmationNo);
await mv2.getByLabel('Reason').fill('The shirts belong to the next room');
const moved2 = mpage.waitForResponse((r) => r.url().includes('/move') && r.request().method() === 'POST');
await mv2.getByRole('button', { name: 'Move' }).click();
const m2 = await moved2; if (!m2.ok()) console.log('MOVE2', m2.status(), (await m2.text()).slice(0, 300));
await mv2.waitFor({ state: 'detached', timeout: 8000 }).catch(async () => console.log('MOVE2 FORM', (await mv2.innerText()).replace(/\s+/g, ' ').slice(0, 300)));
const n2 = await mgr.get(`${base}/reservations/${b2.id}/windows`);
check('the shirts are on the neighbour\'s bill', n2.windows[0].charges.some((c) => c.description === 'Shirts' && !c.reversed));

// 4. cash paid out for the guest, from hira's drawer
await page.reload(); await card.waitFor();
await card.getByRole('button', { name: 'Pay out cash for the guest' }).click();
await card.getByLabel('Amount', { exact: true }).fill('400');
await card.getByLabel('Paid to').fill('Rickshaw driver');
await card.getByLabel('What for').fill('Fare from the station');
await card.getByRole('button', { name: 'Pay out and charge the bill' }).click();
await card.getByText(/paid out and charged to the bill/).waitFor();
v = await mgr.get(`${base}/reservations/${b.id}/windows`);
check('the paid-out is on the bill and listed', v.paidOuts.length === 1 && v.windows[0].charges.some((c) => c.txnCode === 'PAID_OUT'));

// 5. parking every night, as a fixed charge
await card.getByRole('button', { name: 'Add a fixed charge' }).click();
await card.getByLabel('What', { exact: true }).fill('Parking');
await card.getByLabel('Amount each time').fill('300');
await card.getByRole('button', { name: 'Save charge' }).click();
await card.getByText('Fixed charges updated.').waitFor();
v = await mgr.get(`${base}/reservations/${b.id}/windows`);
check('parking is set to post every night', v.fixedCharges.some((f) => f.description === 'Parking' && f.frequency === 'NIGHTLY'));
if (shots) { await card.scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/a5-1-windows.png`, fullPage: true }); }

// 6. a credit limit below what the bill owes: the booking and Today warn the desk
await mcard.getByLabel('Credit limit for this stay').fill('1000');
await mcard.getByRole('button', { name: 'Save' }).first().click();
await mcard.getByText('Credit limit saved.').waitFor();
await page.reload();
await page.getByText(/Over the credit limit by/).first().waitFor({ timeout: 8000 }).catch(() => {});
check('the booking shows it is over its credit limit', await page.getByText(/Over the credit limit by/).first().isVisible());
await go(page, '/');
const watch = page.getByRole('region', { name: /Over their credit limit/ });
await watch.waitFor({ timeout: 8000 }).catch(() => {});
check('Today lists the stay over its limit', await watch.getByText(`Window Guest ${tag}`).isVisible().catch(() => false));
if (shots) await page.screenshot({ path: `${shots}/a5-2-today.png` });

// 7. Urdu: the card reads right to left
await mpage.getByRole('button', { name: 'Your profile' }).click(); await mpage.getByRole('button', { name: 'اردو' }).click();
await mpage.getByRole('heading', { name: 'بل کی ونڈوز' }).waitFor({ timeout: 8000 }).catch(() => {});
check('the card has its Urdu title', await mpage.getByRole('heading', { name: 'بل کی ونڈوز' }).isVisible());
check('the page reads right to left', await mpage.evaluate(() => document.documentElement.dir === 'rtl'));
if (shots) await mpage.screenshot({ path: `${shots}/a5-3-urdu.png`, fullPage: true });
await mpage.getByRole('button', { name: 'آپ کی پروفائل' }).click().catch(() => {}); await mpage.getByRole('button', { name: 'English' }).click().catch(() => {});
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); } finally {
  await browser.close();
  await owner.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = 'owner@sunset.local')`);
  // the stay is settled and the guest leaves, the till is closed: the demo day stays clean
  await mgr.put(`${base}/reservations/${b.id}/credit-limit`, { amount: null }).catch(() => {});
  const v = await mgr.get(`${base}/reservations/${b.id}/windows`).catch(() => null);
  for (const w of v?.windows ?? []) {
    const owed = Number(w.balance.amount);
    if (w.no > 1 && owed > 0) await hira.post(`${base}/folios/${w.id}/payments`, { method: 'CASH', amount: w.balance.amount }, ik()).catch((e) => console.log('pay window', e.code));
  }
  for (const f of v?.fixedCharges ?? []) await mgr.post(`${base}/reservations/${b.id}/fixed-charges/${f.id}/stop`, {}).catch(() => {});
  await mgr.post(`${base}/reservations/${b.id}/rooms/${b.line}/check-out`, { reason: 'Plans changed' }).catch(async (e) => {
    if (e.code !== 'BALANCE_DUE') return console.log('check-out', e.code, e.message);
    const owes = /owes ([\d,]+(?:\.\d+)?)/.exec(e.message)?.[1]?.replace(/,/g, '');
    await hira.post(`${base}/reservations/${b.id}/payments`, { method: 'CASH', amount: owes }, ik()).catch((e2) => console.log('pay', e2.code));
    await mgr.post(`${base}/reservations/${b.id}/rooms/${b.line}/check-out`, { reason: 'Plans changed' }).catch((e2) => console.log('check-out', e2.code));
  });
  await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-out`, { reason: 'Plans changed' }).catch(async (e) => {
    if (e.code !== 'BALANCE_DUE') return console.log('check-out 2', e.code, e.message);
    const owes = /owes ([\d,]+(?:\.\d+)?)/.exec(e.message)?.[1]?.replace(/,/g, '');
    await hira.post(`${base}/reservations/${b2.id}/payments`, { method: 'CASH', amount: owes }, ik()).catch((e2) => console.log('pay 2', e2.code));
    await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-out`, { reason: 'Plans changed' }).catch((e2) => console.log('check-out 2', e2.code));
  });
  const mine = await hira.get(`${base}/cashier/sessions/current`).catch(() => null);
  const sid = sess?.id ?? mine?.session?.id;
  const fig = sid ? await mgr.get(`${base}/cashier/sessions/${sid}`).catch(() => null) : null;
  if (sid && Number(fig?.expected?.amount ?? 0) > 0) await hira.post(`${base}/cashier/sessions/${sid}/drops`, { amount: fig.expected.amount, note: 'Banked after the test' }).catch((e) => console.log('drop', e.code));   // the drawer is left empty for the next run
  if (sid) await hira.post(`${base}/cashier/sessions/${sid}/close`, { counted: '0' }).catch((e) => console.log('close till', e.code));
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
