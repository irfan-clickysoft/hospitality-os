// Browser test, Phase 2 D5 slice 1: travel agents. The manager adds a travel agent on the Companies page (IATA number, commission, on fees too) and finds it
// under "Travel agents"; sells a new rate to that agent only; books through the agent on the New booking form (the agent rate is offered, the source becomes
// Travel agent); sees the agent on the booking and in the bookings list, and cannot take it off while the room is on the agent's rate; the company card reads
// in Urdu. The manager is given a second factor for the run (taken away at the end); the booking is cancelled, the rate switched off, the agent archived.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { BASE, PASSWORD, session, setLang } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const EMAIL = 'manager@sunset.local';
const mgr = await session(EMAIL);
const props = (await mgr.get('/v1/me/properties')).items;
const P = props.find((p) => p.name.endsWith('Boulevard')); const pid = P.id, base = `/v1/properties/${pid}`;
const tag = String(Date.now()).slice(-6);
const NAME = `Sky Travels ${tag}`, IATA = `27${tag}`, PLAN = `Sky net ${tag}`, GUEST = `Agent Guest ${tag}`;
process.on('exit', () => psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}')`));
const secret = (await mgr.post('/v1/auth/mfa/enroll')).secret; const s0 = stepNow();
await mgr.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
// a rate of the branch's own, for this run: the manager decides who may book it
const plan = await mgr.post(`${base}/rate-plans`, { code: `SKY${tag.slice(-4)}`, name: PLAN, residency: 'RESIDENT' });
const types = (await mgr.get(`${base}/room-types`)).items.filter((x) => x.status === 'ACTIVE');
await mgr.put(`${base}/rate-plans/${plan.id}/base-rates`, { items: types.map((x) => ({ roomTypeId: x.id, amount: '9000', extraAdult: '2000', extraChild: '1000' })) });
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);                                           // the sign-in below needs the next code

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let agent = null, booking = null;
try {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(EMAIL); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };

  // 1. a travel agent, with its IATA number and commission
  await go('/reservations?tab=companies');
  await page.getByRole('button', { name: 'New travel agent' }).click();
  const form = page.getByRole('dialog', { name: 'New travel agent' });
  check('the form starts as a travel agent', await form.getByLabel('Travel agent', { exact: true }).isChecked());
  await form.getByLabel('Company name').fill(NAME);
  await form.getByLabel(/IATA number/).fill(IATA);
  await form.getByLabel(/Commission %/).fill('10');
  await form.getByLabel('Commission on cancellation and no-show fees too').check();
  if (shots) await form.screenshot({ path: `${shots}/d5s1-form.png` });
  await form.getByRole('button', { name: 'Save' }).click();
  const card = page.getByRole('dialog', { name: NAME });
  await card.getByText(`Travel agent · IATA ${IATA}`).waitFor();
  check('the card shows its commission', await card.getByText('10% of the room charge; We pay it against their invoice · also on fees').isVisible());
  if (shots) await card.screenshot({ path: `${shots}/d5s1-card.png` });
  agent = (await mgr.get('/v1/companies?kind=TRAVEL_AGENT')).items.find((c) => c.name === NAME);
  check('saved as an agent', agent?.iataCode === IATA && agent?.commission?.pct === 10 && agent?.commissionOnFees === true);
  await page.keyboard.press('Escape'); await card.waitFor({ state: 'detached' });
  await setLang(page, 'ur');
  await page.getByRole('button', { name: new RegExp(NAME) }).click();
  const cardUr = page.getByRole('dialog', { name: NAME });
  await cardUr.getByText(`ٹریول ایجنٹ · IATA ${IATA}`).waitFor();
  check('the card reads in Urdu', await cardUr.getByText('کمرے کا کرایہ کا 10%؛ ہم ان کے بل پر ادا کرتے ہیں · فیس پر بھی').isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d5s1-card-ur.png` });
  await page.keyboard.press('Escape'); await page.waitForTimeout(400);
  await setLang(page, 'en');
  await page.getByRole('group', { name: 'Kind' }).getByRole('button', { name: 'Travel agents' }).click();
  await page.getByRole('button', { name: new RegExp(NAME) }).waitFor();
  await page.getByRole('group', { name: 'Kind' }).getByRole('button', { name: 'Companies' }).click();
  await page.waitForTimeout(800);
  check('the agents and the companies are listed apart', !(await page.getByRole('button', { name: new RegExp(NAME) }).isVisible()));

  // 2. the rate is sold to this agent only
  await go('/admin?tab=rates');
  await page.getByRole('button', { name: PLAN, exact: true }).click();
  const sold = page.getByRole('region', { name: 'Who can book this rate' });
  await sold.getByLabel('Who can book this rate').selectOption('AGENT');
  await sold.getByLabel(new RegExp(`${NAME} · IATA`)).check();
  if (shots) await sold.screenshot({ path: `${shots}/d5s1-soldto.png` });
  await sold.getByRole('button', { name: 'Save' }).click();
  await sold.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  const p2 = await mgr.get(`${base}/rate-plans/${plan.id}`);
  check('the rate is for the agent only', p2.audience === 'AGENT' && p2.companyIds.length === 1 && p2.companyIds[0] === agent.id);

  // 3. booked through the agent: its rate is offered
  await go('/reservations?tab=bookings&new=1');
  const sheet = page.getByRole('dialog', { name: 'New booking' }); await sheet.waitFor();
  await sheet.getByLabel(/^Travel agent/).selectOption({ label: `${NAME} · IATA ${IATA}` });
  check('choosing an agent sets the source', (await sheet.getByLabel('Booked via').inputValue()) === 'TRAVEL_AGENT');
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  const opt = sheet.locator('.card.inner').filter({ hasText: PLAN }).first();
  await opt.waitFor();
  check('the agent rate is offered', true);
  if (shots) await opt.screenshot({ path: `${shots}/d5s1-option.png` });
  await opt.getByRole('button', { name: 'One room more' }).click();
  await sheet.getByRole('button', { name: /Continue with 1 room/ }).click();
  await sheet.getByLabel('Full name').fill(GUEST); await sheet.getByLabel('Phone').fill(`0301 ${tag}1`);
  await sheet.getByRole('button', { name: /Continue with this guest/ }).first().click();
  await sheet.getByRole('button', { name: /Confirm booking/ }).click();
  await sheet.getByText(/BLVD-/).first().waitFor();
  const found = (await mgr.get(`${base}/reservations?q=${encodeURIComponent(GUEST)}`)).items[0];
  booking = await mgr.get(`${base}/reservations/${found.reservationId}`);
  check('the booking names the agent', booking.agent?.id === agent.id && booking.source === 'TRAVEL_AGENT');
  await page.keyboard.press('Escape');

  // 4. on the booking, and in the list
  await go(`/reservations/${booking.id}`);
  const who = page.getByLabel('Travel agent', { exact: true });
  await who.waitFor();
  check('the booking shows its agent', (await who.inputValue()) === agent.id);
  await who.selectOption('');
  await page.getByRole('alert').filter({ hasText: 'a rate for its contracted agent or company only' }).waitFor();
  check('it cannot be taken off while the room is on the agent rate', true);
  if (shots) await page.screenshot({ path: `${shots}/d5s1-booking.png` });
  await go('/reservations?tab=bookings');
  await page.getByRole('searchbox').first().fill(GUEST);
  await page.getByText(`Travel agent: ${NAME}`).first().waitFor();
  check('the list shows the agent', true);
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  if (booking) await mgr.post(`${base}/reservations/${booking.id}/cancel`, { reason: 'Browser test' }).catch((e) => console.log('cancel', e.code));
  const pl = await mgr.get(`${base}/rate-plans/${plan.id}`).catch(() => null);
  if (pl) await mgr.patch(`${base}/rate-plans/${plan.id}`, { status: 'INACTIVE', version: pl.version }).catch((e) => console.log('plan off', e.code));
  if (agent) await mgr.put(`/v1/companies/${agent.id}/status`, { status: 'ARCHIVED', reason: 'Browser test' }).catch((e) => console.log('archive', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
