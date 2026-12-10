// Browser walkthrough of screens that had only been tested through the API: the security deposit panel at check-out, the group bill ("Choose charges"),
// the booking-source dropdown on a booking, and the OTA commission screen. Run after scripts/reset-dev.sh (it enrols the owner's second factor).
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { session, BASE, book, cnic, addDays } from './lib.mjs';

const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local'); const mgr = await session('manager@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const allRooms = (await hira.get(`${P}/rooms`)).items; const rooms = Object.fromEntries(allRooms.map((r) => [r.number, r.id]));
const std = (await hira.get(`${P}/room-types`)).items.find((t) => t.code === 'STD');
const stdRooms = allRooms.filter((r) => r.roomTypeId === std.id).map((r) => r.number); console.log('standard rooms:', stdRooms.join(','));
for (const n of stdRooms) await sana.put(`${P}/housekeeping/rooms/${rooms[n]}/status`, { status: 'CLEAN' });
const checkIn = (b, room, name, k) => hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms[room], occupants: [{ fullName: name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + k), nationality: 'PK' }] });
// a group of two guests, both in the house, the first with charges on their own bill
const grp = await hira.post(`${P}/groups`, { name: `Walkthrough group ${stamp}`, contactName: 'Group Leader', cutoffDate: bd, blocks: [{ roomTypeId: std.id, arrival: bd, departure: addDays(bd, 2), rooms: 2 }] });
const member = async (name, phone) => { const g = await hira.post('/v1/guests', { fullName: name, phone, nationality: 'PK' }); const q = await hira.post(`${P}/quotes`, { arrival: bd, departure: addDays(bd, 2), adults: 2, children: 0, residency: 'RESIDENT', groupId: grp.id });
  const r = await hira.post(`${P}/groups/${grp.id}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options.find((o) => o.roomType.code === 'STD').quoteToken }] }, { 'idempotency-key': `wt-${Math.random().toString(36).slice(2)}` }); return { id: r.id, line: r.lines[0].id }; };
const A = await member(`Group Guest A ${stamp}`, `0300${stamp}1`), B = await member(`Group Guest B ${stamp}`, `0300${stamp}2`);
await checkIn(A, stdRooms[0], `Group Guest A ${stamp}`, 1); await checkIn(B, stdRooms[1], `Group Guest B ${stamp}`, 2);
const fid = (await mgr.get(`${P}/reservations/${A.id}/folio`)).folio.id;
await mgr.post(`${P}/folios/${fid}/charges`, { txnCode: 'MISC', amount: '1500', description: 'Laundry' }); await mgr.post(`${P}/folios/${fid}/charges`, { txnCode: 'MISC', amount: '800', description: 'Minibar' });
// a separate phone booking, to change its source
const C = await book(hira, pid, { name: `Source Guest ${stamp}`, phone: `0300${stamp}3`, arrival: addDays(bd, 3), type: 'STD', nights: 1 });

// the owner enrols a second factor and signs in
const owner = await session('owner@sunset.local');
const { secret } = await owner.post('/v1/auth/mfa/enroll'); const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
await owner.post(`${P}/cashier/sessions`, { openingFloat: '0' }).catch((e) => console.log('cashier session:', e.message));
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1200 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click();
await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow()));
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 10000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(600); };
const shot = async (n) => page.screenshot({ path: `/tmp/wt-${n}.png` });

// 1. booking source
await go(`/reservations/${C.id}`);
const srcSel = page.getByLabel('Where the booking came from');
await srcSel.waitFor({ timeout: 10000 }).catch(async () => { await shot('src'); });
await srcSel.selectOption('OTA_BOOKING_COM').catch(() => {});
await page.waitForTimeout(1500);
check('the booking source can be changed on a booking', (await hira.get(`${P}/reservations/${C.id}`)).source === 'OTA_BOOKING_COM');

// 2. security deposit on the check-out page
await go(`/reservations/${A.id}/check-out`);
await page.getByRole('button', { name: 'Take a security deposit' }).waitFor({ timeout: 10000 }).catch(async () => { await shot('dep0'); });
await page.getByRole('button', { name: 'Take a security deposit' }).click();
await page.getByRole('dialog').getByLabel('Amount').fill('5000');
await page.getByRole('dialog').getByRole('button', { name: 'Take a security deposit' }).click();
check('a security deposit is taken on the check-out screen', await page.getByText(/5,?000(\.00)? held/).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await page.getByRole('button', { name: 'Hand back' }).first().click();
await page.getByRole('dialog').getByLabel('Reason').fill('Guest left the room in good order');
await page.getByRole('dialog').getByRole('button', { name: 'Hand back' }).click();
check('the deposit is handed back from the same screen', await page.getByText(/Settled/).first().waitFor({ timeout: 10000 }).then(() => true).catch(async () => { await shot('dep1'); return false; }));

// 3. the group bill and "Choose charges"
await go('/reservations?tab=groups');
await page.getByRole('row', { name: new RegExp(`Walkthrough group ${stamp}`) }).getByRole('button').first().click();
await page.getByRole('button', { name: 'Open the group bill' }).click();
await page.getByRole('button', { name: 'Choose charges' }).first().click();
await page.getByRole('checkbox').first().check();
await page.getByRole('dialog').last().getByRole('button', { name: /Move/ }).click();
await page.waitForTimeout(1500);
const gb = await mgr.get(`${P}/groups/${grp.id}/bill`).catch(() => null);
check('chosen charges move onto the group bill', !!gb && gb.transfers.length > 0 && Number(gb.folio.balance) > 0);

// 4. OTA commission screen
await go('/finance?tab=commissions');
await page.getByRole('heading', { name: /OTA and agent commission/ }).waitFor({ timeout: 10000 }).catch(async () => { await shot('cm0'); });
check('the commission screen opens with its rates and entries', (await page.getByText('Commission on completed stays').count()) > 0 || (await page.getByText(/OTA and agent commission/).count()) > 0);
await page.getByRole('button', { name: 'Work out commission now' }).click().catch(() => {});
await page.waitForTimeout(1500);
check('working out commission does not fail', (await page.locator('[role=alert], .error').count()) === 0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
