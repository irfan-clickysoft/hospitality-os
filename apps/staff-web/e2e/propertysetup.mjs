// Browser test: Administration → Properties → one property. Every branch's setup page opens (it used to go blank: room types arrive as
// { items }), the address and phone for receipts save and stay without resetting the other settings, and a screen that fails to draw no
// longer blanks the app: the navigation stays, Today opens, and an app left open across an update offers a reload.
// Run against the running stack:  node e2e/propertysetup.mjs [shots-dir]   (from apps/staff-web; owner@sunset.local)
import { chromium } from 'playwright';
import { BASE, PASSWORD, session } from './lib.mjs';

const shots = process.argv[2];
const fail = []; const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fail.push(m); };
const browser = await chromium.launch();
const errors = [];

async function login(ctx) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset');
  await page.getByLabel(/^Email/).fill('owner@sunset.local');
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
  return page;
}
const go = (page, hash) => page.evaluate((h) => { window.location.hash = h; }, hash);

const api = await session('owner@sunset.local');
const props = (await api.get('/v1/properties')).items;
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await login(ctx);

// 1. every branch's setup page opens, with its room types
for (const p of props) {
  errors.length = 0;
  await go(page, `/admin?tab=properties&p=${p.id}&part=rooms`);
  await page.getByRole('heading', { name: p.name, level: 2 }).waitFor({ timeout: 10000 }).catch(() => undefined);
  await page.getByRole('heading', { name: 'Room types' }).waitFor({ timeout: 10000 }).catch(() => undefined);
  const types = (await api.get(`/v1/properties/${p.id}/room-types`)).items.length;
  const shown = await page.locator('section[aria-labelledby="h-types"] li').count();
  ok(errors.length === 0 && await page.getByRole('heading', { name: p.name, level: 2 }).isVisible(), `${p.code}: the setup page opens ${errors.join(' ')}`);
  ok(shown === types && types > 0, `${p.code}: all ${types} room types are listed (${shown})`);
}
if (shots) await page.screenshot({ path: `${shots}/property-open.png`, fullPage: false });

// 2. the address and phone for receipts (the hotel's contact details) save, and nothing else changes
{
  const p = props[0];
  const before = (await api.get(`/v1/properties/${p.id}/setup-status`)).property;
  await go(page, `/admin?tab=properties&p=${p.id}`);
  await page.getByRole('heading', { name: 'Details' }).waitFor();
  const address = `Plot 12, Boulevard, Karachi ${Date.now() % 1000}`; const phone = '+92 21 3456 7890';
  await page.getByLabel('Address', { exact: true }).fill(address);
  await page.getByLabel('Mobile phone', { exact: true }).fill(phone);
  const box = page.getByLabel('Address', { exact: true }).locator('xpath=ancestor::*[.//button][1]');
  await box.getByRole('button', { name: /^Save/ }).first().click();
  await page.waitForTimeout(800);
  const after = (await api.get(`/v1/properties/${p.id}/setup-status`)).property;
  ok(after.address === address && after.phone === phone, 'the address and phone are saved');
  const same = ['name', 'timezone', 'city', 'mapsUrl', 'terms', 'registrationStrict', 'receiptFooter'].filter((k) => JSON.stringify(after[k]) !== JSON.stringify(before[k]));
  if ((after.brandColor ?? '#1d4e5f') !== (before.brandColor ?? '#1d4e5f')) same.push('brandColor'); // no colour prints as the default teal
  ok(same.length === 0 && JSON.stringify(after.weekendDays) === JSON.stringify(before.weekendDays), `no other setting changed ${JSON.stringify(same)}`);
  await page.reload(); await page.getByRole('heading', { name: 'Details' }).waitFor();
  ok(await page.getByLabel('Address', { exact: true }).inputValue() === address, 'after a reload the page shows the saved address');
  await api.patch(`/v1/properties/${p.id}`, { address: before.address ?? null, phone: before.phone ?? null, version: after.version }).catch(() => undefined);
}

// 3. a screen that fails to draw: the rest of the app keeps working
{
  const p = props[0];
  await page.route(`**/v1/properties/${p.id}/setup-status`, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ property: null, counts: {} }) }));
  errors.length = 0;
  await go(page, '/admin?tab=properties'); await page.locator('a.qrow').first().waitFor();
  await go(page, `/admin?tab=properties&p=${p.id}`);
  await page.getByRole('alert').filter({ hasText: 'This screen could not open' }).waitFor({ timeout: 10000 }).catch(() => undefined);
  ok(await page.getByText('This screen could not open').isVisible(), 'a broken screen says so instead of going blank');
  ok(await page.getByRole('navigation', { name: 'Main navigation' }).first().isVisible(), 'the navigation is still there');
  if (shots) await page.screenshot({ path: `${shots}/screen-failed.png` });
  await page.getByRole('button', { name: 'Report a problem' }).click();
  ok((await page.getByRole('dialog').locator('textarea').inputValue()).includes(`p=${p.id}`), 'Report a problem starts with the screen and the error filled in');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'Go to Today' }).click();
  await page.waitForURL(/#\/today/, { timeout: 10000 }).catch(() => undefined);
  await page.getByText('This screen could not open').waitFor({ state: 'detached', timeout: 10000 }).catch(() => undefined);
  ok(await page.getByText('This screen could not open').count() === 0 && page.url().includes('#/today'), `Go to Today works (${page.url()})`);
  await page.unroute(`**/v1/properties/${p.id}/setup-status`);
  await page.reload(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
}

// 4. an app left open across an update: the screen's code is no longer on the server
{
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' }); // the offline cache would answer before the route
  const p2 = await login(ctx2);
  const screenCode = /\/(assets\/PropertyAdmin-[^/]+\.js|src\/pages\/PropertyAdmin\.tsx)(\?.*)?$/;   // the built file, or the development server's module
  await p2.route(screenCode, (r) => r.fulfill({ status: 404, body: 'gone' }));
  await go(p2, '/admin?tab=properties');
  await p2.getByRole('alert').filter({ hasText: 'Stay360 was updated' }).waitFor({ timeout: 10000 }).catch(() => undefined);
  ok(await p2.getByText('Stay360 was updated').isVisible() && await p2.getByRole('button', { name: 'Reload' }).isVisible(), 'an out-of-date page offers Reload');
  await p2.unroute(screenCode);
  await p2.getByRole('button', { name: 'Reload' }).click();
  await p2.getByRole('heading', { name: 'Properties' }).waitFor({ timeout: 10000 }).catch(() => undefined);
  await p2.locator('a.qrow').nth(props.length - 1).waitFor({ timeout: 10000 }).catch(() => undefined); // the heading is there before the list
  ok(await p2.locator('a.qrow').count() === props.length, `after Reload the screen opens (${await p2.locator('a.qrow').count()} of ${props.length})`);
}

await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED:\n- ${fail.join('\n- ')}` : '\nall property setup checks pass');
process.exit(fail.length ? 1 : 0);
