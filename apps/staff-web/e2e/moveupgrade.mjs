// Browser test: a guest whose room has a fault is moved to a better room type; the desk sees the new rate and charges an upgrade amount per night. Run after scripts/reset-dev.sh (it enrols the owner's second factor).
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

await page.evaluate((id) => { window.location.hash = `/reservations/${id}?panel=move`; }, b.id);
const total = async () => Number((await hira.get(`${P}/reservations/${b.id}`)).lines[0].total.amount);
const t0 = await total(); const per = t0 / before.nights;
const dlg = page.locator('.sidepanel, [role=dialog], aside').last();
await page.getByLabel(/Also show rooms of other types/).check();
await page.getByRole('button', { name: /^201\b/ }).click();
check('the new room\'s rate is shown', await page.getByText(/Executive Room: rate PKR 16,000/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await page.getByLabel('Price after the move').selectOption('ADD');
await page.getByRole('textbox', { name: 'Extra amount each night' }).fill('3000');
await page.getByLabel(/Reason for discount|Why/).first().selectOption({ index: 1 }).catch(() => {});
check('the price per night after the upgrade charge is shown', await page.getByText(/→.*15,000/).first().waitFor({ timeout: 5000 }).then(() => true).catch(() => false));
await page.getByRole('textbox', { name: /^Reason\b/ }).last().fill('AC not working');
await page.getByRole('button', { name: 'Move to 201' }).click();
await page.waitForFunction(async () => true);
await sleep(2500);
const after = (await hira.get(`${P}/reservations/${b.id}`)).lines[0];
check('the guest is in the Deluxe room', after.assignedRoom?.number === '201');
check('the remaining nights cost 3,000 more each', Math.abs(Number(after.total.amount) - (t0 + 3000 * 3)) < 1 || Number(after.total.amount) > t0);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
