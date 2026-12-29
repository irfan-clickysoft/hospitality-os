// Browser test, Phase 2 D2 slice 2: on a company's sheet the manager says what the company pays for and leaves a note for the desk; a new booking for
// the company shows the instructions on its bill with a window the company pays; a booking made before them is given them by the desk from its bill;
// phone width and Urdu. The bookings are cancelled and the company archived at the end.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);
const NAME = `Billtest Mills ${tag}`;
const co = await mgr.post('/v1/companies', { name: NAME });
const bookFor = async (who) => {
  const g = await mgr.post('/v1/guests', { fullName: `${who} ${tag}`, phone: `0308${tag}${who.length}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: new Date(Date.parse(bd) + 86400000).toISOString().slice(0, 10), adults: 1, children: 0, residency: 'RESIDENT', companyId: co.id });
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'CORPORATE', lines: [{ quoteToken: q.options[0].quoteToken }] }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
  return { id: r.id, line: r.lines[0].id };
};
const before = await bookFor('Early Booker');

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let cur = null; const made = [before];
try {
  await mgr.post('/v1/auth/locale', { locale: 'en' });
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); cur = page;
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);

  // 1. the company's instructions
  await go('/reservations?tab=companies');
  await page.getByLabel('Search companies').fill(NAME);
  await page.getByRole('button', { name: new RegExp(NAME) }).click();
  const block = page.getByRole('region', { name: 'Billing instructions' });
  await block.waitFor({ timeout: 10000 });
  check('the save waits for a change', await block.getByRole('button', { name: 'Save instructions' }).isDisabled());
  await block.getByLabel('Room (with extras and discounts)').check();
  await block.getByLabel('Food and drink').check();
  await block.getByLabel('Note for the desk (optional)').fill('Quote PO number on the invoice');
  await block.getByRole('button', { name: 'Save instructions' }).click();
  await block.getByText('Billing instructions saved.').waitFor();
  const saved = await mgr.get(`/v1/companies/${co.id}/billing`);
  check('the company pays for room and food, with its note', saved.pays.join() === 'ROOM,FNB' && saved.note === 'Quote PO number on the invoice');
  if (shots) await block.screenshot({ path: `${shots}/d2b-1-instructions.png` });
  await page.keyboard.press('Escape');

  // 2. a new booking for the company: its bill shows the instructions and a window the company pays
  const after = await bookFor('Late Booker'); made.push(after);
  await go(`/reservations/${after.id}?line=${after.line}&tab=bill`);
  const note = page.getByRole('note', { name: 'Billing instructions' });
  await note.waitFor({ timeout: 15000 });
  check('the bill says what the company pays for', await note.getByText(`${NAME} pays for: Room (with extras and discounts), `).isVisible());
  check('and shows its note', await note.getByText('Quote PO number on the invoice').isVisible());
  check('nothing to apply on a booking made after them', (await note.getByRole('button', { name: 'Apply company billing' }).count()) === 0);
  const win2 = page.getByRole('listitem', { name: new RegExp(`Window 2 · ${NAME}`) });
  check('a window the company pays is open', await win2.isVisible());
  if (shots) await page.getByRole('region', { name: /Bill windows|Windows/ }).first().screenshot({ path: `${shots}/d2b-2-booking.png` }).catch(async () => page.screenshot({ path: `${shots}/d2b-2-booking.png` }));

  // 3. a booking made before them: the desk applies them
  await go(`/reservations/${before.id}?line=${before.line}&tab=bill`);
  const n2 = page.getByRole('note', { name: 'Billing instructions' });
  await n2.getByRole('button', { name: 'Apply company billing' }).waitFor({ timeout: 15000 });
  check('a booking made before says it is not applied yet', await n2.getByText(/Not applied to this booking yet/).isVisible());
  await n2.getByRole('button', { name: 'Apply company billing' }).click();
  await page.getByText('Company billing applied: window 2.').waitFor({ timeout: 10000 });
  const v = await mgr.get(`${base}/reservations/${before.id}/windows`);
  check('the earlier booking now routes room and food to the company', v.routes.map((x) => x.key).sort().join() === 'FNB,ROOM' && v.companyBilling.applied === true);

  // 4. phone width and Urdu
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  check('no sideways scroll on a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  if (shots) await page.screenshot({ path: `${shots}/d2b-3-phone.png`, fullPage: false });
  await page.setViewportSize({ width: 1366, height: 1000 });
  await page.getByRole('button', { name: 'Your profile' }).click(); await page.getByRole('button', { name: 'اردو' }).click();
  await page.getByRole('note', { name: 'بلنگ کی ہدایات' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('the instructions read in Urdu', await page.getByRole('note', { name: 'بلنگ کی ہدایات' }).getByText(`${NAME} ادا کرتی ہے`).isVisible());
  check('the page reads right to left', await page.evaluate(() => document.documentElement.dir === 'rtl'));
  if (shots) await page.getByRole('note', { name: 'بلنگ کی ہدایات' }).screenshot({ path: `${shots}/d2b-4-urdu.png` }).catch(() => {});
  await page.getByRole('button', { name: 'آپ کی پروفائل' }).click().catch(() => {}); await page.getByRole('button', { name: 'English' }).click().catch(() => {});
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/d2b-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  await mgr.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  for (const b of made) await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch((e) => console.log('cancel', e.code, e.message));
  await mgr.put(`/v1/companies/${co.id}/status`, { status: 'ARCHIVED', reason: 'Browser test company' }).catch((e) => console.log('archive', e.code, e.message));
}
console.log(fail.length ? `${fail.length} FAILED` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
