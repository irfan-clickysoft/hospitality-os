// Browser test: a cashier goes home with the drawer open, which stops the night audit. The manager counts and closes it from the Night audit page, with a reason;
// the day can then be closed. The cashier is told who closed it. The manager who counted cannot sign it off; the owner can.
// Run after scripts/reset-dev.sh, with the API started with STEP_UP_DISABLED=1. It moves Boulevard's business date back one day directly in the
// development database (DEV_DB_ADMIN_URL), so that the day can be closed at any hour.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { session, BASE, PASSWORD, addDays, book, cnic, goTab, mainNav, setLang } from './lib.mjs';
const fail = []; const check = (name, cond, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${extra}`)); if (!cond) fail.push(name); };
const shots = process.env.SHOTS; const DB = process.env.DEV_DB_ADMIN_URL ?? 'postgres://hos_admin:dev@localhost:5432/hos_dev';
const hira = await session('hira@sunset.local'), mgr = await session('manager@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
// every other drawer is closed first, so that only the one left open stands in the way
for (const x of (await mgr.get(`${P}/cashier/sessions?status=OPEN&limit=100`)).items) await mgr.post(`${P}/cashier/sessions/${x.id}/close`, { counted: '0', note: 'Closed before the test' });
const desk = `Desk ${Math.random().toString(36).slice(2, 6)}`;
await hira.post(`${P}/cashier/sessions`, { openingFloat: '5000', registerName: desk });
const today = (await mgr.get(`${P}/today`)).closing.localDate;

const setDay = (d) => execFileSync('psql', [DB, '-qc', `UPDATE property SET business_date = '${d}' WHERE id = '${pid}'`]);
setDay(today);
// a guest in the house for one night
const b = await book(mgr, pid, { name: `Drawer Guest ${desk}`, phone: `0300${String(Date.now()).slice(-7)}`, arrival: today, nights: 1 }); let room = null;
for (const x of (await mgr.get(`${P}/rooms`)).items) {
  await mgr.put(`${P}/housekeeping/rooms/${x.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
  try { await mgr.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: x.id, occupants: [{ fullName: `Drawer Guest ${desk}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Date.now() % 800), nationality: 'PK' }] }); room = x; break; } catch { /* taken or another type: try the next */ }
}
if (!room) throw new Error('No room could be used for the test guest: run scripts/reset-dev.sh first.');

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const login = async (email, viewport = { width: 1200, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click(); await mainNav(page).waitFor();
  return page;
};
// the new parts read well for everyone: axe finds nothing serious (contrast, labels, names)
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const readable = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const bad = await page.evaluate(async () => (await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => `${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`));
  check(`${name}: nothing serious for accessibility`, bad.length === 0, bad.join('; '));
};
const m = await login('manager@sunset.local');
await goTab(m, 'Night audit');
await m.getByText('Cashier sessions still open').waitFor();
// a guest who should have left opens from the list: shown on the day a guest in the house is due to leave
setDay(addDays(today, 1)); await m.reload(); await mainNav(m).waitFor(); await goTab(m, 'Night audit');
const due = m.locator('.card.blocking', { hasText: 'Guests who should have left' }); await due.waitFor();
await due.getByRole('link', { name: 'Open booking' }).first().click(); await m.waitForURL(/#\/reservations\/[0-9a-f-]{36}/);
check('a guest who should have left opens from the list', true);
setDay(addDays(today, -1));
await m.reload(); await mainNav(m).waitFor(); await goTab(m, 'Night audit');
const card = m.locator('.card.blocking', { hasText: 'Cashier sessions still open' }); await card.waitFor();
check('the list says whose drawer is open, at which desk and since when', /Hira/.test(await card.innerText()) && (await card.innerText()).includes(desk) && /open since \W?\d/.test(await card.innerText()), await card.innerText());
check('the audit cannot start', await m.getByRole('button', { name: 'Close the day' }).isDisabled().catch(() => true));
await readable(m, 'Night audit with a drawer open');
await card.getByRole('listitem').filter({ hasText: desk }).getByRole('button', { name: 'Count and close' }).click();
const sheet = m.getByRole('dialog'); await sheet.getByRole('heading', { name: /Count and close for Hira/ }).waitFor();
check('it does not say what should be in the drawer', !/5,000|Expected/.test(await sheet.innerText()));
await sheet.getByLabel('Cash you counted').fill('4500');
check('a reason is needed', await sheet.getByRole('button', { name: 'Count and close' }).isDisabled());
await sheet.getByLabel('Why are you closing it?').fill('Went home without closing it');
await readable(m, 'Closing it for the cashier');
if (shots) await m.screenshot({ path: `${shots}/opendrawer-close.png` });
await sheet.getByRole('button', { name: 'Count and close' }).click();
await sheet.getByText('Difference', { exact: true }).waitFor();
check('after counting, the difference shows', /-?PKR\s?-?500|500/.test(await sheet.innerText()), await sheet.innerText());
await sheet.getByRole('button', { name: 'Close', exact: true }).last().click();
await card.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
check('the drawer no longer stands in the way', !(await m.getByText('Cashier sessions still open').isVisible()));

// the cashier, next morning, on a phone and in Urdu too
const h = await login('hira@sunset.local', { width: 390, height: 844 });
await goTab(h, 'Cashier'); const note = h.getByRole('note').filter({ hasText: desk }); await note.waitFor();
check('the cashier is told who closed it, why, and what was counted', /counted and closed your last session/.test(await note.innerText()) && /4,500/.test(await note.innerText()) && /Went home without closing it/.test(await note.innerText()), await note.innerText());
await setLang(h, 'ur'); await h.getByRole('note').filter({ hasText: desk }).filter({ hasText: 'گن کر بند کیا' }).waitFor();
check('and in Urdu, inside the screen', await h.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
await readable(h, 'The message to the cashier');
if (shots) await h.screenshot({ path: `${shots}/opendrawer-cashier-ur.png` });
await setLang(h, 'en');

// signing off: not by whoever counted it
await goTab(m, 'Cashier'); const row = m.getByRole('button', { name: new RegExp(desk) }); await row.waitFor();
check('the list of sessions says whose drawer it was', /Hira/.test(await row.innerText()));
await row.click(); await sheet.getByText('You counted this drawer, so someone else has to review it.').waitFor();
check('whoever counted it cannot review it', (await sheet.getByRole('button', { name: 'Review session' }).count()) === 0 && /Closed by .*, not by the cashier/.test(await sheet.innerText()), await sheet.innerText());
if (shots) await m.screenshot({ path: `${shots}/opendrawer-review.png` });
const o = await login('owner@sunset.local'); await goTab(o, 'Cashier');
await o.getByRole('button', { name: new RegExp(desk) }).click();
const os = o.getByRole('dialog'); await os.getByRole('button', { name: 'Review session' }).click();
await os.getByLabel(/What did you find/).fill('500 short, asking both'); await os.getByRole('button', { name: 'Review session' }).click();
await o.getByRole('button', { name: new RegExp(desk) }).filter({ hasText: 'Reviewed' }).waitFor();
check('the owner can', true);

// a manager can also close one from the drawer itself; and the day closes
await hira.post(`${P}/cashier/sessions`, { openingFloat: '5000', registerName: `${desk} b` });
await m.reload(); await mainNav(m).waitFor(); await goTab(m, 'Cashier');
await m.getByRole('button', { name: new RegExp(`${desk} b`) }).click(); await sheet.getByRole('button', { name: /Count and close for Hira/ }).click();
await sheet.getByLabel('Cash you counted').fill('5000'); await sheet.getByLabel('Why are you closing it?').fill('Left early'); await sheet.getByRole('button', { name: 'Count and close' }).click();
await sheet.getByText('Difference', { exact: true }).waitFor(); await sheet.getByRole('button', { name: 'Close', exact: true }).last().click();
await goTab(m, 'Night audit'); await m.getByRole('heading', { name: 'Night audit' }).waitFor();
for (const i of await m.getByLabel('Reason for continuing anyway').all()) await i.fill('Checked for the test');
await m.getByRole('button', { name: 'Close the day' }).click(); await m.getByText(/The new business date is/).first().waitFor({ timeout: 30_000 }).catch(() => {});
const st = await mgr.get(`${P}/night-audit/status`);
check('the night audit then closes the day', st.businessDate === today, `business date ${st.businessDate}`);
await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED: ${fail.join('; ')}` : '\nALL PASS'); process.exit(fail.length ? 1 : 0);
