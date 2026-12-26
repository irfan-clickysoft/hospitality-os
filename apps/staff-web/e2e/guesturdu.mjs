// Browser test: the hotel's own English texts in Urdu. A manager copies them out, pastes the Urdu back and saves; a guest who chooses Urdu reads it, and one who reads English sees no change.
import { chromium } from 'playwright';
import { session, book, addDays, BASE, PASSWORD } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);

const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate; const was = await mgr.get(`${P}/guest-info`);
const body = (x) => ({ wifi: x.wifi, whatsapp: x.whatsapp, mealTimes: x.mealTimes, parking: x.parking, goodToKnow: x.goodToKnow, rules: x.rules });
const TEA = `Tea number ${stamp} is on us.`, KEY = `Leave key ${stamp} at the desk.`;
await mgr.put(`${P}/guest-info`, { ...body(was), mealTimes: 'Breakfast: 7:30 AM to 10:30 AM\nDinner: 7:30 PM to 11:00 PM', goodToKnow: `1. ${TEA}\n2. ${KEY}` });
const b = await book(mgr, pid, { name: `Urdu Page ${stamp}`, phone: `0301${stamp}9`, arrival: addDays(bd, 30 + (Number(stamp) % 200)), nights: 2 });
const { token } = await mgr.get(`${P}/reservations/${b.id}/guest-link`);

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] }); const page = await ctx.newPage(); page.setDefaultTimeout(10_000);
const watch = (p) => p.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); }); watch(page);
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor();
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
await page.evaluate(() => { window.location.hash = '/admin?tab=guestinfo'; }); await page.getByRole('link', { name: 'Guest page in Urdu' }).last().click();
await page.getByRole('heading', { name: 'Guest page in Urdu · Sunset BnB Boulevard' }).waitFor();
check('a text without Urdu is on the list', await page.getByText(TEA, { exact: true }).isVisible());
check('a meal time has its Urdu ready, so it is not among those still in English', await page.getByText('Breakfast: 7:30 AM to 10:30 AM', { exact: true }).count() === 0);

// out with the English, back in with the Urdu
await page.getByText('Translate many at once').click(); await page.getByRole('button', { name: /^Copy \d+ texts/ }).click(); await page.getByText('Copied', { exact: true }).waitFor();
const sheet = await page.evaluate(() => navigator.clipboard.readText()); const code = (x) => sheet.split('\n').find((l) => l.endsWith(x))?.slice(0, 8);
check('each copied text has its code before it', /^\[[0-9a-f]{6}\]$/.test(code(TEA) ?? '') && /^\[[0-9a-f]{6}\]$/.test(code(KEY) ?? ''));
await page.getByLabel(/Paste the Urdu here/).fill(`${code(KEY)} چابی ${stamp} استقبالیہ پر چھوڑ دیں۔\n\n${code(TEA)} چائے نمبر ${stamp} ہماری طرف سے ہے۔\n[ffffff] کچھ اور`); await page.getByRole('button', { name: 'Put it in the boxes' }).click();
check('the Urdu lands in the right boxes', await page.getByRole('textbox', { name: TEA }).inputValue() === `چائے نمبر ${stamp} ہماری طرف سے ہے۔` && await page.getByText('2 texts filled in below. Read them, then save. Lines left out because their code is not on this page: 1.').isVisible());
await page.getByRole('button', { name: 'Save the Urdu (2)' }).click(); await page.getByText('Saved. Guests see it now.').waitFor();

const guest = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(); guest.setDefaultTimeout(10_000); watch(guest);
await guest.goto(`${BASE}/#/b/${token}`); const stay = guest.locator('#bk-stay'); await stay.waitFor();
check('in English the page is as the hotel wrote it', (await stay.innerText()).includes(TEA) && (await stay.innerText()).includes('7:30 AM to 10:30 AM'));
await guest.evaluate(() => { window.scrollTo(0, 600); document.querySelector('.bk-main').dataset.same = 'yes'; });
await guest.getByRole('button', { name: 'اردو' }).click(); await stay.getByText(`چائے نمبر ${stamp}`).waitFor(); const ur = await stay.innerText();
check("in Urdu the hotel's own texts are in Urdu too", ur.includes(`چابی ${stamp} استقبالیہ پر چھوڑ دیں۔`) && ur.includes('ناشتہ') && ur.includes('صبح 7:30 سے 10:30 بجے تک') && !ur.includes(TEA) && !ur.includes('Breakfast'));
check('changing the language keeps the page as it was: nothing opened or typed is lost', await guest.evaluate(() => document.querySelector('.bk-main').dataset.same === 'yes'));
check('nothing runs off the side', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

// a changed English text is shown in English until it is translated again; clearing a box takes the Urdu away
await mgr.put(`${P}/guest-info`, { ...body(was), mealTimes: null, goodToKnow: `${TEA}\nLeave key ${stamp} in the box.` }); await guest.reload(); await stay.getByText(`چائے نمبر ${stamp}`).waitFor();
check('a changed text is in English again, never in the old Urdu', (await stay.innerText()).includes(`Leave key ${stamp} in the box.`) && !(await stay.innerText()).includes(`چابی ${stamp}`));
await page.getByRole('button', { name: /^All texts/ }).click(); await page.getByRole('textbox', { name: TEA }).fill(''); await page.getByRole('button', { name: 'Save the Urdu (1)' }).click(); await page.getByText('Saved. Guests see it now.').waitFor();
await guest.reload(); await stay.getByText(TEA).waitFor(); check('a cleared box brings the English back', true);

await mgr.put(`${P}/guest-info`, body(was)); await mgr.post(`${P}/reservations/${b.id}/cancel`, { reason: 'Browser test' }).catch(() => undefined);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); }
console.log('\nALL PASSED');
