// Browser test, US review step 2: the front desk links a guest to a company, whose rate then shows on a booking and a walk-in, and adds it to a stay already begun.
import { chromium } from 'playwright';
import { BASE, PASSWORD, authenticator, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS; const tag = String(Date.now()).slice(-7);
const hira = await session('hira@sunset.local'), owner = await session('owner@sunset.local'); await authenticator(owner);
const pid = (await hira.get('/v1/properties')).items[0].id; const co = `Northwind ${tag}`, plan = `Contract ${tag}`;
const c = await owner.post('/v1/companies', { name: co, creditLimit: '500000' });
await owner.call('PUT', `/v1/companies/${c.id}/billing`, { pays: ['ROOM'], note: 'Ask for the PO number', version: c.version });
const bar = (await owner.get(`/v1/properties/${pid}/rate-plans`)).items.find((p) => p.kind === 'BASE' && p.audience === 'PUBLIC' && p.residency !== 'NON_RESIDENT' && p.channels.includes('WALKIN'));
await owner.post(`/v1/properties/${pid}/rate-plans`, { code: `N${tag}`, name: plan, audience: 'CORPORATE', channels: ['CORPORATE'], companyIds: [c.id], sortOrder: 90, derive: { parentPlanId: bar.id, type: 'PERCENT', value: -1200 } });
const word = () => Array.from({ length: 9 }, () => 'bcdfghjklmnpqrstvwxz'[Math.floor(Math.random() * 20)]).join(''); const who = `${word()} ${word()}`, late = `${word()} ${word()}`;
const g = await hira.post('/v1/guests', { fullName: who, phone: `0306-${tag}`, nationality: 'PK' });
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage(); page.setDefaultTimeout(15_000);
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
const shot = (n) => (shots ? page.screenshot({ path: `${shots}/deskcompany-${n}.png` }) : null);
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill('hira@sunset.local'); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);
const box = page.getByRole('dialog');

// 2.1: the guest is linked by the company's name
await go('/guests'); await page.getByRole('searchbox').first().fill(who); await page.getByText(who).first().click();
await box.getByLabel('Company', { exact: false }).first().selectOption({ label: co }); await box.getByText(/^Saved/).first().waitFor(); await shot('1-guest');
check('the front desk links a guest to the company', (await hira.get(`/v1/guests/${g.id}`)).companyId === c.id);

// 2.2: their booking opens with the company and its rate
await go('/today'); await go(`/reservations?tab=bookings&new=1&guest=${g.id}`);
await page.waitForFunction((id) => [...document.querySelectorAll('[role=dialog] select')].some((s) => s.value === id), c.id); check('the company is filled in on a new booking', true);
await box.getByRole('button', { name: 'Check availability' }).click(); await box.getByText(`Rate for ${co}`).first().waitFor(); check('its rate is shown and named', true); await shot('2-rates');
// another guest's booking: the company's prices are offered once the guest is known
await go('/today'); await go('/reservations?tab=bookings&new=1'); await box.getByRole('button', { name: 'Check availability' }).click();
await box.locator('button[aria-label="One room more"]:enabled').first().click(); check('without a company its rate is not shown', await box.getByText(`Rate for ${co}`).count() === 0);
await box.locator('.card.inner.row.between button.primary').click(); await box.getByLabel('Find a returning guest').fill(who).catch(async () => box.getByRole('searchbox').fill(who));
await box.getByRole('button', { name: new RegExp(who) }).click(); await box.getByText(`${who} works for ${co}`).waitFor(); await shot('3-works-for');
await box.getByRole('button', { name: `Show the prices for ${co}` }).click(); await box.getByText(`Rate for ${co}`).first().waitFor();
await box.locator('.guestcard, .card').filter({ hasText: `Rate for ${co}` }).first().locator('button[aria-label="One room more"]').click();
await box.locator('.card.inner.row.between button.primary').click(); await box.getByRole('button', { name: `Book for ${who}` }).click();
check('nothing more is offered once the prices are the company\'s', await box.getByText(`works for ${co}`).count() === 0);
await box.getByRole('button', { name: /Confirm booking|Book/ }).last().click(); await box.getByText(/SS|-R|✓/).first().waitFor(); await shot('4-booked');

// 2.3: a walk-in for the same guest starts with the company and its rate
await go('/today'); await go(`/reservations?tab=bookings&new=walkin&guest=${g.id}`); const sheet = page.getByRole('dialog', { name: /Walk-in/i });
await sheet.getByText(`(Rate for ${co})`).waitFor(); check('a walk-in starts with the company\'s rate', (await sheet.getByLabel('Company', { exact: false }).inputValue()) === c.id); await shot('5-walkin');

// 2.4: a guest in the house says who they came for
const day = (await hira.get(`/v1/properties/${pid}/rack?days=1`)); const free = day.roomTypes.find((t) => t.availability[0].available > 0);
const stay = await hira.post(`/v1/properties/${pid}/front-desk/walk-ins`, { guest: { fullName: late, phone: `0307-${tag}`, nationality: 'PK' }, roomTypeId: free.id, nights: 2, adults: 1, occupants: [{ fullName: late, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: '3520212345671', nationality: 'PK' }] }, { 'idempotency-key': `dc-${tag}-1` });
await go(`/reservations/${stay.id}`); await page.getByRole('button', { name: 'Add a company' }).click();
await box.getByRole('combobox').first().selectOption({ label: co }); await box.getByText(new RegExp(`${plan}, 2 night`)).waitFor(); await shot('6-preview');
check('who pays is told before saving', await box.getByText(new RegExp(`${co} pays on window 2`)).isVisible());
await box.getByLabel(/Why|Reason/).fill('Showed a company card'); await box.getByRole('button', { name: 'Save', exact: true }).click(); await box.getByText(`The booking is now for ${co}`).waitFor(); await shot('7-saved');
await box.getByRole('button', { name: 'Close' }).last().click(); await page.getByRole('button', { name: 'Change the company' }).waitFor(); await shot('8-page');
const now = await hira.get(`/v1/properties/${pid}/reservations/${stay.id}`);
check('the stay has the company and costs less', now.company?.id === c.id && Number(now.totalExTax.amount) < Number(stay.totalExTax.amount));
await page.setViewportSize({ width: 390, height: 844 }); await page.getByRole('button', { name: 'Change the company' }).click(); await box.getByRole('combobox').first().waitFor(); await shot('9-phone');
check('the sheet fits a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await browser.close();
if (fail.length) { console.log(`\n${fail.length} failed`); process.exit(1); } console.log('\nall passed');
