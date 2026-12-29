// Browser test: who the guest is at their company, a note on a preference, a VIP level given after booking, and what the desk sees on the booking.
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, book, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const bd = (await hira.get(`/v1/properties/${pid}/today`)).businessDate;
const tag = String(Date.now()).slice(-7);
const b = await book(hira, pid, { name: `Known Guest ${tag}`, phone: `0305${tag}`, arrival: addDays(bd, 60 + (Number(tag) % 200)), nights: 1, type: 'STD' });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 2 })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill('hira@sunset.local'); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);
const saved = (what, act) => Promise.all([page.waitForResponse((r) => r.url().includes(`/v1/guests/${b.guestId}${what}`) && r.request().method() !== 'GET' && r.ok()), act()]);

await go(`/guests?guest=${b.guestId}`);
const panel = page.getByRole('dialog');
await panel.getByRole('heading', { name: 'Food and drink ordered' }).waitFor();
await saved('', () => panel.getByLabel('Designation').fill('CEO'));
await panel.getByText('CEO: consider a VIP level').waitFor();
check('a top executive is pointed out, not marked by itself', (await hira.get(`/v1/guests/${b.guestId}`)).vip === false);
await saved('/vip-level', () => panel.getByRole('combobox', { name: /^VIP level/ }).selectOption({ label: 'VIP' }));
await saved('/preferences', () => panel.getByLabel('Welcome drink: black coffee, no sugar').first().check());
await saved('/preferences', () => panel.getByLabel('Parking inside the hotel', { exact: true }).check());
await panel.getByLabel(/^Parking inside the hotel: details/).fill('LEA-1234');
await saved('/preferences', () => panel.getByLabel(/^Parking inside the hotel: details/).blur());
await saved('/preferences', () => panel.getByLabel('Favourite dishes', { exact: true }).check());
await panel.getByLabel(/^Favourite dishes: details/).fill('Steak medium, biryani');
await saved('/preferences', () => panel.getByLabel(/^Favourite dishes: details/).blur());
const p = await hira.get(`/v1/guests/${b.guestId}/profile`);
check('designation and notes saved', p.designation === 'CEO' && p.preferences.find((x) => x.code === 'PARKING_INSIDE')?.note === 'LEA-1234' && p.preferences.find((x) => x.code === 'FAVOURITE_DISHES')?.note === 'Steak medium, biryani');
if (shots) { await panel.getByLabel('Designation').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/known-1-profile.png` }); await panel.getByRole('heading', { name: 'Preferences' }).scrollIntoViewIfNeeded(); await page.screenshot({ path: `${shots}/known-2-prefs.png` }); }

await go(`/reservations/${b.id}`);
const card = page.getByRole('region', { name: 'About this guest' });
await card.waitFor();
const text = await card.innerText();
check('the booking shows what is known about the guest', ['CEO', 'black coffee', 'LEA-1234', 'Steak medium'].every((x) => text.includes(x)));
check('the level given after booking asks housekeeping for the amenity', (await hira.get(`/v1/properties/${pid}/reservations/${b.id}/traces`)).items.some((x) => x.message.includes('Fruit basket')));
if (shots) await page.screenshot({ path: `${shots}/known-3-booking.png` });
await browser.close();
console.log(fail.length ? `\n${fail.length} failed` : '\nall passed');
process.exit(fail.length ? 1 : 0);
