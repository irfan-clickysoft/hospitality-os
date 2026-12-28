// Browser test, Phase 2 D4 slice 5: the night audit on a schedule, and the income audit the morning after.
// It CLOSES THE RAMNA BRANCH'S BUSINESS DAY, so run it only against a scratch database, with the API's night-audit job on (NIGHT_AUDIT_SCHEDULER not 0).
// A guest is checked in at Ramna and cash is paid out to them from a drawer. The owner sets the automatic audit; the open drawer makes it wait (the screen and
// the inbox say why); once the drawer is counted (100 short), the job closes the day by itself. In the income audit the paid-out is marked as checked, the
// drawer difference as corrected, and the day is signed off; the screen reads in Urdu. The automatic audit is turned off at the end; the guest stays in the house.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, addDays, setLang } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const own = await session('owner@sunset.local');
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
await own.post(`${base}/reservations/${r.id}/paid-outs`, { amount: '500', payee: 'Rickshaw driver', reason: 'Taxi from the station' });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
let autoOn = false;
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Ramna' }).catch(() => {});
  const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };

  // 1. the owner lets the night audit run by itself at 02:00
  await go('/reports?tab=nightaudit');
  const card = page.getByRole('region', { name: 'Automatic night audit' });
  await card.waitFor();
  check('it is off to begin with', await card.getByText('Off', { exact: true }).isVisible());
  await card.getByLabel('Run it by itself at').selectOption('02:00');
  await card.getByRole('button', { name: 'Save' }).click(); autoOn = true;
  await card.getByText(/The night audit runs by itself at 02:00, the morning after, in the name of/).waitFor();
  check('the card says when and as whom it runs', true);
  if (shots) await card.screenshot({ path: `${shots}/d4s5-auto-on.png` });

  // 2. the open drawer makes it wait: the card and the inbox say why
  await waitFor('the automatic audit to wait', async () => (await own.get(`${base}/night-audit/auto`)).tries.find((t) => t.businessDate === bd && t.outcome === 'WAITING'));
  await page.reload(); await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  await card.waitFor();
  await card.getByText(`${bd}: the automatic audit is waiting`, { exact: false }).waitFor();
  check('the card shows it waiting', true);
  check('and why', await card.getByText(/cashier/i).first().isVisible());
  if (shots) await card.screenshot({ path: `${shots}/d4s5-auto-waiting.png` });
  await go('/inbox');
  await page.getByText(`The automatic night audit for ${bd} is waiting`, { exact: false }).first().waitFor();
  check('the inbox says the automatic audit is waiting', true);

  // 3. the drawer is counted, 100 short; the next round closes the day by itself
  await own.post(`${base}/cashier/sessions/${sess.id}/close`, { counted: '4400' });
  await waitFor('the automatic audit to close the day', async () => (await own.get('/v1/me/properties')).items.find((p) => p.id === pid).businessDate !== bd);
  const v = await own.get(`${base}/night-audit/auto`);
  const run = await own.get(`${base}/night-audit/runs/${v.tries[0].runId}`);
  check('the day was closed by itself', v.tries[0].outcome === 'STARTED' && run.mode === 'AUTO' && run.status === 'COMPLETED' && run.businessDate === bd);

  // 4. the income audit: the paid-out checked, the drawer difference corrected, the day signed off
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
  check('the day was closed by itself, says the screen', await page.getByText(/Closed by itself/).isVisible());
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

  // 5. in Urdu
  await setLang(page, 'ur');
  await page.getByRole('heading', { name: 'انکم آڈٹ' }).waitFor();
  check('the income audit reads in Urdu', await page.getByText('نقد ادائیگیاں').first().isVisible());
  await setLang(page, 'en');
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  if (autoOn) await own.put(`${base}/night-audit/auto`, { at: null }).catch((e) => console.log('auto off', e.code));
  const s = await own.get(`${base}/cashier/sessions/${sess.id}`).catch(() => null);
  if (s && s.status === 'OPEN') await own.post(`${base}/cashier/sessions/${sess.id}/close`, { counted: '4500' }).catch((e) => console.log('close', e.code));
}
console.log(fail.length ? `FAILED (${fail.length})` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
