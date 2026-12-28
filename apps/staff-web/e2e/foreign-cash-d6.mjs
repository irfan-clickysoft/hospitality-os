// Browser test, Phase 2 D6 slice 3: foreign cash at the cashier. On a booking, the manager takes a payment in Swiss francs at today's rate, giving change
// in rupees; the bill shows what was handed over and the rate. On the cashier screen the drawer lists the francs to count; the manager changes a guest's
// francs for rupees, cancels it with a reason, and closes the drawer counting the rupees and the francs apart; the page reads in Urdu. Swiss francs are
// used so the demo's own currencies are left alone. The run opens its own drawer and closes it, and the currency is switched off at the end.
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, book, session, setLang } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const P = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')); const base = `/v1/properties/${P.id}`;
const C = 'CHF';
const mine = async () => (await mgr.get(`${base}/currencies`)).items.find((c) => c.currency === C);
let c = await mine();
if (!c) { await mgr.post(`${base}/currencies`, { currency: C, rateSource: 'Browser test, interbank selling rate' }); c = await mine(); }
if (c.status === 'OFF') { await mgr.patch(`${base}/currencies/${C}`, { status: 'ACTIVE', version: c.version }); c = await mine(); }
if (!c.today) { await mgr.post(`${base}/currencies/${C}/rates`, { rate: '325' }); c = await mine(); }
const rate = Number(c.today.rate);
const fmt = (n) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
// a drawer of the run's own: an open one left by someone else stays as it is
if ((await mgr.get(`${base}/cashier/sessions/current`)).session) { console.log('The manager already has an open drawer at Boulevard: close it first.'); process.exit(1); }
const drawer = await mgr.post(`${base}/cashier/sessions`, { openingFloat: '50000', registerName: 'Browser test desk', note: 'Browser test' });
const r = await book(mgr, P.id, { name: 'Browser Franc Payer', arrival: addDays(P.businessDate, 100) });
let closed = false;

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

  // 1. a payment in francs at today's rate, with change in rupees
  await go(`/reservations/${r.id}`);
  await page.getByRole('tab', { name: 'Bill' }).click();
  await page.getByRole('button', { name: 'Take payment' }).first().click();
  const pay = page.getByRole('dialog', { name: 'Take payment' }); await pay.waitFor();
  await pay.getByLabel('Paid in').selectOption(C);
  await pay.getByLabel(`Amount in ${C}`).fill('50');
  const worth = Math.round(50 * rate * 100) / 100;
  check('it shows today\'s rate and what the francs are worth', await pay.getByText(`Today's rate: ${c.today.rate} PKR for 1 ${C} · worth PKR ${fmt(worth)}`).isVisible());
  await pay.getByLabel(/Change given back in PKR/).fill('250');
  check('and what goes on the bill after the change', await pay.getByText(`On the bill: PKR ${fmt(worth - 250)}`).isVisible());
  if (shots) await pay.screenshot({ path: `${shots}/d6s3-pay.png` });
  await pay.getByRole('button', { name: 'Take payment' }).click();
  await pay.getByText(/Payment recorded/).waitFor();                      // the panel offers the receipt next
  await pay.getByRole('button', { name: 'Close', exact: true }).last().click(); await pay.waitFor({ state: 'detached' });
  const line = page.getByText(`Paid with ${C} 50 at ${c.today.rate} PKR to 1 ${C}`, { exact: false }).first();
  await line.waitFor();
  check('the bill shows what was handed over, the rate and the change', (await line.innerText()).includes('change PKR 250'));
  const folio = await mgr.get(`${base}/reservations/${r.id}/folio`);
  check('the payment is in rupees on the bill', folio.payments.some((p) => p.foreign?.currency === C && Number(p.amount.amount) === worth - 250));

  // 2. the drawer lists the francs to count, never how many
  await go('/reservations?tab=cashier');
  const card = page.locator('.card').filter({ hasText: 'Also in the drawer' }).first(); await card.waitFor();
  check('the open drawer names the francs to count', (await card.innerText()).includes(`${C}: 1 payment(s), 0 exchange(s)`));
  check('but not how much there should be', !(await card.innerText()).includes('Expected'));

  // 3. changing a guest's francs for rupees, then cancelling it with a reason
  await card.getByRole('button', { name: 'Change money' }).click();
  const ex = page.getByRole('dialog', { name: 'Change money' }); await ex.waitFor();
  await ex.getByLabel('Currency').selectOption(C);
  await ex.getByLabel(`Amount in ${C}`).fill('20');
  check('it says how many rupees to pay out', await ex.getByText(`Pay out PKR ${fmt(20 * rate)}`).isVisible());
  await ex.getByLabel('Whose money').fill('Browser Franc Payer, room 101');
  if (shots) await ex.screenshot({ path: `${shots}/d6s3-exchange.png` });
  await ex.getByRole('button', { name: 'Pay out' }).click();
  await ex.getByText(/Exchanged · slip EXC-/).waitFor();
  check('the slip number is given', /EXC-[A-Z0-9]+-\d\d-\d{5}/.test(await ex.innerText()));
  await ex.locator('.actions .primary').click();
  const list = page.getByLabel('Money changed').first(); await list.waitFor();
  const item = list.locator('li').filter({ hasText: 'Browser Franc Payer, room 101' }).first();
  await item.getByRole('button', { name: 'Cancel exchange' }).click();
  await item.getByLabel('Why it is cancelled').fill('Guest changed their mind');
  await item.getByRole('button', { name: 'Cancel exchange' }).click();
  await item.getByText('Cancelled by').waitFor();
  check('a cancelled exchange stays on the list with its reason', (await item.innerText()).includes('Guest changed their mind') && (await item.innerText()).includes('Cancelled'));
  if (shots) await page.screenshot({ path: `${shots}/d6s3-drawer.png`, fullPage: true });
  await setLang(page, 'ur');
  check('the drawer reads in Urdu', await page.getByText('دراز میں یہ بھی ہے', { exact: false }).count() >= 1 && await page.getByText('منسوخ', { exact: false }).count() >= 1);
  await setLang(page, 'en');

  // 4. the close counts the rupees and the francs apart
  await page.getByRole('button', { name: 'Count and close' }).click();
  const cl = page.getByRole('dialog', { name: 'Count and close' }); await cl.getByLabel(`${C} counted`).waitFor();
  const pkr = 50000 - 250;
  await cl.getByLabel('Cash you counted').fill(String(pkr));
  await cl.getByLabel(`${C} counted`).fill('50');
  await cl.locator('.actions .primary').click();
  // once closed, the drawer's own page opens with what was expected, counted and the difference, currency by currency
  const done = page.getByRole('dialog', { name: drawer.registerName }); const counts = done.getByLabel('Foreign cash'); await counts.waitFor();
  closed = true;
  const ct = (await counts.innerText()).replace(/\s+/g, ' ');
  check('each currency has its own count and difference', ct.includes(`Expected ${C} 50`) && ct.includes(`Counted ${C} 50`) && new RegExp(`${C} 0(\\.00)?$`).test(ct.trim()));
  const dt = (await done.innerText()).replace(/\s+/g, ' ');
  check('the rupees balance, with the change given for foreign cash shown', dt.includes('Change given for foreign cash PKR 250') && dt.includes('Difference PKR 0'));
  check('the cancelled exchange is on the drawer\'s page too', dt.includes('Cancelled by'));
  if (shots) await done.screenshot({ path: `${shots}/d6s3-closed.png` });
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
  if (shots && page) await page.screenshot({ path: `${shots}/d6s3-error.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  if (!closed) await mgr.post(`${base}/cashier/sessions/${drawer.id}/close`, { counted: '49750', note: 'Browser test cleanup', foreign: [{ currency: C, counted: '50' }] }).catch((e) => console.log('drawer close', e.code));
  await mgr.post(`${base}/reservations/${r.id}/cancel`, { reason: 'Browser test' }).catch((e) => console.log('cancel', e.code));
  const cc = await mine().catch(() => null);
  if (cc && cc.status !== 'OFF') await mgr.patch(`${base}/currencies/${C}`, { status: 'OFF', version: cc.version }).catch((e) => console.log('currency off', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
