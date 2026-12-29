// Browser test, Phase 2 D6 slice 2: currencies and the guest's currency. The manager adds a currency on Administration, Currencies, with where its rate
// comes from; it is shown as having no rate today; the manager sets today's rate, then changes it with a reason; the page reads in Urdu. On a new booking,
// "Show prices in" gives the rate check in that currency at today's rate. A booking made at that rate shows the guest's currency on its page and keeps
// the rate after it changes; the desk can switch it back to rupees. Swiss francs are used so the demo's own currencies are left alone; the currency is
// switched off and the booking cancelled at the end.
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, session, setLang } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const P = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')); const base = `/v1/properties/${P.id}`;
const C = 'CHF', D = addDays(P.businessDate, 120);
const mine = async () => (await mgr.get(`${base}/currencies`)).items.find((c) => c.currency === C);
// a run earlier today leaves the currency switched off with a rate: start from a currency that is on
const before = await mine();
if (before?.status === 'OFF') await mgr.patch(`${base}/currencies/${C}`, { status: 'ACTIVE', version: before.version });
const already = before?.today ?? null;
let booking = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let page;
try {
  page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };

  // 1. the manager adds the currency, with where its rate comes from
  await go('/admin?tab=currencies');
  await page.getByRole('heading', { name: 'Currencies and exchange rates' }).waitFor();
  check('it says guests are charged in rupees', await page.getByText('Guests are always charged in PKR.', { exact: false }).isVisible());
  const row = page.getByRole('row').filter({ has: page.getByRole('rowheader', { name: new RegExp(`^${C}`) }) });
  if (!before) {
    await page.getByRole('button', { name: 'Add a currency' }).click();
    const form = page.getByRole('region', { name: 'Add a currency' });
    await form.getByLabel('Currency').selectOption(C);
    await form.getByLabel('Where the rate comes from').fill('Browser test, interbank selling rate');
    if (shots) await form.screenshot({ path: `${shots}/d6s2-add.png` });
    await form.getByRole('button', { name: 'Add' }).click(); await form.waitFor({ state: 'detached' });
  }
  await row.waitFor();
  if (!already) {
    check('a new currency has no rate today', (await row.innerText()).includes('Not set today'));
    check('and the page warns about it', await page.getByText(`No rate set today for ${C}`, { exact: false }).isVisible());
    // 2. today's rate
    await row.getByRole('button', { name: "Set today's rate" }).click();
    await row.getByLabel(/^Rate/).fill('315.5');
    await row.getByRole('button', { name: "Set today's rate" }).click();
    await page.waitForTimeout(600);
    check('the rate shows, with who set it', (await row.innerText()).includes('315.5') && (await row.innerText()).includes('PKR for 1 CHF') && /set by/.test(await row.innerText()));
  }
  // 3. a change the same day needs a reason
  await row.getByRole('button', { name: "Change today's rate" }).first().click();
  await row.getByLabel(/^Rate/).fill('320');
  const save = row.getByRole('button', { name: "Change today's rate" });
  check('no change without a reason', await save.isDisabled());
  await row.getByLabel('Why it changes').fill('Afternoon rate from the bank');
  await save.click(); await page.waitForTimeout(600);
  const txt = await row.innerText();
  check('the new rate counts, with the reason and how often it was set', txt.includes('320') && txt.includes('Afternoon rate from the bank') && /set \d+ times today/.test(txt));
  await row.getByRole('button', { name: 'Rates of the last 30 days' }).click();
  const hist = page.getByRole('region', { name: new RegExp(`Rates of the last 30 days ${C}`) });
  await hist.waitFor();
  check('the history keeps every rate', (await hist.innerText()).includes('320') && (await hist.getByRole('row').count()) >= 2);
  if (shots) await page.screenshot({ path: `${shots}/d6s2-list.png`, fullPage: true });
  await setLang(page, 'ur');
  check('the page reads in Urdu', await page.getByRole('heading', { name: 'کرنسیاں اور شرحِ مبادلہ' }).isVisible() && (await row.innerText()).includes('آج'));
  await setLang(page, 'en');

  // 4. the rate check on a new booking, in the guest's currency
  await go('/reservations?tab=bookings&new=1');
  const sheet = page.getByRole('dialog', { name: 'New booking' }); await sheet.waitFor();
  await sheet.getByLabel('Arrival').fill(D);
  await sheet.getByLabel('Nights').fill('2');
  await sheet.getByLabel('Show prices in').selectOption(C);
  check('the desk is told the bill stays in rupees', await sheet.getByText('The bill is in PKR; the amount in CHF is a guide.').isVisible());
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  const line = sheet.locator('.fxline').first(); await line.waitFor();
  const lt = await line.innerText();
  check('each option shows the total in francs at today\'s rate', /About CHF [\d,]+(\.\d\d)?/.test(lt) && lt.includes('at 320 PKR to 1 CHF'));
  if (shots) await sheet.screenshot({ path: `${shots}/d6s2-quote.png` });
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);

  // 5. a booking made at that rate keeps it
  const g = await mgr.post('/v1/guests', { fullName: 'Browser Franc Guest', nationality: 'CH' });
  const q = await mgr.post(`${base}/quotes`, { arrival: D, departure: addDays(D, 2), adults: 2, children: 0, residency: 'NON_RESIDENT', currency: C });
  const opt = q.options.find((o) => o.bookable && o.quoteToken);
  booking = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
  await mgr.post(`${base}/currencies/${C}/rates`, { rate: '325', reason: 'Evening rate' });
  await go(`/reservations/${booking.id}`);
  const gl = page.getByText("Guest's currency:", { exact: false }).first(); await gl.waitFor();
  const glt = await gl.locator('..').innerText();
  check('the booking shows the guest\'s currency at the rate they were told', glt.includes(`About ${C}`) && glt.includes('at 320 PKR to 1 CHF'));
  if (shots) await page.screenshot({ path: `${shots}/d6s2-booking.png`, fullPage: true });
  // 6. switched back to rupees
  await page.getByLabel('Show this booking in').selectOption('');
  await page.waitForTimeout(800);
  check('switched back to rupees, the line goes', (await page.getByText("Guest's currency:", { exact: false }).count()) === 0);
  check('and the booking says so', (await mgr.get(`${base}/reservations/${booking.id}`)).guestCurrency === null);
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
  if (shots && page) await page.screenshot({ path: `${shots}/d6s2-error.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  if (booking) await mgr.post(`${base}/reservations/${booking.id}/cancel`, { reason: 'Browser test' }).catch((e) => console.log('cancel', e.code));
  const c = await mine().catch(() => null);
  if (c && c.status !== 'OFF') await mgr.patch(`${base}/currencies/${C}`, { status: 'OFF', version: c.version }).catch((e) => console.log('currency off', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
