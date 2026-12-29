// Browser test, Phase 2 D1 slice 2: the owner adds an airport pick-up to the hotel's extras on the Rates page; the desk books it on a booking arriving today
// with the flight and where to meet; Today lists it for the desk to arrange; the bill shows its charge as an extra; the guest's page shows it in the price.
// It tidies up after itself.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, addDays, mainNav, book } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const owner = await session('owner@sunset.local'); const manager = await session('manager@sunset.local');
await owner.post('/v1/auth/locale', { locale: 'en' });
const props = (await owner.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-5); const code = `E2EX${tag}`; const name = `Airport pick-up ${tag}`; const guest = `Pickup Guest ${tag}`;
let addonId = null; const made = []; let cur = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); cur = page;
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await mainNav(page).waitFor();
  const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);

  // 1. the hotel's extras: an airport pick-up, a transfer charged as third-party transport
  await go('/admin?tab=rates');
  const list = page.getByRole('region', { name: 'Extras guests can add' });
  await list.waitFor();
  await list.getByRole('button', { name: 'Add an extra' }).click();
  await list.getByLabel('Code', { exact: true }).fill(code);
  await list.getByLabel('Name', { exact: true }).fill(name);
  await list.getByLabel('Price', { exact: true }).fill('3000');
  await list.getByLabel('Charged as').selectOption('TRANSPORT_THIRDPARTY');
  await list.getByLabel('Kind').selectOption('TRANSFER');
  await list.getByRole('button', { name: 'Save extra' }).click();
  await list.getByRole('listitem', { name }).waitFor();
  addonId = (await owner.get(`${base}/addons`)).items.find((a) => a.code === code)?.id;
  check('the extra is listed with its price', !!addonId && await list.getByRole('listitem', { name }).getByText(/3000\.00/).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1x-1-rates.png`, fullPage: true });

  // 2. the desk books it on a booking arriving today, with the flight and where to meet
  const b = await book(owner, pid, { name: guest, phone: `0334${String(Date.now()).slice(-7)}`, arrival: bd, nights: 2 });
  made.push(b.id);
  await go(`/reservations/${b.id}`);
  await page.getByRole('heading', { name: guest }).waitFor({ timeout: 15000 });
  const ex = page.getByRole('region', { name: 'Extras' });
  await ex.getByRole('button', { name: 'Book an extra' }).click();
  await ex.getByLabel(/^Extra/).selectOption(addonId);
  await ex.getByLabel('Time').fill('14:30');
  await ex.getByLabel('Flight').fill('PK-301');
  await ex.getByLabel('Where to meet').fill('Arrivals hall, gate 2');
  await ex.getByLabel('People').fill('2');
  await ex.getByRole('button', { name: 'Book', exact: true }).click();
  const row = ex.getByRole('listitem', { name });
  await row.waitFor({ timeout: 10000 });
  check('the booking lists the pick-up with its flight', await row.getByText(/Pick-up on arrival · PK-301 · Arrivals hall, gate 2/).isVisible());
  check('and its price', await row.getByText(/3,?000/).first().isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1x-2-booking.png` });

  // 3. the bill shows the charge that will post it, as an extra, not as a charge to stop on its own
  await go(`/reservations/${b.id}?tab=bill`);
  const fixed = page.locator('section[aria-labelledby="h-bw"] li').filter({ hasText: name }).first();
  await fixed.waitFor({ timeout: 10000 });
  check('the bill marks the charge as an extra', await fixed.getByText('Extra', { exact: true }).isVisible() && !(await fixed.getByRole('button', { name: 'Stop' }).isVisible()));

  // 4. Today lists it for the desk to arrange
  await go('/today');
  const due = page.getByRole('region', { name: /Pick-ups and extras/ });
  await due.waitFor({ timeout: 15000 });
  const item = due.getByRole('listitem', { name }).first();
  check('Today lists the pick-up with its time, flight and guest', await item.getByText('14:30').isVisible() && await item.getByText(/PK-301/).isVisible() && await item.getByRole('link', { name: new RegExp(guest) }).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d1x-3-today.png` });

  // 5. the guest's page shows it in the price
  const { token } = await owner.get(`${base}/reservations/${b.id}/guest-link`);
  const gpage = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(); cur = gpage;
  await gpage.goto(`${BASE}/#/b/${token}`); await gpage.locator('.bk-ticket').waitFor({ timeout: 15000 });
  const breakdown = gpage.locator('details.bk-breakdown').first();
  if (!(await breakdown.evaluate((el) => el.open))) await breakdown.locator('summary').click();
  check('the guest sees the pick-up in the price', await breakdown.getByText(new RegExp(`${name}.*PK-301`)).isVisible());
  if (shots) await gpage.screenshot({ path: `${shots}/d1x-4-guest.png`, fullPage: true });
} catch (e) { console.log('ERROR', e.message.split('\n').slice(0, 3).join(' | ')); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/d1x-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  for (const id of made) {
    for (const x of (await owner.get(`${base}/reservations/${id}/extras`).catch(() => ({ items: [] }))).items) if (!x.cancelled) await owner.post(`${base}/reservations/${id}/extras/${x.id}/cancel`, {}).catch((e) => console.log('tidy', e.message));
    await manager.post(`${base}/reservations/${id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch((e) => console.log('tidy', e.message));
  }
  if (addonId) { const a = (await owner.get(`${base}/addons`)).items.find((x) => x.id === addonId); if (a) await owner.patch(`${base}/addons/${addonId}`, { status: 'INACTIVE', version: a.version }).catch((e) => console.log('tidy', e.message)); }
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
