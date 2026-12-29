// Browser test, Phase 2 D5 slice 1: travel agents on main's commission agents. The owner adds an agent under Finance, Commission agents with its IATA
// number, a percentage on fees too, how it is settled and the company that bills for it, and reads the row in Urdu; sells a new rate to that agent only; books
// through the agent on the New booking form (the agent rate is offered); sees the agent on the booking and in the bookings list, and cannot take it off while
// the room is on the agent's rate. Adding an agent is for someone who manages rates for the whole business, so the owner is given a second factor for the run
// (taken away at the end); the booking is cancelled, the rate and the agent switched off.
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
const EMAIL = 'owner@sunset.local';
const own = await session(EMAIL);
const props = (await own.get('/v1/me/properties')).items;
const P = props.find((p) => p.name.endsWith('Boulevard')); const pid = P.id, base = `/v1/properties/${pid}`;
const tag = String(Date.now()).slice(-6);
const NAME = `Sky Travels ${tag}`, PHONE = `0300 ${tag}1`, IATA = `27${tag}`, PLAN = `Sky net ${tag}`, GUEST = `Agent Guest ${tag}`;
const enrolled = Number(psql(`SELECT count(*) FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}')`)) > 0;
if (enrolled) { console.log('The owner already has a second factor: run this on a fresh demo database (scripts/reset-dev.sh).'); process.exit(1); }
const mfaWas = psql(`SELECT mfa_enabled FROM staff_user WHERE email = '${EMAIL}'`) === 't';
process.on('exit', () => psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}'); UPDATE staff_user SET mfa_enabled = ${mfaWas} WHERE email = '${EMAIL}'`));
const secret = (await own.post('/v1/auth/mfa/enroll')).secret; const s0 = stepNow();
await own.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
// a rate of the branch's own, for this run: the owner decides who may book it
const plan = await own.post(`${base}/rate-plans`, { code: `SKY${tag.slice(-4)}`, name: PLAN, residency: 'RESIDENT' });
const types = (await own.get(`${base}/room-types`)).items.filter((x) => x.status === 'ACTIVE');
await own.put(`${base}/rate-plans/${plan.id}/base-rates`, { items: types.map((x) => ({ roomTypeId: x.id, amount: '9000', extraAdult: '2000', extraChild: '1000' })) });
const billers = (await own.get('/v1/companies')).items.filter((c) => c.status === 'ACTIVE');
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

  // 1. the agent, with its IATA number, a percentage on fees too, how it is settled and the company that bills for it
  await go('/finance?tab=agents'); await page.getByRole('heading', { name: 'Commission agents' }).waitFor();
  const form = page.locator('form.card');
  await form.getByLabel('Name', { exact: true }).fill(NAME); await form.getByLabel(/^Phone/).fill(PHONE);
  await form.getByLabel('How they are paid').selectOption('PERCENT'); await form.getByRole('textbox', { name: 'Percentage (%)' }).fill('12');                    // 12%: not main's 10%, whose check looks for that text
  await form.getByLabel('Commission on cancellation and no-show fees too').check();
  await form.getByLabel('How the commission is settled').selectOption('THEY_DEDUCT');
  await form.getByLabel(/IATA number/).fill(IATA);
  if (billers.length) await form.getByLabel(/Company that bills for them/).selectOption({ label: billers[0].name });
  if (shots) await form.screenshot({ path: `${shots}/d5s1-form.png` });
  await form.getByRole('button', { name: 'Add an agent' }).click();
  const row = page.getByRole('row').filter({ hasText: NAME }); await row.waitFor();
  check('the row shows the IATA number and the terms', (await row.innerText()).includes(`IATA ${IATA}`) && (await row.innerText()).includes('12% of the room charge · also on fees · They keep it out of what they pay us'));
  if (shots) await page.screenshot({ path: `${shots}/d5s1-agents.png` });
  agent = (await own.get(`${base}/commission/agents`)).items.find((a) => a.name === NAME);
  check('saved with its profile', agent?.iataCode === IATA && agent?.settlement === 'THEY_DEDUCT' && agent?.terms?.onFees === true && (billers.length ? agent?.companyId === billers[0].id : true));
  await setLang(page, 'ur');
  await go('/finance?tab=agents'); const rowUr = page.getByRole('row').filter({ hasText: NAME }); await rowUr.waitFor();
  check('the row reads in Urdu', (await rowUr.innerText()).includes('کمرے کے کرائے کا 12% · فیس پر بھی · وہ ہمیں ادائیگی میں سے کاٹ لیتے ہیں'));
  if (shots) await page.screenshot({ path: `${shots}/d5s1-agents-ur.png` });
  await setLang(page, 'en');

  // 2. the rate is sold to this agent only
  await go('/admin?tab=rates');
  await page.getByRole('button', { name: PLAN, exact: true }).click();
  const sold = page.getByRole('region', { name: 'Who can book this rate' });
  await sold.getByLabel('Who can book this rate').selectOption('AGENT');
  await sold.getByLabel(NAME).check();
  if (shots) await sold.screenshot({ path: `${shots}/d5s1-soldto.png` });
  await sold.getByRole('button', { name: 'Save' }).click();
  await sold.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  const p2 = await own.get(`${base}/rate-plans/${plan.id}`);
  check('the rate is for the agent only', p2.audience === 'AGENT' && p2.companyIds.length === 1 && p2.companyIds[0] === agent.id);

  // 3. booked through the agent: its rate is offered
  await go('/reservations?tab=bookings&new=1');
  const sheet = page.getByRole('dialog', { name: 'New booking' }); await sheet.waitFor();
  await sheet.getByLabel(/Brought by an agent/).selectOption({ label: `${NAME} (${PHONE})` });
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
  const found = (await own.get(`${base}/reservations?q=${encodeURIComponent(GUEST)}`)).items[0];
  booking = await own.get(`${base}/reservations/${found.reservationId}`);
  check('the booking names the agent', booking.agent?.id === agent.id);
  await page.keyboard.press('Escape');

  // 4. on the booking, and in the list
  await go(`/reservations/${booking.id}`);
  const who = page.getByLabel('Commission agent', { exact: true });
  await who.waitFor();
  check('the booking shows its agent', (await who.inputValue()) === agent.id);
  await who.selectOption('');
  await page.getByRole('alert').filter({ hasText: 'a rate for its contracted agent or company only' }).waitFor();
  check('it cannot be taken off while the room is on the agent rate', true);
  if (shots) await page.screenshot({ path: `${shots}/d5s1-booking.png` });
  await go('/reservations?tab=bookings');
  await page.getByRole('searchbox').first().fill(GUEST);
  await page.getByText(`Commission agent: ${NAME}`).first().waitFor();
  check('the list shows the agent', true);
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  if (booking) await own.post(`${base}/reservations/${booking.id}/cancel`, { reason: 'Browser test' }).catch((e) => console.log('cancel', e.code));
  const pl = await own.get(`${base}/rate-plans/${plan.id}`).catch(() => null);
  if (pl) await own.patch(`${base}/rate-plans/${plan.id}`, { status: 'INACTIVE', version: pl.version }).catch((e) => console.log('plan off', e.code));
  if (agent) await own.patch(`/v1/booking-agents/${agent.id}`, { active: false }).catch((e) => console.log('agent off', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
