// Browser test, Phase 2 D4 slice 5: the income audit the morning after the night audit.
// It CLOSES THE RAMNA BRANCH'S BUSINESS DAY, so run it only against a scratch database (after scripts/reset-dev.sh). Closing a day before it is over takes
// a second factor: the owner is given one for the close and it is taken away straight after.
// A guest is checked in at Ramna and cash is paid out to them from a drawer; the drawer is counted 100 short and the owner closes the day. The inbox asks for
// the income audit; there the paid-out is marked as checked, the drawer difference as corrected, and the day is signed off; the screen reads in Urdu. The
// automatic night run is main's, and is tested in nightauto.mjs and apps/api/test/night-run-automatic.test.ts. The guest stays in the house.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { BASE, PASSWORD, session, addDays, setLang } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const own = await session('owner@sunset.local');
const OWNER = 'owner@sunset.local';
if (Number(psql(`SELECT count(*) FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}')`)) > 0) { console.log('The owner already has a second factor: run this on a fresh demo database (scripts/reset-dev.sh).'); process.exit(1); }
const mfaWas = psql(`SELECT mfa_enabled FROM staff_user WHERE email = '${OWNER}'`) === 't';
const dropMfa = () => psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}'); UPDATE staff_user SET mfa_enabled = ${mfaWas} WHERE email = '${OWNER}'`);
process.on('exit', dropMfa);
const props = (await own.get('/v1/me/properties')).items;
const P = props.find((p) => p.name.endsWith('Ramna'));
const pid = P.id, bd = P.businessDate, base = `/v1/properties/${pid}`;
const tag = String(Date.now()).slice(-6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (what, test, ms = 7 * 60_000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await test(); if (v) return v; await sleep(10_000); } throw new Error(`timed out waiting for ${what}`); };

// a guest in the house, and cash paid out to them from an open drawer
const g = await own.post('/v1/guests', { fullName: `Audit Guest ${tag}`, phone: `0308${tag}1`, nationality: 'PK' });
const q = await own.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, 2), adults: 2, children: 0, residency: 'RESIDENT' });
const opt = q.options.filter((o) => o.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0];
const r = await own.post(`${base}/reservations`, { guestId: g.id, source: 'WALK_IN', lines: [{ quoteToken: opt.quoteToken }] }, ik());
const free = (await own.get(`${base}/available-rooms?roomTypeId=${opt.roomType.id}&arrival=${bd}&departure=${addDays(bd, 2)}`)).items;
const room = free.find((x) => x.rank?.ready) ?? free[0];
if (!room.rank?.ready) await own.put(`${base}/housekeeping/rooms/${room.id}/status`, { status: 'CLEAN' });
await own.post(`${base}/reservations/${r.id}/rooms/${r.lines[0].id}/check-in`, { roomId: room.id, occupants: [{ fullName: `Audit Guest ${tag}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: `35202777${tag.slice(0, 4)}1`, nationality: 'PK' }] });
const sess = await own.post(`${base}/cashier/sessions`, { openingFloat: '5000', registerName: `Audit ${tag}` });
await own.post(`${base}/reservations/${r.id}/paid-outs`, { amount: '500', payee: 'Rickshaw driver', reason: 'Taxi from the station' }, ik());   // a paid-out is sent with its key, so a repeat pays once

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel('Property', { exact: true }).first(); await sel.locator('option', { hasText: 'Sunset BnB Ramna' }).waitFor({ state: 'attached' });
  await sel.selectOption({ label: 'Sunset BnB Ramna' });
  const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };

  // 1. the drawer is counted, 100 short, and the owner closes the day
  await own.post(`${base}/cashier/sessions/${sess.id}/close`, { counted: '4400' });
  const secret = (await own.post('/v1/auth/mfa/enroll')).secret; await own.post('/v1/auth/mfa/confirm', { code: totp(secret, stepNow()) });
  const st = await own.get(`${base}/night-audit/status`);
  const run = await own.post(`${base}/night-audit/runs`, { overrides: st.needsOverride.map((kind) => ({ kind, reason: 'e2e: closing the day for the income audit test' })) });
  dropMfa();
  check('the day is closed', run.status === 'COMPLETED' && run.businessDate === bd && (await own.get('/v1/me/properties')).items.find((p) => p.id === pid).businessDate !== bd);

  // 2. the income audit: the paid-out checked, the drawer difference corrected, the day signed off
  await page.reload(); await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();          // the screens read the closed day afresh
  check('still at Ramna', (await sel.evaluate((x) => x.selectedOptions[0].textContent)) === 'Sunset BnB Ramna');
  await go('/inbox');
  await page.getByText(`The income audit for ${bd} is waiting`, { exact: false }).first().waitFor();
  check('the inbox asks for the income audit', true);
  await go('/reports?tab=incomeaudit');
  await page.getByRole('heading', { name: 'Income audit' }).waitFor();
  const paid = page.getByRole('region', { name: 'Cash paid out' });
  const drawer = page.getByRole('region', { name: 'Cash drawer differences' });
  await paid.waitFor();
  check('the paid-out is listed', await paid.getByText('500').first().isVisible());
  check('the drawer difference is listed', await drawer.getByText(`Audit ${tag}`, { exact: false }).isVisible());
  check('the screen says who closed the day', !(await own.get(`${base}/income-audit/${bd}`)).closedAutomatically && await page.getByText(/^Closed .+ by .+\.$/).first().isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s5-income.png`, fullPage: true });
  await paid.getByRole('button', { name: 'Checked', exact: true }).first().click();
  await paid.getByText(/^Checked · /).first().waitFor();
  const line = drawer.getByRole('listitem').filter({ hasText: `Audit ${tag}` });
  await line.getByRole('button', { name: 'Corrected…' }).click();
  await line.getByLabel('What was done').fill('Counted again: 100 short, the cashier was told');
  await line.getByRole('button', { name: 'Save the correction' }).click();
  await line.getByText(/^Corrected · /).waitFor();
  check('a correction says what was done', await line.getByText('Counted again: 100 short', { exact: false }).isVisible());
  const others = await own.get(`/v1/properties/${pid}/income-audit/${bd}`);
  for (const c of others.checks) for (const l of c.items) if (!l.mark && !c.whole) await own.post(`${base}/income-audit/${bd}/marks`, { kind: c.kind, ref: l.ref, outcome: 'CHECKED' });   // anything else the demo day had
  await page.reload(); await page.getByRole('heading', { name: 'Income audit' }).waitFor();
  await page.getByLabel('Note (optional)').fill('Day agrees after the drawer recount');
  await page.getByRole('button', { name: 'Sign off', exact: true }).click();
  await page.getByRole('status').getByText(/Signed off by/).waitFor();
  check('the day is signed off', await page.getByRole('status').getByText(/corrected/).isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s5-signed.png`, fullPage: true });

  // 3. in Urdu
  await setLang(page, 'ur');
  await page.getByRole('heading', { name: 'انکم آڈٹ' }).waitFor();
  check('the income audit reads in Urdu', await page.getByText('نقد ادائیگیاں').first().isVisible());
  await setLang(page, 'en');
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  const s = await own.get(`${base}/cashier/sessions/${sess.id}`).catch(() => null);
  if (s && s.status === 'OPEN') await own.post(`${base}/cashier/sessions/${sess.id}/close`, { counted: '4500' }).catch((e) => console.log('close', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
