// Browser test: a guest paid by bank transfer, which does not count until a second person verifies it. The check-out page shows the transfer with an Approve button for someone allowed
// (not for the person who recorded it), and approving it settles the bill. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, cnic } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const allRooms = (await hira.get(`${P}/rooms`)).items; const rooms = Object.fromEntries(allRooms.map((r) => [r.number, r.id]));
const std = (await hira.get(`${P}/room-types`)).items.find((t) => t.code === 'STD'); const stdRoom = allRooms.find((r) => r.roomTypeId === std.id).number;
await sana.put(`${P}/housekeeping/rooms/${rooms[stdRoom]}/status`, { status: 'CLEAN' });
const b = await book(hira, pid, { name: `Transfer Guest ${stamp}`, phone: `0300${stamp}6`, arrival: bd, type: 'STD', nights: 1 });
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms[stdRoom], occupants: [{ fullName: `Transfer Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] });
const owe = (await hira.get(`${P}/reservations/${b.id}/folio`)).projection.balanceAtEndOfStay.amount;
const accts = (await hira.get(`${P}/payment-accounts`)).items ?? [];
await hira.post(`${P}/reservations/${b.id}/payments`, { method: 'BANK_TRANSFER', amount: owe, reference: `TRF${stamp}`, counterparty: 'Test Bank', ...(accts[0] ? { paymentAccountId: accts[0].id } : {}) }, { 'idempotency-key': `pt-${stamp}` });

async function login(email) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
}
const desk = await login('hira@sunset.local');
await desk.evaluate((id) => { window.location.hash = `/reservations/${id}/check-out`; }, b.id);
check('the check-out page shows the transfer that is waiting', await desk.getByText(/transfer of .* is waiting for verification/i).waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
check('the person who recorded it, with no verify right, gets no Approve button and is told who can', (await desk.getByRole('button', { name: 'Approve this transfer' }).count()) === 0 && (await desk.getByText(/Ask a manager or the accountant/).count()) > 0);
const fin = await login('accountant@sunset.local');
await fin.evaluate((id) => { window.location.hash = `/reservations/${id}/check-out`; }, b.id);
await fin.getByRole('button', { name: 'Approve this transfer' }).click();
check('after approving, the transfer is no longer waiting', await fin.getByText(/is waiting for verification/i).waitFor({ state: 'detached', timeout: 15000 }).then(() => true).catch(() => false));
const after = await hira.get(`${P}/reservations/${b.id}/folio`);
check('the bill is settled', Number(after.folio.balance.amount) <= 0 || after.payments.every((p) => p.status !== 'PENDING_VERIFICATION'));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
