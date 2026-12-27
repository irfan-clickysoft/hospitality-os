// Browser test, Phase 2 D1: the owner adds a package (breakfast for each adult) on the Rates page and has a rate include it; the desk sees "Includes: Breakfast"
// when it searches for rooms and on the booking made; the guest's booking page says what is and is not included. It tidies up after itself.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, addDays, mainNav } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const owner = await session('owner@sunset.local'); const manager = await session('manager@sunset.local');
await owner.post('/v1/auth/locale', { locale: 'en' });
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = (await owner.get('/v1/me/properties')).items.find((p) => p.id === pid).businessDate;
const plans = (await owner.get(`${base}/rate-plans`)).items.filter((p) => p.status === 'ACTIVE');
const plan = plans.find((p) => p.code === 'BAR') ?? plans[0];
const tag = String(Date.now()).slice(-5); const code = `E2E${tag}`; const name = `Breakfast test ${tag}`;
const stay = addDays(bd, 25);
let pkgId = null; const before = (await owner.get(`${base}/rate-plans/${plan.id}/packages`)).packageIds; const made = []; let cur = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); cur = page;
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await mainNav(page).waitFor();
  const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);

  // 1. a package with one part: breakfast for each adult, taken out of the room price and charged as food
  await go('/admin?tab=rates');
  const pk = page.getByRole('region', { name: 'Packages' });
  await pk.waitFor();
  await pk.getByRole('button', { name: 'Add a package' }).click();
  await pk.getByLabel('Code', { exact: true }).fill(code);
  await pk.getByLabel('Name', { exact: true }).fill(name);
  await pk.getByLabel('Part', { exact: true }).fill('Breakfast');
  await pk.getByLabel('Charged as').selectOption('FNB');
  await pk.getByLabel('Part of the rate').fill('1500');
  await pk.getByLabel(/^Per/).selectOption('PER_ADULT');
  await pk.getByLabel(/Not included/).fill('Lunch and dinner');
  await pk.getByRole('button', { name: 'Save package' }).click();
  await pk.getByRole('listitem', { name }).waitFor();
  pkgId = (await owner.get(`${base}/packages`)).items.find((p) => p.code === code)?.id;
  check('the package is listed with its part', !!pkgId && await pk.getByRole('listitem', { name }).getByText(/Breakfast \(1500\.00 adult\)/).isVisible());

  // 2. the rate includes it; the rate's price stays as it was
  const priceBefore = (await owner.post(`${base}/quotes`, { arrival: stay, departure: addDays(stay, 1), adults: 2, channel: 'PHONE' })).options.find((o) => o.plan.id === plan.id)?.totalExTax.amount;
  const pp = page.getByRole('region', { name: `This rate includes: ${plan.name}` });
  if (!(await pp.isVisible())) await page.getByRole('button', { name: plan.name, exact: true }).click();
  await pp.getByLabel(new RegExp(name)).check();
  await page.waitForTimeout(600);
  check('the rate includes the package', (await owner.get(`${base}/rate-plans/${plan.id}/packages`)).packageIds.includes(pkgId));
  await pk.getByRole('listitem', { name }).getByText(plan.name).waitFor({ timeout: 5000 }).catch(() => {});
  check('the list of packages shows the rate at once', await pk.getByRole('listitem', { name }).getByText(plan.name).isVisible());
  const q = (await owner.post(`${base}/quotes`, { arrival: stay, departure: addDays(stay, 1), adults: 2, channel: 'PHONE' })).options.find((o) => o.plan.id === plan.id);
  check('the price of the rate does not change', q?.totalExTax.amount === priceBefore);
  check('the quote says what the rate includes and leaves out', q?.plan.includes?.includes('Breakfast') && q?.plan.excludes?.includes('Lunch and dinner'));
  if (shots) await page.screenshot({ path: `${shots}/d1-1-rates.png`, fullPage: true });

  // 3. searching for rooms, the desk sees it
  await go('/reservations');
  await page.getByRole('button', { name: 'New booking' }).first().click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Arrival').fill(stay);
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  const card = sheet.locator('.card.inner:has(tbody)').filter({ hasText: plan.name }).filter({ hasText: 'Includes: Breakfast' }).first();
  await card.waitFor({ timeout: 15000 });
  check('the room search shows what the rate includes', await card.getByText(/Not included: .*Lunch and dinner/).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1-2-search.png` });
  await page.keyboard.press('Escape').catch(() => {});

  // 4. a booking on the rate carries it, and its page says so
  const g = await owner.post('/v1/guests', { fullName: `Package Guest ${tag}`, phone: `0333${String(Date.now()).slice(-7)}`, nationality: 'PK' });
  const r = await owner.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.quoteToken }] }, { 'idempotency-key': `e2e-pkg-${tag}` });
  made.push(r.id);
  await go(`/reservations/${r.id}`);
  await page.getByRole('heading', { name: `Package Guest ${tag}` }).waitFor({ timeout: 15000 });
  check('the booking shows what its rate includes', await page.locator('.linecard').getByText(/Includes: Breakfast/).first().isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1-3-booking.png` });
} catch (e) { console.log('ERROR', e.message.split('\n').slice(0, 3).join(' | ')); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/d1-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  for (const id of made) await manager.post(`${base}/reservations/${id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch((e) => console.log('tidy', e.message));
  await owner.put(`${base}/rate-plans/${plan.id}/packages`, { packageIds: before }).catch((e) => console.log('tidy', e.message));
  if (pkgId) { const p = (await owner.get(`${base}/packages`)).items.find((x) => x.id === pkgId); if (p) await owner.patch(`${base}/packages/${pkgId}`, { status: 'INACTIVE', version: p.version }).catch((e) => console.log('tidy', e.message)); }
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
