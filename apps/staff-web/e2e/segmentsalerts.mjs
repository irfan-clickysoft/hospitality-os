// Browser test, Phase 1 A1: a booking's market segment (chosen at booking, or filled in), and booking alerts that hold check-in until they are marked done.
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, book, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;            // a folder to keep screenshots in, when set
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(P)).businessDate;
const tag = String(Date.now()).slice(-7);
const later = await book(hira, pid, { name: `Segment Guest ${tag}`, phone: `0301${tag}`, arrival: addDays(bd, 15), nights: 2 });
const today = await book(hira, pid, { name: `Alert Guest ${tag}`, phone: `0302${tag}`, arrival: bd, nights: 1 });
check('a booking made without choosing gets a segment from its source', (await hira.get(`${P}/reservations/${later.id}`)).marketSegment === 'LEISURE');

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill('hira@sunset.local'); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();

// 1. the new-booking sheet offers the segment, on automatic, following the source
await page.evaluate(() => { window.location.hash = '/reservations?tab=bookings&new=1'; });
const sheet = page.getByRole('dialog', { name: 'New booking' }); await sheet.waitFor();
const seg = sheet.getByLabel('Market segment');
check('the booking sheet shows the segment on automatic: individual', ((await seg.locator('option:checked').textContent()) ?? '').includes('Automatic: Individual / leisure'));
await sheet.getByLabel('Booked via').selectOption('OTA_AGODA');
check('an OTA source makes it an OTA booking', ((await seg.locator('option:checked').textContent()) ?? '').includes('Automatic: Online travel agency'));
check('every segment in use can be chosen instead', (await seg.locator('option').count()) === (await hira.get('/v1/market-segments')).items.length + 1);
if (shots) await sheet.screenshot({ path: `${shots}/1-new-booking-segment.png` });
await page.keyboard.press('Escape');

// 2. on the booking: change the segment from the side panel, add an alert
await page.goto(`${BASE}/#/reservations/${today.id}`);
const rail = page.getByLabel('Market segment').first(); await rail.waitFor();
check('the booking page shows its segment', ((await rail.locator('option:checked').textContent()) ?? '') === 'Individual / leisure');
await rail.selectOption('CORPORATE');
await page.waitForTimeout(800);
check('changing it saves it', (await hira.get(`${P}/reservations/${today.id}`)).marketSegment === 'CORPORATE');
await page.getByText('Add alert', { exact: true }).first().click();
await page.getByLabel('Pops up at').selectOption('CHECK_IN');
await page.getByLabel('What should the desk do?').fill(`Collect the company letter ${tag}`);
await page.getByRole('button', { name: 'Add alert' }).click();
const listed = page.getByRole('region', { name: 'Alerts' }).getByRole('listitem').filter({ hasText: `Collect the company letter ${tag}` });
await listed.waitFor();
check('the alert is listed on the booking, with who added it', (await listed.textContent()).includes('Added by Hira Malik'));
check('and the box is empty for the next one', (await page.getByLabel('What should the desk do?').inputValue()) === '');
if (shots) await page.screenshot({ path: `${shots}/2-booking-alert.png` });

// 3. check-in: the alert pops up, and check-in waits until it is marked done
await page.goto(`${BASE}/#/reservations/${today.id}/check-in?line=${today.line}`);
const due = page.getByRole('alert').filter({ hasText: 'Before check-in' }); await due.waitFor();
check('the alert pops up at check-in', (await due.textContent()).includes(`Collect the company letter ${tag}`));
const confirm = page.getByRole('button', { name: 'Check in', exact: true });
check('check-in cannot be confirmed until it is done', (await confirm.getAttribute('aria-disabled')) === 'true');
check('the action bar says why', (await page.getByRole('status').filter({ hasText: 'Alerts to mark done' }).count()) > 0);
if (shots) await page.screenshot({ path: `${shots}/3-check-in-alert.png` });
await due.getByRole('button', { name: 'Done' }).click();
await due.waitFor({ state: 'detached', timeout: 10000 });
check('once done it goes, and who did it is kept', (await hira.get(`${P}/reservations/${today.id}/alerts`)).items[0].state === 'DONE');
check('the action bar no longer asks for it', (await page.getByRole('status').filter({ hasText: 'Alerts to mark done' }).count()) === 0);

// 4. the list itself, under Administration: the owner manages it for the whole business
const manager = await browser.newPage({ viewport: { width: 1366, height: 900 } });
manager.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
await manager.goto(BASE);
await manager.getByLabel(/Company code/).fill('sunset'); await manager.getByLabel(/Email/).fill('owner@sunset.local'); await manager.getByLabel(/Password/).fill(PASSWORD); await manager.getByRole('button', { name: /sign in/i }).click();
await manager.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
await manager.evaluate(() => { window.location.hash = '/admin?tab=segments'; });
await manager.getByRole('heading', { name: 'Market segments' }).waitFor();
check('the segments tab lists the business\'s segments', (await manager.getByText('Online travel agency').count()) > 0);
const fresh = manager.getByRole('group', { name: 'Add a segment' });
await fresh.getByLabel('Name', { exact: true }).fill(`Airline crew ${tag}`);
await fresh.getByRole('button', { name: 'Add a segment' }).click();
await manager.getByText(`Airline crew ${tag}`).first().waitFor();
check('the owner adds a segment, and the desk can choose it', (await hira.get('/v1/market-segments')).items.some((x) => x.name === `Airline crew ${tag}`));
if (shots) await manager.screenshot({ path: `${shots}/4-segments-tab.png`, fullPage: true });

await browser.close();
// tidy up: the two bookings give their rooms back, and the added segment is switched off
for (const r of [later, today]) await hira.post(`${P}/reservations/${r.id}/cancel`, { reason: 'Browser test booking' }).catch(() => {});
const added = (await hira.get('/v1/market-segments')).items.find((x) => x.name === `Airline crew ${tag}`);
if (added) { const owner = await session('owner@sunset.local'); await owner.patch(`/v1/market-segments/${added.code}`, { active: false }).catch(() => {}); }
if (fail.length) { console.log('FAILED', fail); process.exit(1); } console.log('all passed');
