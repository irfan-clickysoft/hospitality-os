// Browser test, Phase 2 D7 slice 1: branch set-up shared across the group. The owner makes a rate at Boulevard and copies it to Creek from the Rates
// screen: first what would change, then the copy. At Creek the rate is there switched off; the owner shows switched-off rates and switches it on. On
// Administration, "Copy from another branch" shows what copying Boulevard's set-up to Creek would change, without copying it (the demo's Creek is left
// as it is). The page reads in Urdu. The test rate is switched off at both branches at the end; a rate cannot be deleted, so it stays, switched off.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, setLang } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const own = await session('owner@sunset.local');
const props = (await own.get('/v1/me/properties')).items;
const B = props.find((p) => p.name.endsWith('Boulevard')), C = props.find((p) => p.name.endsWith('Creek'));
const code = 'BRCOPY';
const planAt = async (p) => (await own.get(`/v1/properties/${p.id}/rate-plans`)).items.find((x) => x.code === code);
// the test rate at Boulevard, with a price for the standard room type both branches have
let src = await planAt(B);
if (!src) src = await own.post(`/v1/properties/${B.id}/rate-plans`, { code, name: 'Browser copy test', mealPlan: 'BREAKFAST', minLos: 2, residency: 'ANY' });
else if (src.status !== 'ACTIVE') src = await own.patch(`/v1/properties/${B.id}/rate-plans/${src.id}`, { status: 'ACTIVE', version: src.version });
const bTypes = (await own.get(`/v1/properties/${B.id}/room-types`)).items.filter((t) => t.status === 'ACTIVE');
const cCodes = new Set((await own.get(`/v1/properties/${C.id}/room-types`)).items.filter((t) => t.status === 'ACTIVE').map((t) => t.code));
const shared = bTypes.find((t) => cCodes.has(t.code));
await own.put(`/v1/properties/${B.id}/rate-plans/${src.id}/base-rates`, { items: [{ roomTypeId: shared.id, amount: '17500', extraAdult: '2000', extraChild: '1000' }] });
const already = await planAt(C);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let page;
try {
  page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const branch = async (name) => { const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: name }); await page.waitForTimeout(500); };
  const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(500); };

  // 1. at Boulevard, the rate is copied to Creek: first what would change
  await branch('Sunset BnB Boulevard');
  await go('/admin?tab=rates');
  await page.getByRole('button', { name: 'Browser copy test' }).click();
  const card = page.getByLabel('Copy this rate to other branches'); await card.waitFor();
  await card.getByRole('button', { name: 'Copy to branches' }).click();
  await card.getByLabel('Sunset BnB Creek').check();
  await card.getByRole('button', { name: 'Show what would change' }).click();
  const at = card.locator('.card').filter({ hasText: 'Sunset BnB Creek' }); await at.waitFor();
  const preview = await at.innerText();
  check('the preview says whether the rate is new at Creek', already ? /Changes|Already the same/.test(preview) : preview.includes('New there') && preview.includes('Starts switched off.'));
  check('and the price it would take, by room type', already ? true : preview.includes('PKR 17,500'));
  check('nothing is copied by the preview', (await planAt(C))?.id === already?.id);
  if (shots) await card.screenshot({ path: `${shots}/d7s1-preview.png` });
  if (await card.getByRole('button', { name: 'Copy now' }).isEnabled()) {
    await card.getByRole('button', { name: 'Copy now' }).click();
    await card.getByText(/Copied\. Each branch switches a new rate on/).waitFor();
  }
  const copied = await planAt(C);
  check('the rate is at Creek', !!copied && copied.name === 'Browser copy test');

  // 2. at Creek the copied rate is switched off until switched on there
  if (copied.status === 'ACTIVE') await own.patch(`/v1/properties/${C.id}/rate-plans/${copied.id}`, { status: 'INACTIVE', version: copied.version });
  await branch('Sunset BnB Creek');
  await go('/admin?tab=rates');
  const showOff = page.getByLabel(/Show switched-off rates/); await showOff.waitFor();
  check('Creek offers to show its switched-off rates', await showOff.isVisible());
  await showOff.check();
  await page.getByRole('button', { name: 'Browser copy test · off' }).click();
  await page.getByText('This rate is switched off: it is not offered to anyone.').waitFor();
  if (shots) await page.screenshot({ path: `${shots}/d7s1-off.png` });
  await page.getByRole('button', { name: 'Switch on' }).click();
  await page.getByRole('button', { name: 'Browser copy test', exact: true }).waitFor();
  check('switched on at Creek', (await planAt(C)).status === 'ACTIVE');

  // 3. Administration: what copying Boulevard's set-up to Creek would change, without copying
  await go('/admin?tab=copy-settings');
  await page.getByRole('heading', { name: 'Copy from another branch' }).waitFor();
  await page.getByRole('combobox', { name: 'Copy from' }).selectOption({ label: 'Sunset BnB Boulevard' });
  await page.getByRole('button', { name: 'Show what would change' }).click();
  const res = page.getByLabel('What would change'); await res.waitFor();
  const rt = await res.innerText();
  check('each part says what would change', ['Room types', 'Extras', 'Packages', 'House policies'].every((x) => rt.includes(x)));
  check('and the copy is offered to Creek', await page.getByRole('button', { name: 'Copy to Sunset BnB Creek' }).count() === 1);
  if (shots) await page.screenshot({ path: `${shots}/d7s1-settings.png`, fullPage: true });
  await setLang(page, 'ur');
  check('the page reads in Urdu', await page.getByRole('heading', { name: 'دوسری شاخ سے نقل کریں' }).count() === 1);
  await setLang(page, 'en');
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
  if (shots && page) await page.screenshot({ path: `${shots}/d7s1-error.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  for (const p of [B, C]) { const x = await planAt(p).catch(() => null); if (x && x.status === 'ACTIVE') await own.patch(`/v1/properties/${p.id}/rate-plans/${x.id}`, { status: 'INACTIVE', version: x.version }).catch((e) => console.log('switch off', e.code)); }
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
