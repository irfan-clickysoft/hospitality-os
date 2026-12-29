// Browser test, Phase 2 D4 slice 4: changing many bookings at once. On the bookings list the owner narrows the list to three bookings, picks them all and
// adds a note to each; then gives two of them a corporate rate; cancels one; and tries a price change on a cancelled booking and a live one, which changes
// the live one and lists the cancelled one with the reason. The runs are listed on the page, and the screen reads in Urdu. Everything is cancelled at the end.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { BASE, PASSWORD, session, addDays, setLang } from './lib.mjs';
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
const arrival = addDays(bd, 20);

const made = [];
for (const [k, n] of [['A', 1], ['B', 2], ['C', 3]]) {
  const g = await mgr.post('/v1/guests', { fullName: `Bulk ${k} ${tag}`, phone: `0309${tag}${n}`, nationality: 'PK' });
  const q = await mgr.post(`${base}/quotes`, { arrival, departure: addDays(arrival, 2), adults: 2, children: 0, residency: 'RESIDENT' });
  const opt = q.options.filter((o) => o.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0];
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, ik());
  made.push({ id: r.id, line: r.lines[0].id, name: `Bulk ${k} ${tag}`, total: r.lines[0].total?.amount });
}
const [A, B, C] = made;
const detail = (r) => mgr.get(`${base}/reservations/${r.id}`);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});

  const list = async () => {
    await page.evaluate((q) => { window.location.hash = `/reservations?q=${encodeURIComponent(q)}`; }, tag);
    await page.getByRole('list', { name: 'Bookings' }).getByText(`Bulk C ${tag}`).waitFor();
  };
  const pickAndOpen = async (names) => {
    await list();
    const start = page.getByRole('button', { name: 'Change many' });
    if (await start.count()) await start.click();
    for (const n of names) await page.getByRole('checkbox', { name: new RegExp(`^Pick ${n}`) }).check();
    await page.getByRole('region', { name: 'Bookings picked' }).getByRole('button', { name: 'Change them' }).click();
    const dlg = page.getByRole('dialog', { name: `Change ${names.length} bookings` });
    await dlg.waitFor(); return dlg;
  };

  // 0. the filters are there
  await list();
  check('the list can be narrowed by source', await page.getByLabel('Source').isVisible());
  check('and by market segment', await page.getByLabel('Market segment').isVisible());

  // 1. all three get a note
  await page.getByRole('button', { name: 'Change many' }).click();
  await page.getByLabel('Pick all 3 shown').check();
  check('three are picked', await page.getByRole('region', { name: 'Bookings picked' }).getByText('3 picked').isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s4-picked.png`, fullPage: false });
  await page.getByRole('region', { name: 'Bookings picked' }).getByRole('button', { name: 'Change them' }).click();
  let dlg = page.getByRole('dialog', { name: 'Change 3 bookings' });
  await dlg.getByLabel('Add a note').check();
  await dlg.getByLabel(/^Note \(added at the end/).fill('Wedding guests: welcome drinks at 18:00');
  check('the count is shown before anything changes', await dlg.getByText('3 bookings will get the note').isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s4-note.png`, fullPage: false });
  await dlg.getByRole('button', { name: 'Change 3' }).click();
  await dlg.getByText('All 3 done').waitFor();
  check('each booking has the note', (await Promise.all(made.map(detail))).every((d) => d.notes.internal?.endsWith('Wedding guests: welcome drinks at 18:00')));
  await dlg.getByRole('button', { name: 'Close' }).last().click();

  // 2. a corporate rate on two of them
  dlg = await pickAndOpen([A.name, B.name]);
  await dlg.getByLabel('Change the price of the nights to come').check();
  await dlg.getByRole('textbox', { name: 'Percentage off' }).fill('15');
  await dlg.getByLabel('Reason for discount').selectOption('CORPORATE');
  await dlg.getByRole('button', { name: 'Change 2' }).click();
  await dlg.getByText('All 2 done').waitFor();
  const [dA, dB, dC] = await Promise.all(made.map(detail));
  check('both are 15% cheaper', Number(dA.lines[0].total.amount) === Math.round(Number(A.total) * 85) / 100 && Number(dB.lines[0].total.amount) === Math.round(Number(B.total) * 85) / 100);
  check('the third is unchanged', dC.lines[0].total.amount === C.total);
  await dlg.getByRole('button', { name: 'Close' }).last().click();

  // 3. one is cancelled
  dlg = await pickAndOpen([A.name]);
  await dlg.getByLabel('Cancel the rooms picked').check();
  await dlg.getByLabel('Why they are cancelled').selectOption('PLANS_CHANGED');
  check('the fee rule is explained', await dlg.getByText(/own cancellation terms decide its fee/).isVisible());
  await dlg.getByRole('button', { name: 'Change 1' }).click();
  await dlg.getByText('All 1 done').waitFor();
  check('it is cancelled', (await detail(A)).status === 'CANCELLED');
  await dlg.getByRole('button', { name: 'Close' }).last().click();

  // 4. a price change on a cancelled booking and a live one: the live one changes, the cancelled one is listed with the reason
  dlg = await pickAndOpen([A.name, C.name]);
  await dlg.getByLabel('Change the price of the nights to come').check();
  await dlg.getByLabel('How the price changes').selectOption('OFF');
  await dlg.getByRole('textbox', { name: 'Amount off each night' }).fill('1000');
  await dlg.getByLabel('Reason for discount').selectOption('LOYALTY');
  await dlg.getByRole('button', { name: 'Change 2' }).click();
  await dlg.getByText('1 done, 1 not changed').waitFor();
  const notChanged = dlg.getByRole('list', { name: 'Not changed' });
  check('the cancelled booking is listed with the reason', await notChanged.getByText(A.name, { exact: false }).isVisible() && await notChanged.getByText('This stay is over.').isVisible());
  check('the live one is 1,000 a night cheaper', Number((await detail(C)).lines[0].total.amount) === Number(C.total) - 2000);
  if (shots) await page.screenshot({ path: `${shots}/d4s4-result.png`, fullPage: false });
  await dlg.getByRole('button', { name: 'Close' }).last().click();

  // 5. the runs are kept on the page
  const runs = page.getByRole('region', { name: 'Changes made to many bookings' });
  await runs.getByText('1 done, 1 not changed').first().waitFor();
  check('the runs are listed', (await runs.getByRole('button', { name: 'Open' }).count()) >= 4);
  await runs.getByRole('button', { name: 'Open' }).first().click();
  await page.getByRole('dialog', { name: 'Change the price of the nights to come' }).getByText('This stay is over.').waitFor();
  check('a run can be opened again', await page.getByRole('dialog', { name: 'Change the price of the nights to come' }).getByText('This stay is over.').isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s4-runs.png`, fullPage: false });
  await page.getByRole('dialog', { name: 'Change the price of the nights to come' }).getByRole('button', { name: 'Close' }).last().click();

  // 6. in Urdu
  await setLang(page, 'ur');
  check('the list reads in Urdu', await page.getByRole('button', { name: 'چننا بند کریں' }).isVisible() && await page.getByText('کئی بکنگز میں کی گئی تبدیلیاں').isVisible());
  if (shots) await page.screenshot({ path: `${shots}/d4s4-ur.png`, fullPage: false });
  await setLang(page, 'en');
  check('the runs are recorded', Number(psql(`SELECT count(*) FROM bulk_run WHERE property_id = '${pid}' AND created_at > now() - interval '10 minutes'`)) >= 4);
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  for (const b of made) await mgr.post(`${base}/reservations/${b.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch(() => {});
  check('all three are cancelled', psql(`SELECT count(*) FROM reservation_room WHERE reservation_id IN (${made.map((b) => `'${b.id}'`).join(',')}) AND status <> 'CANCELLED'`) === '0');
}
console.log(fail.length ? `FAILED (${fail.length})` : `ALL PASSED`);
process.exit(fail.length ? 1 : 0);
