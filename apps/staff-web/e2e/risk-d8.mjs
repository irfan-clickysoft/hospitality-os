// Browser test, Phase 2 D8 slice 1: no-show risk from the guest's history, the booking's source and its lead time. At Boulevard a guest books for today and
// does not come (the desk records the no-show); the same guest books again a week ahead. The new booking's view in Revenue Protect shows the risk it carried
// when it was made, with the earlier no-show as its reason. Settings show the branch's own no-show rates per source and lead time, and the new rate settings;
// a payment policy can be aimed at risk levels; the simulator shows the risk a booking would carry; the follow-up has its own steps for risky bookings.
// Then Urdu, a phone, and accessibility. At the end the new booking is cancelled (the no-show stays, as it would at a hotel) and the language put back.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { session, addDays, setLang, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.env.SHOTS ?? '.'; const stamp = Date.now().toString().slice(-6);
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const audit = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessible: ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`).join('; '));
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`no sideways scrolling: ${name}`, wide <= 1, `${wide}px`);
};

const mgr = await session('manager@sunset.local');
await mgr.post('/v1/auth/locale', { locale: 'en' });
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const name = `Risk Guest ${stamp}`;
const g = await mgr.post('/v1/guests', { fullName: name, phone: `0301${stamp}7`, nationality: 'PK' });
const bookFor = async (arrival, nights) => {
  const q = await mgr.post(`${P}/quotes`, { arrival, departure: addDays(arrival, nights), adults: 2, children: 0, residency: 'RESIDENT' });
  const opt = q.options[0]; if (!opt) return null;
  return mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `d8-${stamp}-${arrival}` });
};
// today: the guest does not come
const first = await bookFor(bd, 1);
if (!first) throw new Error('no room free today at Boulevard');
await mgr.post(`${P}/reservations/${first.id}/no-show`, { reason: 'Did not arrive (browser test)' });
// a week or more ahead: the same guest books again
let again = null;
for (let d = 7; !again && d <= 40; d += 3) again = await bookFor(addDays(bd, d), 2);
if (!again) throw new Error('no room free in the next 40 days at Boulevard');
const view = await mgr.get(`${P}/revenue-protect/bookings/${again.id}`);
check('the new booking was scored when it was made, with the earlier no-show as a reason', view.bookedRisk && view.bookedRisk.factors.some((f) => f.factor === 'PRIOR_NO_SHOW'), JSON.stringify(view.bookedRisk));
const level = view.bookedRisk?.level;
const rates = await mgr.get(`${P}/revenue-protect/no-show-rates`);
const phone = rates.bySource.find((x) => x.key === 'PHONE');
// rates count the branch's settled bookings up to today: today's no-show is in them at once
check('the branch’s rates count the no-show at once', phone && phone.noShows >= 1 && phone.total >= phone.noShows && rates.to === bd, JSON.stringify({ phone, to: rates.to }));

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const signIn = async (viewport) => {
    const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
    page.setDefaultTimeout(10_000); page.on('pageerror', (e) => check('no crash', false, e.message));
    page.on('response', (r) => { if (r.url().includes('/revenue-protect/') && r.status() >= 500) check(`no server error: ${r.url()}`, false, String(r.status())); });
    await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
    await page.evaluate((id) => localStorage.setItem('hos.property', id), pid); await page.reload();
    await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
    return page;
  };
  const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(800); };
  const page = await signIn({ width: 1280, height: 1000 });

  // ---- the booking: the risk it carried when made, and why
  await go(page, '/protect?tab=attention');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  const booked = page.locator('[data-booked-risk]');
  await booked.waitFor();
  check('the booking shows its risk when booked', await booked.getByRole('heading', { name: 'Risk when booked' }).isVisible());
  check('with its level', (await booked.getAttribute('data-booked-risk')) === level && (await booked.textContent()).includes(level === 'LOW' ? 'Low risk' : level === 'MEDIUM' ? 'Medium risk' : level === 'HIGH' ? 'High risk' : 'Critical'));
  check('and the earlier no-show as a reason, with its points', /A no-show here before\s*\(\+25\)/.test(await booked.textContent()));
  await page.screenshot({ path: `${shots}/d8-booking.png` });
  await audit(page, 'booking with its risk when booked');
  await page.getByRole('button', { name: 'Close' }).last().click();

  // ---- settings: the branch's own rates, and the settings that govern them
  await go(page, '/protect?tab=settings');
  const box = page.locator('[data-no-show-rates]');
  await box.waitFor();
  check('settings show the branch’s no-show rates', await box.getByText('No-shows at this branch').isVisible());
  const row = box.locator('[data-rate="PHONE"]');
  check('per source, with the bookings and no-shows counted', (await row.count()) === 1 && (await row.textContent()).includes(String(phone.total)) && (await row.textContent()).includes(String(phone.noShows)), await box.innerText());
  check('and per lead time', (await box.locator('[data-rate="D2_7"]').count()) === 1 && (await box.getByText('over 90 days').count()) === 1, JSON.stringify(rates.byLead));
  check('the rate settings are there', (await page.getByLabel('Days of history').inputValue()) === String(rates.historyDays) && (await page.getByLabel('Fewest bookings for a rate').inputValue()) === String(rates.minSample)
    && (await page.getByLabel('No-show rate that counts (%)').inputValue()) === String(rates.highRatePct));
  check('the new reasons can be weighted', await page.getByRole('spinbutton', { name: 'A source with many no-shows here' }).isVisible() && await page.getByRole('spinbutton', { name: 'Has stayed here before' }).isVisible());
  await page.getByLabel('Steps for').selectOption({ label: 'High risk when booked' });
  check('risky bookings have their own follow-up steps', (await page.getByLabel('Steps for').inputValue()) === 'HIGH_RISK');
  await box.scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/d8-rates.png` });
  await audit(page, 'settings with no-show rates');

  // ---- policies: one can be aimed at risk levels; the simulator shows the risk a booking would carry
  await go(page, '/protect?tab=policies');
  await page.getByRole('button', { name: 'New policy' }).click();
  const levels = page.getByRole('group', { name: 'Risk when booked:' });
  check('a policy can be aimed at risk levels', (await levels.getByRole('checkbox').count()) === 3 && await levels.getByLabel('High risk').isVisible());
  await levels.getByLabel('High risk').check();
  check('a level can be chosen', await levels.getByLabel('High risk').isChecked());
  await audit(page, 'policy with risk levels');
  await page.getByRole('button', { name: 'Close' }).last().click();
  await page.getByRole('button', { name: 'Try a booking' }).click();
  await page.getByLabel('Arrival').fill(addDays(bd, 30)); await page.getByLabel('Departure').fill(addDays(bd, 32));
  await page.getByLabel('No-show here before').check();
  await page.getByRole('button', { name: 'Try it' }).click();
  const sim = page.locator('[data-sim-risk]');
  await sim.waitFor();
  check('the simulator shows the risk such a booking would carry', ['MEDIUM', 'HIGH', 'CRITICAL'].includes(await sim.getAttribute('data-sim-risk')) && (await sim.textContent()).includes('A no-show here before'));
  await page.screenshot({ path: `${shots}/d8-simulator.png` });
  await page.getByRole('button', { name: 'Close' }).last().click();

  // ---- Urdu
  await setLang(page, 'ur');
  await go(page, '/protect?tab=settings');
  await page.locator('[data-no-show-rates]').waitFor();
  check('Urdu: the rates', (await page.locator('[data-no-show-rates] legend').innerText()) === 'اس برانچ میں نو شو' && (await page.locator('[data-no-show-rates]').innerText()).includes('کتنا پہلے بکنگ'), await page.locator('[data-no-show-rates]').innerText());
  await go(page, '/protect?tab=attention');
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await page.locator('[data-booked-risk]').waitFor();
  check('Urdu: the risk when booked and its reason', await page.getByRole('heading', { name: 'بکنگ کے وقت خطرہ' }).isVisible() && (await page.locator('[data-booked-risk]').textContent()).includes('یہاں پہلے نو شو'));
  await page.screenshot({ path: `${shots}/d8-booking-ur.png` });
  await page.getByRole('button', { name: /بند/ }).last().click().catch(() => {});
  await setLang(page, 'en');

  // ---- a phone
  const phonePage = await signIn({ width: 390, height: 844 });
  await go(phonePage, '/protect?tab=settings');
  await phonePage.locator('[data-no-show-rates]').waitFor();
  await audit(phonePage, 'phone: settings with no-show rates');
} finally {
  await browser.close();
  await mgr.post(`${P}/reservations/${again.id}/cancel`, { reason: 'Browser test booking' }).catch((e) => console.log('could not cancel the test booking', e.message));
  await mgr.post('/v1/auth/locale', { locale: 'en' });
}
console.log(fail.length ? `FAILED ${fail.length}: ${fail.join('; ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
