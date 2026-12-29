// Browser test, Phase 2 D5 slice 2: commission per agent and per rate plan, on main's commission agents. The manager gives a rate its own commission percentage
// on Rates, then makes it earn none; on Finance, Commission, picks an agent to see its entries (a fee entry from the agent's terms), what is owed to each agent,
// and its statement; the travel agent report shows what the agent brought in; Urdu. The demo has no ledger switched on, so commission is never worked out there:
// the one entry shown is a display-only row put in for the run and taken out at the end. The agent is added by the owner (the list belongs to the whole
// business); the manager is given a second factor for the run; the booking is cancelled, the rate and the agent switched off.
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
const P = props.find((p) => p.name.endsWith('Boulevard')); const pid = P.id, base = `/v1/properties/${pid}`, bd = P.businessDate;
const plus = (n) => new Date(Date.parse(`${bd}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const tag = String(Date.now()).slice(-6);
const NAME = `Sky Comm ${tag}`, PLAN = `Comm rate ${tag}`, GUEST = `Comm Guest ${tag}`;
let fixture = null;
const mfaWas = psql(`SELECT mfa_enabled FROM staff_user WHERE email = '${EMAIL}'`) === 't';
process.on('exit', () => {
  if (fixture) psql(`DELETE FROM commission_accrual WHERE id = '${fixture}'`);
  psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${EMAIL}'); UPDATE staff_user SET mfa_enabled = ${mfaWas} WHERE email = '${EMAIL}'`);
});
const secret = (await mgr.post('/v1/auth/mfa/enroll')).secret; const s0 = stepNow();
await mgr.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
const own = await session('owner@sunset.local');
const agent = await own.post('/v1/booking-agents', { name: NAME, iataCode: `28${tag}`, terms: { kind: 'PERCENT', pct: 12, onFees: true } });   // 12%: not main's 10%, whose check (agents.mjs) looks for that text
const plan = await mgr.post(`${base}/rate-plans`, { code: `CM${tag.slice(-4)}`, name: PLAN, residency: 'RESIDENT' });
const types = (await mgr.get(`${base}/room-types`)).items.filter((x) => x.status === 'ACTIVE');
await mgr.put(`${base}/rate-plans/${plan.id}/base-rates`, { items: types.map((x) => ({ roomTypeId: x.id, amount: '9000', extraAdult: '2000', extraChild: '1000' })) });
const g = await mgr.post('/v1/guests', { fullName: GUEST, phone: `0302${tag}1`, nationality: 'PK' });
const q = await mgr.post(`${base}/quotes`, { arrival: plus(1), departure: plus(3), adults: 2, children: 0, channel: 'AGENT', agentId: agent.id });
const booking = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'TRAVEL_AGENT', lines: [{ quoteToken: q.options.find((o) => o.plan.code === 'BAR').quoteToken }] }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const tenant = psql(`SELECT tenant_id FROM booking_agent WHERE id = '${agent.id}'`);
fixture = psql(`INSERT INTO commission_accrual (tenant_id, property_id, reservation_id, source, settlement, base_minor, pct, amount_minor, arrival, checkout_date, accrued_on, agent_id, kind, earned_on, rule_from)
  VALUES ('${tenant}', '${pid}', '${booking.id}', 'TRAVEL_AGENT', 'WE_PAY', 1800000, 12, 216000, '${plus(1)}', '${bd}', '${bd}', '${agent.id}', 'PERCENT', 'FEE', 'AGENT') RETURNING id`).split('\n')[0];
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);                                           // the sign-in below needs the next code

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let page;
try {
  page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(EMAIL); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(totp(secret, stepNow())); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };

  // 1. a rate with its own commission, then one that earns none
  await go('/admin?tab=rates');
  await page.getByRole('button', { name: PLAN, exact: true }).click();
  const card = page.getByRole('region', { name: 'Commission on this rate' });
  check('a new rate takes the agent’s or the source’s commission', (await card.getByLabel('Commission on this rate').inputValue()) === 'THEIRS');
  await card.getByLabel('Commission on this rate').selectOption('OWN');
  await card.getByRole('textbox', { name: 'Percentage (%)' }).fill('5');
  if (shots) await card.screenshot({ path: `${shots}/d5s2-plan.png` });
  await card.getByRole('button', { name: 'Save' }).click(); await card.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  check('the rate has 5% of its own', (await mgr.get(`${base}/rate-plans/${plan.id}`)).commissionPct === 5);
  await card.getByLabel('Commission on this rate').selectOption('NONE');
  await card.getByRole('button', { name: 'Save' }).click(); await card.getByRole('button', { name: 'Save' }).waitFor({ state: 'detached' });
  const p2 = await mgr.get(`${base}/rate-plans/${plan.id}`);
  check('then earns none', p2.commissionable === false && p2.commissionPct === null);
  await setLang(page, 'ur');
  const cardUr = page.getByRole('region', { name: 'اس ریٹ پر کمیشن' });
  check('the card reads in Urdu', (await cardUr.getByLabel('اس ریٹ پر کمیشن').evaluate((x) => x.selectedOptions[0].textContent)) === 'کوئی نہیں: اس ریٹ پر کمیشن نہیں بنتا');
  await setLang(page, 'en');

  // 2. commission per agent
  await go('/finance?tab=commissions');
  const agentPick = page.getByLabel(/^Commission agent/);                                  // the statement's, then the list's: one choice for both
  await agentPick.nth(1).waitFor();
  await agentPick.nth(1).selectOption({ label: NAME });
  const row = page.getByRole('row').filter({ hasText: GUEST });
  await row.waitFor();
  check('the entry names the agent and the fee', /cancellation or no-show fee/.test(await row.innerText()) && (await row.innerText()).includes(NAME));
  check('and says the percentage is the agent’s', (await row.innerText()).includes('agent’s terms'));
  check('what is owed to each agent', await page.getByText(new RegExp(`Owed to agents:.*${NAME}`)).isVisible());
  check('the statement follows the same agent', (await agentPick.nth(0).inputValue()) === agent.id);
  const href = await page.getByRole('link', { name: /Print the statement|Print/ }).first().getAttribute('href');
  check('the statement is for that agent', href.includes(`agentId=${agent.id}`));
  if (shots) await page.screenshot({ path: `${shots}/d5s2-finance.png`, fullPage: true });
  const st = await mgr.get(`${base}/commission/statement?month=${bd.slice(0, 7)}&agentId=${agent.id}`);
  check('the statement has the agent’s section', st.sections.length === 1 && st.sections[0].label === `Agent: ${NAME} (IATA 28${tag})`);

  // 3. the travel agent report
  await go('/reports/center?r=agent-production');
  await page.getByRole('heading', { name: 'Travel agent production and commission' }).first().waitFor();
  await page.getByRole('row').filter({ hasText: NAME }).first().waitFor({ timeout: 10000 });
  check('the report shows the agent', true);
  if (shots) await page.screenshot({ path: `${shots}/d5s2-report.png` });
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
  if (shots && page) await page.screenshot({ path: `${shots}/d5s2-error.png`, fullPage: true }).catch(() => {});
} finally {
  await browser.close();
  if (fixture) { psql(`DELETE FROM commission_accrual WHERE id = '${fixture}'`); fixture = null; }
  await mgr.post(`${base}/reservations/${booking.id}/cancel`, { reason: 'Browser test' }).catch((e) => console.log('cancel', e.code));
  const pl = await mgr.get(`${base}/rate-plans/${plan.id}`).catch(() => null);
  if (pl) await mgr.patch(`${base}/rate-plans/${plan.id}`, { status: 'INACTIVE', version: pl.version }).catch((e) => console.log('plan off', e.code));
  await own.patch(`/v1/booking-agents/${agent.id}`, { active: false }).catch((e) => console.log('agent off', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
