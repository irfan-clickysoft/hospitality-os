// Browser test, Phase 1 A7: promotion codes and sell limits set up on the Rates page; a booking with a promotion code, whose rooms are held while the guest is
// filled in; a full night puts the guest on the waiting list, and a freed room is booked from the list. It tidies up after itself.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, addDays, goTab, mainNav } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const owner = await session('owner@sunset.local'); const hira = await session('hira@sunset.local');
for (const s of [owner, hira]) await s.post('/v1/auth/locale', { locale: 'en' });
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = (await owner.get('/v1/me/properties')).items.find((p) => p.id === pid).businessDate;
const plans = (await owner.get(`${base}/rate-plans`)).items.filter((p) => p.status === 'ACTIVE');
const bar = plans.find((p) => p.code === 'BAR');
const tag = String(Date.now()).slice(-5); const code = `E2E${tag}`;
const stay = addDays(bd, 20); const full = addDays(bd, 45);
const quote = (s, arrival, nights = 1, extra = {}) => s.post(`${base}/quotes`, { arrival, departure: addDays(arrival, nights), adults: 2, channel: 'PHONE', ...extra });
const made = []; const limits = []; let promoId = null; const entries = []; let cur = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const signIn = async (email) => {
    const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    await mainNav(page).waitFor(); cur = page;
    return page;
  };
  const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);

  // 1. the owner adds a promotion code and a sell limit on the Rates page
  const op = await signIn('owner@sunset.local');
  await go(op, '/admin?tab=rates');
  const pc = op.getByRole('region', { name: 'Promotion codes' });
  await pc.waitFor();
  await pc.getByLabel('Code', { exact: true }).fill(code);
  await pc.getByLabel('Name', { exact: true }).fill('Browser test 20%');
  await pc.getByLabel('Off (%)').fill('20');
  await pc.getByLabel('How many times').fill('1');
  await pc.getByLabel('First night').fill(bd);
  await pc.getByLabel('Last night').fill(addDays(bd, 60));
  await pc.getByRole('group', { name: 'Rates it opens' }).getByLabel(bar.name).check();
  await pc.getByRole('button', { name: 'Save code' }).click();
  await pc.getByText(code, { exact: true }).waitFor();
  promoId = (await owner.get(`${base}/promo-codes`)).items.find((p) => p.code === code)?.id;
  check('the promotion code is listed as running', !!promoId && await pc.getByRole('row', { name: new RegExp(code) }).getByText('Running').isVisible());
  const sl = op.getByRole('region', { name: `Selling limits: ${bar.name}` });
  await sl.getByLabel('First night').fill(full);
  await sl.getByLabel('Most rooms a night').fill('0');
  await sl.getByRole('button', { name: 'Save limit' }).click();
  await sl.getByRole('button', { name: /Remove the limit from/ }).waitFor();
  limits.push(...(await owner.get(`${base}/rate-plans/${bar.id}/sell-limits`)).items.map((l) => l.id));
  check('the sell limit is listed', limits.length === 1);
  if (shots) await op.screenshot({ path: `${shots}/a7-1-rates.png`, fullPage: true });

  // 2. the desk books with the code; the room is held while the guest is filled in, and given up on going back
  const page = await signIn('hira@sunset.local');
  await goTab(page, 'Bookings'); await page.getByRole('button', { name: 'New booking' }).first().click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Arrival').fill(stay);
  await sheet.getByLabel(/Promotion code/).fill(code.toLowerCase());
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  const card = sheet.locator('.card.inner:has(tbody)').filter({ hasText: `Code ${code}` }).first();
  await card.waitFor({ timeout: 15000 });
  const plain = (await quote(owner, stay)).options.find((o) => o.plan.code === 'BAR' && o.roomType.id);
  const promoted = (await quote(owner, stay, 1, { promoCode: code })).options.find((o) => o.roomType.id === plain.roomType.id && o.plan.code === 'BAR');
  check('the code takes 20% off the rate', Number(promoted.totalExTax.amount) === Math.round(Number(plain.totalExTax.amount) * 80) / 100);
  const typeName = (await card.locator('strong').first().innerText()).trim();
  const left = async () => (await quote(owner, stay)).options.find((o) => o.roomType.name === typeName && o.plan.code === 'BAR')?.roomsLeft ?? 0;
  const before = await left();
  await card.getByRole('button', { name: 'One room more' }).click();
  await sheet.getByRole('button', { name: /Continue with 1 room/ }).click();
  await sheet.getByText(/held for you until/).waitFor();
  check('while the guest is filled in, the room is held from other desks', (await left()) === before - 1);
  if (shots) await page.screenshot({ path: `${shots}/a7-2-held.png` });
  await sheet.getByRole('button', { name: 'Back' }).click();
  await page.waitForTimeout(800);
  check('going back gives the room up', (await left()) === before);
  await sheet.getByRole('button', { name: /Continue with 1 room/ }).click();
  await sheet.getByText(/held for you until/).waitFor();
  await sheet.getByLabel('Full name').fill(`Promo Guest ${tag}`);
  await sheet.getByRole('button', { name: 'Continue with this guest' }).click();
  const booked = page.waitForResponse((r) => r.url().endsWith(`${base}/reservations`) && r.request().method() === 'POST');
  await sheet.getByRole('button', { name: 'Confirm booking' }).click();
  const br = await (await booked).json(); if (br.id) made.push(br.id);
  check('the booking is made at the promotion price', br.totalExTax?.amount === promoted.totalExTax.amount);
  check('the hold passed to the booking and the code is used up', (await left()) === before - 1 && (await owner.get(`${base}/promo-codes`)).items.find((p) => p.id === promoId).used === 1);
  await sheet.getByRole('button', { name: 'Close', exact: true }).last().click();

  // 3. a night where no rate may sell: the guest goes on the waiting list from the booking dialog
  for (const p of plans.filter((x) => x.id !== bar.id)) { const l = await owner.post(`${base}/rate-plans/${p.id}/sell-limits`, { from: full, to: full, maxRooms: 0 }); limits.push([p.id, l.id]); }
  await page.getByRole('button', { name: 'New booking' }).first().click();
  await sheet.getByLabel('Arrival').fill(full);
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  await sheet.getByText('No rooms are available for these dates and guests.').waitFor();
  await sheet.getByRole('button', { name: 'Put the guest on the waiting list' }).click();
  await sheet.getByLabel('Guest name').fill(`Waiting Guest ${tag}`);
  await sheet.getByLabel('Phone', { exact: true }).fill(`0345${String(Date.now()).slice(-7)}`);
  await sheet.getByRole('button', { name: 'Put on the waiting list' }).click();
  await sheet.getByText('The guest is on the waiting list.').waitFor();
  const wl = (await hira.get(`${base}/waitlist`)).items.find((e) => e.guestName === `Waiting Guest ${tag}`);
  if (wl) entries.push(wl.id);
  check('the guest waits for the full night, and no room is free', wl?.arrival === full && wl?.roomFree === false);
  await sheet.getByLabel('Close').first().click().catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});

  // 4. the limits are lifted: a room is free, the list and Today say so, and it is booked from the list
  for (const l of limits.splice(0)) { const [planId, id] = Array.isArray(l) ? l : [bar.id, l]; await owner.call('DELETE', `${base}/rate-plans/${planId}/sell-limits/${id}`).catch(() => {}); }
  await go(page, '/reservations?tab=waitlist');
  const entry = page.getByRole('listitem', { name: `Waiting Guest ${tag}` });
  await entry.waitFor();
  check('the waiting list says a room is free', await entry.getByText('Room free').isVisible());
  await go(page, '/');
  await page.getByRole('heading', { name: /A room is free for \d+ waiting guest/ }).waitFor({ timeout: 10000 }).catch(() => {});
  check('Today tells the desk', await page.getByRole('heading', { name: /A room is free for \d+ waiting guest/ }).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/a7-3-today.png` });
  await go(page, '/reservations?tab=waitlist');
  await entry.getByRole('button', { name: 'Book the room' }).click();
  await entry.getByLabel('Room to offer').waitFor();
  const wb = page.waitForResponse((r) => r.url().includes(`/waitlist/${wl.id}/book`));
  await entry.getByRole('button', { name: 'Book it' }).click();
  const wr = await (await wb).json(); if (wr.reservation?.id) made.push(wr.reservation.id);
  await page.getByRole('heading', { name: `Waiting Guest ${tag}` }).waitFor({ timeout: 10000 }).catch(() => {});
  const opened = await page.getByRole('heading', { name: `Waiting Guest ${tag}` }).isVisible();
  if (!opened && shots) { console.log('URL', page.url()); await page.screenshot({ path: `${shots}/a7-open.png` }); }
  check('the booking opens for the waiting guest', opened);
  check('the entry now points to the booking', !!wr.reservation?.confirmationNo && (await hira.get(`${base}/waitlist?status=all`)).items.find((e) => e.id === wl.id)?.reservation?.confirmationNo === wr.reservation.confirmationNo);
} catch (e) { console.log('ERROR', e.message.split('\n').slice(0, 3).join(' | ')); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/a7-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  for (const id of made) await owner.post(`${base}/reservations/${id}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch(() => {});
  for (const l of limits) { const [planId, id] = Array.isArray(l) ? l : [bar.id, l]; await owner.call('DELETE', `${base}/rate-plans/${planId}/sell-limits/${id}`).catch(() => {}); }
  for (const id of entries) await owner.post(`${base}/waitlist/${id}/close`, { reason: 'Browser test entry' }).catch(() => {});
  if (promoId) await owner.patch(`${base}/promo-codes/${promoId}`, { status: 'PAUSED' }).catch(() => {});
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
