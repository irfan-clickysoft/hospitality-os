// Browser test: a booking made without choosing a room stands on the calendar, on its dates, above the rooms of its type; tapping it chooses the room, and it moves to
// that room's line. Two such bookings on the same nights do not cover each other. Run after scripts/reset-dev.sh, with the API started with STEP_UP_DISABLED=1.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { session, BASE, PASSWORD, addDays, book, mainNav, setLang } from './lib.mjs';
const fail = []; const check = (name, cond, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${extra}`)); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate; const tag = Math.random().toString(36).slice(2, 6); const phoneNo = () => `0300${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
const a = await book(mgr, pid, { name: `Anwar ${tag}`, phone: phoneNo(), arrival: addDays(bd, 3), nights: 2 });
const c = await book(mgr, pid, { name: `Bushra ${tag}`, phone: phoneNo(), arrival: addDays(bd, 4), nights: 3 });

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const login = async (viewport) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click(); await mainNav(page).waitFor();
  await page.evaluate(() => { window.location.hash = '/calendar'; }); await page.locator('.rack').waitFor();
  return page;
};
const page = await login({ width: 1300, height: 1000 });
const bar = (name, where = '.rack-row.noroom') => page.locator(`${where} .bar`, { hasText: `${name} ${tag}` });
await bar('Anwar').waitFor();
check('both bookings stand on the calendar', (await bar('Bushra').count()) === 1);
const day = async (i) => (await page.locator('.rack-head .rack-day').nth(i).boundingBox()); const box = async (n) => (await bar(n).boundingBox());
const [d3, d4, ba, bb] = [await day(3), await day(4), await box('Anwar'), await box('Bushra')];
check('from the day the guest arrives to the day they leave', Math.abs(ba.x - d3.x) < 6 && Math.abs(ba.x + ba.width - (d4.x + d4.width)) < 6, JSON.stringify([ba, d3, d4]));
check('and two on the same night are on lines of their own', Math.abs(ba.y - bb.y) > 20, JSON.stringify([ba.y, bb.y]));
check('the line says why: no room yet', (await page.locator('.rack-row.noroom').first().innerText()).includes('No room yet') && (await page.locator('.legend', { hasText: 'No room yet' }).count()) === 1);
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8'); await page.addScriptTag({ content: AXE });
const bad = await page.evaluate(async () => (await window.axe.run('.rack', { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 120)}`));
check('nothing serious for accessibility', bad.length === 0, bad.join('; '));
if (shots) await page.screenshot({ path: `${shots}/noroom.png` });

await bar('Anwar').click(); const sheet = page.getByRole('dialog'); await sheet.getByText(a.confirmationNo ?? 'BLVD-', { exact: false }).first().waitFor();
check('tapping it offers the rooms, and the booking itself', (await sheet.getByRole('button', { name: 'Open booking' }).count()) === 1);
const room = sheet.locator('.room-picker button.pick:not([disabled])').first(); await room.waitFor(); await room.click();
await sheet.getByRole('button', { name: 'Confirm' }).click(); await sheet.waitFor({ state: 'detached' });
await bar('Anwar', '.rack-row:not(.noroom)').waitFor();
check('with a room chosen, it moves to that room\'s line', (await bar('Anwar').count()) === 0 && (await bar('Bushra').count()) === 1);
await bar('Bushra').click(); await sheet.getByRole('button', { name: 'Open booking' }).click(); await page.waitForURL(new RegExp(c.id)); check('and the booking opens from there', true);

const phone = await login({ width: 390, height: 844 }); await phone.locator('.rack-row.noroom').first().waitFor();
check('on a phone the page itself does not run off the screen', (await phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)) <= 0);
if (shots) await phone.screenshot({ path: `${shots}/noroom-phone.png` });
await setLang(phone, 'ur'); await phone.evaluate(() => { window.location.hash = '/calendar'; }); await phone.getByText('کمرہ ابھی نہیں').first().waitFor(); check('and it reads in Urdu', true); await setLang(phone, 'en').catch(() => undefined);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
