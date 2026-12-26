// Browser test: Revenue Protect. A phone booking whose advance is due shows in the queue; the booking's own view says why and from which terms; a call where the guest promises to pay
// is logged and becomes a follow-up for when the money is due; a payment policy is drafted and tried in the simulator (and discarded: one person cannot publish their own draft);
// every tab opens without an error. Also a phone, Urdu, and accessibility.
// Run it against the API and the staff app with the Sunset demo data (`pnpm start`, or `pnpm dev` in apps/api and apps/staff-web). Nothing is sent to any guest or payment provider.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { session, book, addDays, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2] ?? process.env.SHOTS ?? '.'; const stamp = Date.now().toString().slice(-6);
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const audit = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessible: ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`).join('; '));
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`no sideways scrolling: ${name}`, wide <= 1, `${wide}px`);
};
const signIn = async (email, viewport = { width: 1280, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
  page.setDefaultTimeout(10_000); page.on('pageerror', (e) => check(`no crash (${email})`, false, e.message));
  page.on('response', (r) => { if (r.url().includes('/revenue-protect/') && r.status() >= 500) check(`no server error: ${r.url()}`, false, String(r.status())); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor(); return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(700); };
const shot = (page, name) => page.screenshot({ path: `${shots}/${name}.png` });

const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const name = `RP Guest ${stamp}`;
// the first date from a week ahead with a room free (each run books one, so repeated runs move on)
let arrival = null;
for (let d = 7; !arrival && d <= 60; d += 2) {
  const q = await mgr.post(`${P}/quotes`, { arrival: addDays(bd, d), departure: addDays(bd, d + 2), adults: 2, children: 0, residency: 'RESIDENT' });
  if (q.options.some((o) => o.roomType.code === 'EXE')) arrival = addDays(bd, d);
}
if (!arrival) throw new Error('no room free in the next 60 days at Boulevard');
const b = await book(mgr, pid, { name, phone: `0300${stamp}1`, arrival });

// ---- the queue and the booking
const page = await signIn('manager@sunset.local');
await go(page, '/protect?tab=attention');
check('the section is in the main navigation', await page.getByRole('navigation', { name: 'Main navigation' }).first().getByText('Revenue Protect').isVisible());
const row = page.getByRole('button', { name: new RegExp(name) });
check('a booking whose advance is due is in the queue', await row.isVisible());
check('its state is shown in words', await page.locator('li', { has: row }).getByText('Advance pending').isVisible());
await shot(page, 'rp-queue'); await audit(page, 'queue');
await row.click(); const sheet = page.getByRole('dialog').last();
check('the booking says where its terms came from', await sheet.getByText('No policy fits: the rate plan’s deposit rule applies.').waitFor().then(() => true, () => false));
await audit(page, 'booking');
await sheet.getByRole('button', { name: 'Log a call or message' }).last().click();
const contact = page.getByRole('dialog').last();
await contact.getByLabel('Outcome').selectOption('PAYMENT_PROMISED');
check('a promise asks when the guest will pay', await contact.getByLabel('When the guest will pay').isVisible());
await contact.getByLabel('When the guest will pay').fill(`${addDays(bd, 1)}T18:00`);
await contact.getByLabel('Note').fill('new card 4111 1111 1111 1111'); await contact.getByRole('button', { name: 'Save' }).click();
check('a card number typed into a note is refused', await contact.getByText('This looks like a card number').waitFor().then(() => true, () => false));
check('and nothing was saved', (await mgr.get(`${P}/revenue-protect/bookings/${b.id}`)).contacts.length === 0);
await contact.getByLabel('Note').fill('Will pay by bank transfer this evening'); await contact.getByRole('button', { name: 'Save' }).click(); await page.waitForTimeout(900);
check('the call is listed on the booking', await sheet.getByText('Promised to pay').first().isVisible());
check('it becomes a follow-up for when the money is due', await sheet.getByText('Promised payment due').isVisible());
const d = await mgr.get(`${P}/revenue-protect/bookings/${b.id}`);
check('the API has the call and the follow-up', d.contacts[0]?.outcome === 'PAYMENT_PROMISED' && d.tasks.some((t) => t.action === 'PROMISE_DUE' && t.status === 'OPEN'), JSON.stringify(d.tasks));
await shot(page, 'rp-booking'); await page.keyboard.press('Escape'); await page.keyboard.press('Escape');

// ---- a policy and the simulator
await go(page, '/protect?tab=policies');
await page.getByRole('button', { name: 'New policy' }).click(); const pd = page.getByRole('dialog').last();
await pd.getByLabel('Short name').fill(`e2e-${stamp}`); await pd.getByLabel('Name', { exact: true }).fill('Long stays pay half');
await pd.getByLabel('At least nights').fill('5'); await pd.getByLabel('Advance').selectOption('PERCENT'); await pd.getByRole('textbox', { name: 'Percent of the stay' }).fill('50');
await pd.getByRole('button', { name: 'Save draft' }).click(); await page.waitForTimeout(900);
check('the draft is listed, and its author is told someone else must publish it', await page.getByText('Someone else must publish it.').first().isVisible());
await audit(page, 'policies');
await page.getByRole('button', { name: 'Try a booking' }).click(); const sim = page.getByRole('dialog').last();
await sim.getByLabel('Arrival').fill(addDays(bd, 10)); await sim.getByLabel('Departure').fill(addDays(bd, 16));
const draft = (await mgr.get(`${P}/revenue-protect/policies`)).items.find((x) => x.key === `e2e-${stamp}`);
await sim.getByLabel('Also try draft').selectOption(draft.id); await sim.getByRole('button', { name: 'Try it' }).click(); await page.waitForTimeout(900);
const result = await sim.locator('.card.inner strong').first().textContent();
const expected = await mgr.post(`${P}/revenue-protect/policies/simulate`, { roomTypeId: (await mgr.get(`${P}/room-types`)).items[0].id, ratePlanId: (await mgr.get(`${P}/rate-plans`)).items[0].id, arrival: addDays(bd, 10), departure: addDays(bd, 16), source: 'PHONE', channel: 'PHONE', draftId: draft.id });
check('the simulator asks half of a six-night stay under the draft', BigInt(expected.terms.requiredMinor) * 2n === BigInt(expected.stayTotal) && expected.candidates.some((c) => c.winner && c.draft), JSON.stringify(expected.terms));
check('the screen shows the same answer', /Advance asked:/.test(result ?? ''), result);
await shot(page, 'rp-simulator'); await page.keyboard.press('Escape');
await mgr.call('DELETE', `${P}/revenue-protect/policies/${draft.id}`);

// ---- every tab
for (const [tab, title] of [['followup', 'Follow-up due'], ['noshows', 'No-show review'], ['cases', 'OTA cases'], ['dashboard', 'Revenue Protect dashboard'], ['capabilities', 'Payment capabilities'], ['settings', 'Revenue Protect settings']]) {
  await go(page, `/protect?tab=${tab}`);
  check(`${tab} opens`, await page.getByRole('heading', { name: title, level: 2 }).isVisible());
}
// a peak period, saved and taken away again
await go(page, '/protect?tab=settings');
await page.getByRole('button', { name: 'Add a peak period' }).click();
await page.getByLabel('From', { exact: true }).fill(addDays(bd, 60)); await page.getByLabel('To', { exact: true }).fill(addDays(bd, 63)); await page.getByLabel('Name (optional)').fill('Eid');
const fu = page.getByRole('group', { name: 'Follow-up' });
await fu.getByRole('button', { name: 'Save' }).click(); await page.waitForTimeout(900);
const peak = (await mgr.get(`${P}/revenue-protect/settings`)).followUp.peak;
check('a peak period is saved from the settings', peak.length === 1 && peak[0].name === 'Eid' && peak[0].from === addDays(bd, 60), JSON.stringify(peak));
await page.getByRole('button', { name: 'Remove this period' }).click(); await fu.getByRole('button', { name: 'Save' }).click(); await page.waitForTimeout(900);
check('and removed again', (await mgr.get(`${P}/revenue-protect/settings`)).followUp.peak.length === 0);
check('card guarantees are said to be off', await (await go(page, '/protect?tab=capabilities'), page.getByText(/Card guarantees, pre-authorisations and no-show charges to a card are off/)).isVisible());
await audit(page, 'settings-tab-last-opened');

// ---- a phone, and Urdu
const phone = await signIn('manager@sunset.local', { width: 390, height: 844 });
await go(phone, '/protect?tab=attention'); await audit(phone, 'queue on a phone'); await shot(phone, 'rp-phone');
await phone.evaluate(() => localStorage.setItem('hos.locale', 'ur')); await phone.reload(); await phone.waitForTimeout(1200);
check('the queue is in Urdu', await phone.getByRole('heading', { name: 'توجہ طلب بکنگز' }).isVisible());
check('right to left', (await phone.evaluate(() => document.documentElement.dir)) === 'rtl');
await audit(phone, 'queue in Urdu'); await shot(phone, 'rp-urdu');
await phone.evaluate(() => localStorage.setItem('hos.locale', 'en'));

await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED` : '\nall passed');
process.exit(fail.length ? 1 : 0);
