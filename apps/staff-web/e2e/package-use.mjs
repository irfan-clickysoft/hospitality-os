// Browser test, Phase 2 D1 slice 3: the owner switches on counting package use in Administration; a booking arriving today has a package with a welcome
// drink tonight and breakfast the next morning; the kitchen list shows tonight's welcome drinks and marks them all used; the package form shows when each
// part counts as used; the report shows what was due and used. It tidies up after itself and puts the switch back as it was.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, mainNav, book } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const owner = await session('owner@sunset.local'); const manager = await session('manager@sunset.local');
await owner.post('/v1/auth/locale', { locale: 'en' });
const props = (await owner.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-5); const drink = `Welcome drink ${tag}`; const pkgName = `Arrival treat ${tag}`; const guest = `Treat Guest ${tag}`;
const wasOn = (await owner.get(`${base}/package-use/setting`)).on;
let pkgId = null; const made = []; let cur = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const pkg = await owner.post(`${base}/packages`, { code: `E2EU${tag}`, name: pkgName, parts: [{ name: drink, txnCode: 'FNB', price: '500', basis: 'PER_ADULT', rhythm: 'ARRIVAL_NIGHT', usedOn: 'SAME_DAY' },
    { name: `Breakfast ${tag}`, txnCode: 'FNB', price: '1500', basis: 'PER_ADULT', usedOn: 'NEXT_DAY' }] });
  pkgId = pkg.id;
  const b = await book(owner, pid, { name: guest, phone: `0335${String(Date.now()).slice(-7)}`, arrival: bd, nights: 2 });
  made.push(b.id);
  await owner.post(`${base}/reservations/${b.id}/extras`, { lineId: b.line, packageId: pkgId });

  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); cur = page;
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await mainNav(page).waitFor();
  const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);

  // 1. the owner switches counting on for the branch
  await go(`/admin?tab=properties&p=${pid}`);
  const setting = page.getByRole('region', { name: 'Count package use' });
  await setting.waitFor({ timeout: 15000 });
  const box = setting.getByLabel('Count what is used');
  if (!(await box.isChecked())) { await box.click(); await setting.getByText('Saved.').waitFor(); }
  check('counting is switched on in Administration', (await owner.get(`${base}/package-use/setting`)).on === true);

  // 2. the kitchen list shows tonight's welcome drinks for the two adults; marking them all used
  await go('/tasks?tab=kitchen');
  const list = page.getByRole('region', { name: 'Meals and services due' });
  await list.waitFor({ timeout: 15000 });
  const group = list.getByRole('group', { name: drink });
  await group.waitFor({ timeout: 10000 });
  check('the kitchen sees the welcome drinks due today', await group.getByText('0 of 2').first().isVisible() && await group.getByRole('link', { name: guest }).isVisible());
  check('breakfast is not on today’s list (it is due the next morning)', !(await list.getByRole('group', { name: `Breakfast ${tag}` }).isVisible()));
  await group.getByRole('button', { name: 'All used' }).click();
  await group.getByRole('heading', { name: /2 of 2/ }).waitFor({ timeout: 10000 });
  check('marked all used', !(await group.getByRole('button', { name: 'All used' }).isVisible()) && await group.getByText(/Marked by/).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1u-1-kitchen.png` });

  // 3. the package form shows when each part counts as used
  await go('/admin?tab=rates');
  const pk = page.getByRole('region', { name: 'Packages' });
  await pk.waitFor({ timeout: 15000 });
  await pk.getByRole('listitem').filter({ hasText: pkgName }).getByRole('button', { name: 'Change' }).click();
  const second = pk.getByRole('group', { name: 'Part 2' });
  await second.waitFor();
  check('the package form shows breakfast counted the next morning', (await second.getByLabel('Counted as used').inputValue()) === 'NEXT_DAY');
  await pk.getByRole('button', { name: 'Cancel', exact: true }).click();

  // 4. the report shows what was due and used today
  await go('/reports?tab=downloads');
  const rep = page.getByRole('region', { name: 'Package use' });
  await rep.waitFor({ timeout: 15000 });
  const row = rep.getByRole('row').filter({ hasText: drink }).first();
  await row.waitFor({ timeout: 10000 });
  check('the report shows 2 due, 2 used, 0 not used', (await row.locator('td').allInnerTexts()).join('|') === `${drink}|2|2|0`);
  if (shots) await rep.screenshot({ path: `${shots}/d1u-2-report.png` });

  // 5. on a phone, the kitchen list still fits
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 844 }, storageState: await page.context().storageState() })).newPage(); cur = phone;
  await phone.goto(`${BASE}/#/tasks?tab=kitchen`);
  const plist = phone.getByRole('region', { name: 'Meals and services due' });
  await plist.waitFor({ timeout: 15000 });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth);
  check('the kitchen list fits a phone screen', wide <= 392);
  if (shots) await plist.screenshot({ path: `${shots}/d1u-3-phone.png` });
} catch (e) { console.log('ERROR', e.message.split('\n').slice(0, 3).join(' | ')); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/d1u-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  for (const id of made) {
    for (const x of (await owner.get(`${base}/reservations/${id}/extras`).catch(() => ({ items: [] }))).items) if (!x.cancelled) await owner.post(`${base}/reservations/${id}/extras/${x.id}/cancel`, {}).catch((e) => console.log('tidy', e.message));
    await manager.post(`${base}/reservations/${id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch((e) => console.log('tidy', e.message));
  }
  if (pkgId) { const p = (await owner.get(`${base}/packages`)).items.find((x) => x.id === pkgId); if (p) await owner.patch(`${base}/packages/${pkgId}`, { status: 'INACTIVE', version: p.version }).catch((e) => console.log('tidy', e.message)); }
  await owner.put(`${base}/package-use/setting`, { on: wasOn }).catch((e) => console.log('tidy', e.message));
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
