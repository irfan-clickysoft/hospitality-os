// Browser test, Phase 2 D6 slice 1: pricing rules. The manager writes an occupancy rule on Administration, Pricing rules; it waits as a draft (the manager
// is told a different manager approves it, and has no Approve button); the owner approves it; the New booking rate check shows it on each night it moved,
// with how full the hotel was; Urdu; the manager switches it off. The rule moves only a rate made for the run, on two nights months ahead, so nobody
// else's prices change; the rate is switched off at the end.
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, session, setLang } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local'), own = await session('owner@sunset.local');
const P = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')); const base = `/v1/properties/${P.id}`;
const tag = String(Date.now()).slice(-6);
const PLAN = `Rule rate ${tag}`, RULE = `Busy test ${tag}`, D = addDays(P.businessDate, 150);
const plan = await mgr.post(`${base}/rate-plans`, { code: `PR${tag.slice(-4)}`, name: PLAN, residency: 'RESIDENT' });
const types = (await mgr.get(`${base}/room-types`)).items.filter((x) => x.status === 'ACTIVE');
await mgr.put(`${base}/rate-plans/${plan.id}/base-rates`, { items: types.map((x) => ({ roomTypeId: x.id, amount: '9000', extraAdult: '2000', extraChild: '1000' })) });
const ruleId = async () => (await mgr.get(`${base}/pricing-rules`)).items.find((r) => r.name === RULE)?.id;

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

  // 1. the manager writes the rule: a draft
  await go('/admin?tab=pricing');
  await page.getByRole('heading', { name: 'Pricing rules' }).first().waitFor();
  await page.getByRole('button', { name: 'New rule' }).click();
  const form = page.getByRole('region', { name: 'New rule' });
  await form.getByLabel('Name').fill(RULE);
  await form.getByLabel('When at least this % of rooms is sold').fill('0');
  await form.getByLabel('How much (%)').fill('20');
  await form.getByLabel('First night').fill(D); await form.getByLabel('Last night').fill(addDays(D, 1));
  check('no rate chosen moves every public rate', await form.getByText('None chosen: every public rate.', { exact: false }).isVisible());
  await form.getByLabel(new RegExp(PLAN)).check();
  if (shots) await form.screenshot({ path: `${shots}/d6s1-form.png` });
  await form.getByRole('button', { name: 'Save as draft' }).click(); await form.waitFor({ state: 'detached' });
  const row = page.getByRole('row').filter({ hasText: RULE });
  await row.waitFor();
  check('it waits for approval', (await row.innerText()).includes('Waiting for approval'));
  check('the manager is told a different manager approves it', (await row.innerText()).includes('You wrote this rule, so a different manager approves it.'));
  check('and has no Approve button', (await row.getByRole('button', { name: 'Approve' }).count()) === 0);
  check('it says what it does', (await row.innerText()).includes('When 0% or more of rooms is sold: up 20%') && (await row.innerText()).includes(PLAN));
  const id = await ruleId();
  check('nothing moves while it is a draft', (await mgr.post(`${base}/quotes`, { arrival: D, departure: addDays(D, 2), adults: 2, channel: 'PHONE' })).options.find((o) => o.plan.id === plan.id).nights[0].room === '9000.00');

  // 2. the owner approves it; the manager sees it live
  await own.post(`${base}/pricing-rules/${id}/approve`);
  await go('/admin?tab=today'); await go('/admin?tab=pricing');
  await row.waitFor();
  check('live, approved by the owner', /Live/.test(await row.innerText()) && /approved by/.test(await row.innerText()));
  if (shots) await page.screenshot({ path: `${shots}/d6s1-list.png`, fullPage: true });
  await setLang(page, 'ur');
  const rowUr = page.getByRole('row').filter({ hasText: RULE });
  check('the list reads in Urdu', (await rowUr.innerText()).includes('لاگو') && (await rowUr.innerText()).includes('جب 0% یا زیادہ کمرے بک ہوں: 20% اوپر'));
  await setLang(page, 'en');

  // 3. the rate check on a new booking shows it on each night it moved
  await go('/reservations?tab=bookings&new=1');
  const sheet = page.getByRole('dialog', { name: 'New booking' }); await sheet.waitFor();
  await sheet.getByLabel('Arrival').fill(D);
  await sheet.getByLabel('Nights').fill('3');
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  const opt = sheet.locator('.card.inner').filter({ hasText: PLAN }).first();
  await opt.waitFor();
  const text = await opt.locator('table').innerText();
  check('two nights show the rule with how full the hotel was', (text.match(new RegExp(`${RULE}: \\+PKR\\s?1,800 \\(\\d+% sold\\)`, 'g')) ?? []).length === 2);
  const rows = await opt.locator('tbody tr').allInnerTexts();
  check('and the night after it is not moved', rows.length === 3 && rows[0].includes('10,800') && rows[1].includes('10,800') && rows[2].includes('9,000') && !rows[2].includes(RULE));
  if (shots) await opt.screenshot({ path: `${shots}/d6s1-quote.png` });
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);

  // 4. switched off
  await go('/admin?tab=pricing');
  await row.getByRole('button', { name: 'Switch off' }).click();
  await row.getByPlaceholder('Why it is switched off').fill('Browser test over');
  await row.getByRole('button', { name: 'Switch off' }).click();
  await page.waitForTimeout(600);
  check('switched off, with the reason', /Switched off/.test(await row.innerText()) && (await row.innerText()).includes('Browser test over'));
  check('prices are back', (await mgr.post(`${base}/quotes`, { arrival: D, departure: addDays(D, 2), adults: 2, channel: 'PHONE' })).options.find((o) => o.plan.id === plan.id).nights[0].room === '9000.00');
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
  if (shots && page) await page.screenshot({ path: `${shots}/d6s1-error.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  const id = await ruleId().catch(() => null);
  const r = id ? (await mgr.get(`${base}/pricing-rules`)).items.find((x) => x.id === id) : null;
  if (r && r.status !== 'OFF') await mgr.post(`${base}/pricing-rules/${id}/switch-off`, { reason: 'Browser test cleanup' }).catch((e) => console.log('rule off', e.code));
  const pl = await mgr.get(`${base}/rate-plans/${plan.id}`).catch(() => null);
  if (pl) await mgr.patch(`${base}/rate-plans/${plan.id}`, { status: 'INACTIVE', version: pl.version }).catch((e) => console.log('plan off', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
