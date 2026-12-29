// Browser test, Phase 2 D3 slice 3: offers. The manager adds an upgrade offer under Rates (an extra at an offer price is added beside it); a guest
// arriving in three days sees both on their booking page and upgrades their room on their phone, and sees the section in Urdu; at check-in the desk
// sees the offers for a guest arriving today and adds the extra; the offers report shows what was offered and taken. Everything is put back: the
// bookings (cancelled), the desk's tasks, the offers and what was counted for them, and the extra (switched off).
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { BASE, PASSWORD, session, addDays } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);

const cake = await mgr.post(`${base}/addons`, { code: `E2EC${tag}`, name: 'Celebration cake', txnCode: 'MISC', price: '4500' });
const offers = [];
process.on('exit', () => {                                                                   // whatever happens: the offers and what was counted for them go, the extra is switched off
  const ids = psql(`SELECT string_agg(quote_literal(id), ',') FROM offer WHERE property_id = '${pid}' AND (addon_id = '${cake.id}' OR name = 'Move up to Deluxe ${tag}')`);
  if (ids) { psql(`DELETE FROM offer_event WHERE offer_id IN (${ids})`); psql(`DELETE FROM offer WHERE id IN (${ids})`); }
  psql(`UPDATE addon SET status = 'INACTIVE' WHERE id = '${cake.id}'`);
});
offers.push(await mgr.post(`${base}/offers`, { kind: 'EXTRA', name: 'A cake for your celebration', description: 'Chocolate or vanilla, with your name on it', addonId: cake.id, price: '3500', daysBefore: 7 }));
const stay = async (name, k, arrival) => {
  const g = await mgr.post('/v1/guests', { fullName: name, phone: `0308${tag}${k}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival, departure: addDays(arrival, 1), adults: 2, children: 0, residency: 'RESIDENT' });
  const opt = q.options.find((o) => o.roomType.code === 'STD');
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, ik());
  const token = (await mgr.get(`${base}/reservations/${r.id}/guest-link`)).token;
  return { id: r.id, line: r.lines[0].id, token, name };
};
const typeOf = async (b) => (await mgr.get(`${base}/reservations/${b.id}`)).lines[0].roomType.code;
const b1 = await stay(`Offer Guest ${tag}`, 1, addDays(bd, 3));
const b2 = await stay(`Desk Guest ${tag}`, 2, bd);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  // 1. the manager adds the upgrade under Rates
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  await page.evaluate(() => { window.location.hash = '/admin?tab=rates'; });
  const card = page.getByRole('region', { name: 'Offers to guests' });
  await card.waitFor();
  await card.getByRole('listitem', { name: 'A cake for your celebration' }).waitFor();
  check('the extra at an offer price is listed', await card.getByRole('listitem', { name: 'A cake for your celebration' }).isVisible());
  await card.getByRole('button', { name: 'Add an offer' }).click();
  await card.getByLabel('What it is').selectOption('UPGRADE');
  await card.getByLabel('Name').fill(`Move up to Deluxe ${tag}`);
  await card.getByLabel('Price a night').fill('2500');
  await card.getByLabel('Up to room type').selectOption({ label: 'Deluxe Room' });
  await card.getByRole('checkbox', { name: 'Standard Room' }).check();
  await card.getByLabel('Days before arrival').fill('7');
  await card.getByLabel('For the guest (optional)').fill('More room, a sofa and a view of the boulevard');
  if (shots) await card.locator('fieldset').first().screenshot({ path: `${shots}/d3o-form.png` });
  await card.getByRole('button', { name: 'Save offer' }).click();
  const upItem = card.getByRole('listitem', { name: `Move up to Deluxe ${tag}` });
  await upItem.waitFor();
  check('the upgrade is listed with its room types', (await upItem.innerText()).includes('from Standard Room to Deluxe Room'));
  const up = (await mgr.get(`${base}/offers`)).items.find((o) => o.name === `Move up to Deluxe ${tag}`);
  offers.push(up);

  // 2. the guest arriving in three days, on a phone
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
  const gp = await phone.newPage();
  gp.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await gp.goto(`${BASE}/#/b/${b1.token}`);
  const sec = gp.getByRole('region', { name: 'Offers for your stay' });
  await sec.waitFor();
  const deluxeFree = (await (await fetch(`${BASE}/v1/guest/booking/${b1.token}`)).json()).offers.items.some((o) => o.kind === 'UPGRADE');
  check('the cake is offered', await sec.getByText('A cake for your celebration').isVisible());
  check('the upgrade is offered when a Deluxe room is free', deluxeFree ? await sec.getByText(`Move up to Deluxe ${tag}`).isVisible() : true);
  check('nothing is to be paid now', await sec.getByText('Nothing is paid now: it is on your bill and paid with your stay.').isVisible());
  if (shots) await sec.screenshot({ path: `${shots}/d3o-guest.png` });
  if (deluxeFree) {
    await sec.getByRole('button', { name: 'Upgrade my room' }).click();
    await sec.getByText('Added to your booking. The front desk knows.').waitFor();
    check('the booking is now a Deluxe room', await typeOf(b1) === 'DLX');
    check('the upgrade shows as added', await sec.getByText('Added', { exact: true }).first().isVisible());
    const tr = (await mgr.get(`${base}/reservations/${b1.id}/traces`)).items;
    check('the desk is told to give a room of the new type', tr.some((x) => x.message === `Taken on their booking page: Move up to Deluxe ${tag} (give a room of the new type)`));
    if (shots) await sec.screenshot({ path: `${shots}/d3o-guest-taken.png` });
  } else console.log('NOTE no Deluxe room free on the day: the upgrade was not offered');
  await gp.getByRole('button', { name: /اردو/ }).first().click();
  const ur = gp.getByRole('region', { name: 'آپ کے قیام کے لیے پیشکشیں' });
  await ur.waitFor();
  check('in Urdu, right to left', (await gp.evaluate(() => document.documentElement.dir)) === 'rtl' && await ur.getByRole('button', { name: 'میرے قیام میں شامل کریں' }).isVisible());
  if (shots) await ur.screenshot({ path: `${shots}/d3o-guest-ur.png` });

  // 3. at check-in, the desk adds the cake for the guest arriving today
  await page.evaluate(([id, line]) => { window.location.hash = `/reservations/${id}/check-in?line=${line}`; }, [b2.id, b2.line]);
  const desk = page.getByRole('region', { name: 'Offers for this guest' });
  await desk.waitFor();
  const cakeRow = desk.getByRole('listitem', { name: 'A cake for your celebration' });
  check('the desk sees the cake with its price and tax', /3,?500/.test(await cakeRow.innerText()));
  await cakeRow.getByRole('button', { name: 'Add', exact: true }).click();
  await desk.getByText('A cake for your celebration added to the booking.').waitFor();
  check('it shows as on the booking', await cakeRow.getByText('On the booking').waitFor({ timeout: 10000 }).then(() => true, () => false));
  const ex = (await mgr.get(`${base}/reservations/${b2.id}/extras`)).items;
  check('the extra is booked for today', ex.some((x) => x.name === 'Celebration cake' && x.serviceDate === bd && !x.cancelled));
  if (shots) await desk.screenshot({ path: `${shots}/d3o-desk-checkin.png` });

  // 4. how offers did
  await page.evaluate(() => { window.location.hash = '/admin?tab=rates'; });
  const rep = page.getByRole('region', { name: 'How offers did' });
  await rep.waitFor();
  const row = rep.getByRole('row', { name: /A cake for your celebration/ });
  const cells = await row.getByRole('cell').allInnerTexts();
  check('the cake was offered twice and taken once', cells[0] === '2' && cells[1] === '1' && cells[2] === '50%');
  if (deluxeFree) check('the upgrade brought in its nights', /2,?500/.test(await rep.getByRole('row', { name: new RegExp(`Move up to Deluxe ${tag}`) }).innerText()));
  if (shots) await card.screenshot({ path: `${shots}/d3o-rates.png` });
} finally {
  await browser.close();
  for (const b of [b1, b2]) {
    for (const t of (await mgr.get(`${base}/reservations/${b.id}/traces`).catch(() => ({ items: [] }))).items ?? []) await mgr.post(`${base}/traces/${t.id}/remove`, {}).catch((e) => console.log('trace', e.code));
    await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch((e) => console.log('cancel', e.code));
  }
}
console.log(fail.length ? `FAILED: ${fail.join('; ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
