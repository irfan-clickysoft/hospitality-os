// Browser test: the manager fills in the branch's guest information (Wi-Fi, WhatsApp, meal times); the guest's booking page shows it, with the Wi-Fi
// only once the guest has checked in. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, cnic } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const NET = `Sunset-Guest-${stamp}`, PW = `pw${stamp}x`;
const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;

// the manager fills it in
const page = await (await browser.newContext({ viewport: { width: 1280, height: 1300 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
await page.evaluate(() => { window.location.hash = '/admin?tab=guestinfo'; });
await page.getByRole('heading', { name: /Guest information · Sunset BnB Boulevard/ }).waitFor({ timeout: 15000 });
await page.getByRole('button', { name: 'Add a Wi-Fi network' }).click();
await page.getByLabel('Where (optional)').last().fill('Rooms');
await page.getByLabel('Network name').last().fill(NET);
await page.getByLabel('Password (empty if open)').last().fill(PW);
await page.getByLabel('Front desk WhatsApp number').fill('0300 1112223');
await page.getByLabel(/^Meal times/).fill('Breakfast 7:30–10:30 am in the dining hall');
for (const old = page.locator('.rule-name'); await old.count();) { await old.first().click(); await page.locator('.rule-edit').getByRole('button', { name: 'Remove' }).click(); }
for (const rule of ['No smoking in rooms', 'Visitors until 10 pm']) { await page.getByRole('button', { name: 'Add a rule' }).click(); await page.getByLabel('Rule', { exact: true }).fill(rule); }
await page.getByRole('button', { name: 'Save guest information' }).click();
check('the manager saves it', await page.getByText('Saved. Guests see it straight away.').waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
check('the password is hidden on screen until asked for', (await page.getByLabel('Password (empty if open)').last().getAttribute('type')) === 'password');
await page.screenshot({ path: process.env.SHOT_ADMIN ?? '/tmp/guestinfo-admin.png', fullPage: true }).catch(() => {});

// a guest arriving today
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
await sana.put(`${P}/housekeeping/rooms/${rooms['104']}/status`, { status: 'CLEAN' }).catch(() => {});
const b = await book(hira, pid, { name: `Info Guest ${stamp}`, phone: `0300${stamp}5`, arrival: bd, type: 'STD', nights: 1 });
const { token } = await hira.get(`${P}/reservations/${b.id}/guest-link`);
const guest = await (await browser.newContext({ viewport: { width: 390, height: 900 } })).newPage();
guest.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await guest.goto(`${BASE}/#/b/${token}`);
const rules = guest.locator('#bk-rules');
const stay = guest.locator('section', { has: guest.getByRole('heading', { name: 'During your stay' }) });
check('before arrival the page shows meal times and house rules', await stay.getByText('Breakfast 7:30–10:30 am in the dining hall').waitFor({ timeout: 15000 }).then(() => true).catch(() => false)
  && (await rules.getByText(/Visitors until 10 pm/).count()) > 0);
check('and a WhatsApp button for the front desk', (await guest.locator('.bk-ticket').getByRole('link', { name: 'WhatsApp' }).getAttribute('href')) === 'https://wa.me/923001112223');
check('but not the Wi-Fi yet: it says it comes at check-in', (await stay.getByText('The Wi-Fi name and password appear here once you have checked in.').count()) === 1 && (await guest.getByText(PW).count()) === 0);

// checked in: the Wi-Fi appears
await hira.post(`${P}/reservations/${b.id}/payments`, { method: 'CARD_SLIP', kind: 'DEPOSIT', amount: '5000', reference: `RRN${stamp}`, approvalCode: 'A1', cardLast4: '4242' }, { 'idempotency-key': `gi-${stamp}` });
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms['104'], occupants: [{ fullName: `Info Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3)) + 7), nationality: 'PK' }] });
await guest.reload();
check('once checked in the guest sees the network and password', await stay.getByText(NET).waitFor({ timeout: 15000 }).then(() => true).catch(() => false) && (await stay.getByText(PW).count()) === 1);
check('with a button to copy the password', (await stay.getByRole('button', { name: 'Copy' }).count()) === 1);
check('no sideways scroll on a phone', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await guest.screenshot({ path: process.env.SHOT_GUEST ?? '/tmp/guestinfo-guest.png', fullPage: true }).catch(() => {});
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
