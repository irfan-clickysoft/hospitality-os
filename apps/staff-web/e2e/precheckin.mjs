// Browser test: pre-check-in. The guest, on a phone, sends who is coming with their ID numbers and a photo of the ID card from the booking link; the front desk
// fills the registration card from it in one tap (ID numbers stay masked) and checks the guests in. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const SHOTS = process.env.SHOTS ?? '/tmp';
const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
await sana.put(`${P}/housekeeping/rooms/${rooms['104']}/status`, { status: 'CLEAN' }).catch(() => {});
const name = `Ali Raza ${stamp}`;
const b = await book(hira, pid, { name, phone: `0300${stamp}1`, arrival: bd, type: 'STD', nights: 1 });
await hira.put(`${P}/reservations/${b.id}/rooms/${b.line}/assignment`, { roomId: rooms['104'] });
const { token } = await hira.get(`${P}/reservations/${b.id}/guest-link`);
const cnic = (n) => `35202${String(n).padStart(7, '0')}1`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// ── the guest, on a phone
const guest = await (await browser.newContext({ viewport: { width: 390, height: 860 } })).newPage();
guest.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await guest.goto(`${BASE}/#/b/${token}`);
const pre = guest.locator('section', { has: guest.getByRole('heading', { name: 'Check in faster' }) });
check('the booking page invites the guest to check in faster', await pre.waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await pre.getByRole('button', { name: 'Fill in my details' }).click();
check('the main guest’s name is already filled in', (await pre.getByLabel('Full name, as on the ID card').first().inputValue()) === name);
await pre.getByLabel('ID number').first().fill(cnic(Number(stamp)));
await pre.getByRole('button', { name: 'Add another person' }).click();
await pre.getByLabel('Full name, as on the ID card').nth(1).fill(`Sara Ali ${stamp}`);
await pre.getByLabel('Relationship to you').fill('Wife');
await pre.getByLabel('Nationality').nth(1).selectOption('PK');
await pre.getByLabel('ID number').nth(1).fill(cnic(Number(stamp) + 1));
await pre.getByLabel('When do you expect to arrive?').fill('15:30');
await pre.getByLabel('Purpose of your visit').selectOption('Family visit');
const send = pre.getByRole('button', { name: 'Send my details' });
check('the details cannot be sent before the guest confirms them', await send.isDisabled());
await pre.getByLabel(/I confirm these details are correct/).check();
await send.click();
check('the guest is told the desk has the details', await pre.getByText(/Received\. The front desk has your details/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('the ID numbers come back masked, never in full', (await pre.getByText('*****-*******-1').count()) === 2 && (await guest.getByText(cnic(Number(stamp))).count()) === 0);
const chooser = guest.waitForEvent('filechooser');
await pre.getByRole('button', { name: 'Add photo: front' }).first().click();
await (await chooser).setFiles({ name: 'cnic-front.png', mimeType: 'image/png', buffer: PNG });
check('a photo of the ID card is added', await pre.getByText(/✓ Front/).waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('no sideways scroll on a phone', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await guest.screenshot({ path: `${SHOTS}/precheckin-guest.png`, fullPage: true }).catch(() => {});

// ── the front desk
const desk = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
desk.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await desk.goto(BASE);
await desk.getByLabel(/Company code/).fill('sunset'); await desk.getByLabel(/^Email/).fill('hira@sunset.local'); await desk.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await desk.locator('form button.primary').click(); await desk.getByRole('navigation').first().waitFor({ timeout: 15000 });
const today = await hira.get(`${P}/today`);
check('Today marks the arrival as "details sent"', today.arrivals.find((a) => a.reservationId === b.id)?.blockers.some((x) => x.code === 'PRE_CHECKED_IN'));
await desk.evaluate((id) => { window.location.hash = `/reservations/${id}/check-in`; }, b.id);
const offer = desk.getByRole('group', { name: 'The guest sent their details before arriving' });
check('check-in shows what the guest sent, with the ID photo', await offer.waitFor({ timeout: 15000 }).then(() => true).catch(() => false)
  && (await offer.getByText(`Sara Ali ${stamp}`).count()) === 1 && (await offer.getByRole('link', { name: 'ID front' }).count()) === 1);
await offer.getByRole('button', { name: 'Fill in from the guest’s details' }).click().catch(async () => offer.getByRole('button', { name: /Fill in from the guest/ }).click());
check('one tap fills both people with their IDs masked', (await desk.getByText(/CNIC from the guest.s details:/).count()) === 2 && (await desk.getByLabel('Full name').nth(1).inputValue()) === `Sara Ali ${stamp}`);
await desk.screenshot({ path: `${SHOTS}/precheckin-desk.png`, fullPage: true }).catch(() => {});
const bar = desk.getByRole('region', { name: 'Check in' });
await bar.getByRole('button', { name: 'Check in' }).click();
await desk.waitForTimeout(2500);
const r = await hira.get(`${P}/reservations/${b.id}`);
check('the guests are checked in from the details the guest sent', r.status === 'CHECKED_IN');
if (r.status !== 'CHECKED_IN') console.log('page says:', (await desk.locator('.ab-msg, .error, [role="alert"]').allInnerTexts()).join(' | ').slice(0, 400));
await guest.reload();
check('afterwards the guest page no longer offers to change the details', await guest.getByRole('heading', { name: 'Your booking' }).or(guest.locator('.gb-ref')).first().waitFor({ timeout: 10000 }).then(async () => (await guest.getByRole('heading', { name: 'Check in faster' }).count()) === 0).catch(() => false));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
