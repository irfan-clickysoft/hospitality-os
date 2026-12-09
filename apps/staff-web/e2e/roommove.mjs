// Browser test: a guest is in a room whose air conditioner stopped working. The manager moves them to a room of a different type (a free upgrade), keeps the price,
// logs the repair and takes the old room out of order. Run after scripts/reset-dev.sh (it enrols the owner's second factor).
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { session, BASE, book, cnic } from './lib.mjs';

const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const psql = async (sql) => { const { execFileSync } = await import('node:child_process'); const env = await import('node:fs').then((fs) => fs.readFileSync(new URL('../../../.env', import.meta.url), 'utf8')); return execFileSync('psql', [env.match(/DATABASE_URL_ADMIN=(.*)/)[1], '-Atc', sql]).toString().trim(); };

// the guest, made and checked in by the front desk
const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
for (const n of ['101', '102', '103', '104', '201', '202']) await sana.put(`${P}/housekeeping/rooms/${rooms[n]}/status`, { status: 'CLEAN' });
const b = await book(hira, pid, { name: `Moved Guest ${stamp}`, phone: `0300${stamp}7`, arrival: bd, type: 'STD', nights: 3 });
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms['104'], occupants: [{ fullName: `Moved Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] });
const before = (await hira.get(`${P}/reservations/${b.id}`)).lines[0];

// the owner enrols a second factor and signs in
const owner = await session('owner@sunset.local');
const { secret } = await owner.post('/v1/auth/mfa/enroll');
const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click();
await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow()));
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 8000 });
// the property the owner works in is Boulevard
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});

await page.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b.id);
await page.getByRole('button', { name: 'Move to another room' }).first().click();
await page.getByRole('dialog').or(page.locator('.sidepanel, aside')).first().waitFor({ timeout: 10000 });
check('only rooms of the booked type are listed at first', (await page.getByRole('button', { name: /^201/ }).count()) === 0);
await page.getByLabel(/Also show rooms of other types/).check();
await page.getByRole('button', { name: /^201/ }).first().click();
check('the summary says the room type changes and the bill does not', await page.getByText(/Changes the room type from .* to .*keeps the price/).first().waitFor({ timeout: 8000 }).then(() => true).catch(() => false));
await page.getByRole('button', { name: 'Air conditioner not working' }).click();
await page.getByLabel(/has a fault: log a repair/).check();
await page.getByRole('button', { name: 'Move to 201' }).click();
await page.waitForTimeout(4000); 

const after = (await hira.get(`${P}/reservations/${b.id}`)).lines[0];
check('the guest is in room 201 and the room type changed', after.assignedRoom?.number === '201' && after.roomType.code !== before.roomType.code);
check('the price did not change', JSON.stringify(after.total) === JSON.stringify(before.total));
const wo = (await owner.get(`${P}/work-orders`).catch(() => ({ items: [] }))).items ?? [];
check('a repair was logged for the air conditioner', wo.some((w) => /Air conditioner/i.test(w.title)));
check('room 104 is out of order, so it cannot be sold', (await psql(`select count(*) from room_block where room_id = '${rooms['104']}' and cancelled_at is null and block_type = 'OUT_OF_ORDER'`)) === '1');
check('the inventory check is clean', ((await owner.get(`${P}/inventory-check`).catch(() => ({ issues: ['no access'] }))).issues ?? []).length === 0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
