// Browser test, Phase 2 D3 slice 1: the manager writes departure instructions and asks guests about themselves (Guest information); a guest
// ticks preferences and adds a birthday on their booking page (phone width and Urdu too); a guest leaving tomorrow sees "Before you leave";
// the round gives the desk a task for the birthday and emails the departure words; the profile shows what the guest chose, and the desk adds
// a date. Everything is put back: the branch's guest information, the bookings (cancelled, or checked out), the tasks and the departure records.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { BASE, PASSWORD, session, addDays, cnic } from './lib.mjs';
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const OUTBOX = process.env.MAIL_DEV_OUTBOX ?? '/tmp/claude-0/s/409137641966/scratchpad/mail.jsonl';
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const base = `/v1/properties/${pid}`;
const bd = props.find((p) => p.id === pid).businessDate;
const tag = String(Date.now()).slice(-6);
const started = psql('SELECT now()');
const infoBefore = psql(`SELECT coalesce(guest_info::text, '') FROM property WHERE id = '${pid}'`);
process.on('exit', () => {                                                                   // whatever happens: the branch's guest information is put back
  psql(infoBefore ? `UPDATE property SET guest_info = '${infoBefore.replace(/'/g, "''")}'::jsonb WHERE id = '${pid}'` : `UPDATE property SET guest_info = NULL WHERE id = '${pid}'`);
  psql(`DELETE FROM departure_notice WHERE property_id = '${pid}' AND created_at >= '${started}'`);
});
const stay = async (name, nights, email) => {
  const g = await mgr.post('/v1/guests', { fullName: name, phone: `0308${tag}${nights}`, nationality: 'PK', ...(email ? { email } : {}) });
  const q = await mgr.post(`${base}/quotes`, { arrival: bd, departure: addDays(bd, nights), adults: 1, children: 0, residency: 'RESIDENT' });
  const r = await mgr.post(`${base}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, ik());
  const token = (await mgr.get(`${base}/reservations/${r.id}/guest-link`)).token;
  return { id: r.id, line: r.lines[0].id, guestId: g.id, token };
};
if (process.argv[2] === 'leave') { await leaveNow({ id: process.argv[3], line: process.argv[4] }); process.exit(0); }                    // clean-up by hand: node e2e/guestabout.mjs leave <booking> <room line>
const b1 = await stay(`About Guest ${tag}`, 2);                                              // arrives today, two nights: their birthday is tomorrow
const LEAVER = `leave${tag}@example.test`;
const b2 = await stay(`Leaving Guest ${tag}`, 1, LEAVER);                                    // in the house, leaves tomorrow
await mgr.post(`${base}/rooms/auto-assign`, { date: bd });
const room = (await mgr.get(`${base}/reservations/${b2.id}`)).lines[0].assignedRoom;
await (await session('sana@sunset.local')).put(`${base}/housekeeping/rooms/${room.id}/status`, { status: 'CLEAN' }).catch(() => {});      // as housekeeping would have it
await mgr.post(`${base}/reservations/${b2.id}/rooms/${b2.line}/check-in`, { roomId: room.id, occupants: [{ fullName: `Leaving Guest ${tag}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(tag) % 700), nationality: 'PK' }] });
const tomorrow = addDays(bd, 1);
/** The guest pays what the stay posted (cash, at a till opened for it) and checks out; the till is emptied and closed again. */
async function leaveNow(b) {
  const hira = await session('hira@sunset.local');
  const own = await hira.get(`${base}/cashier/sessions/current`).catch(() => null);
  const opened = own?.session ? null : await hira.post(`${base}/cashier/sessions`, { openingFloat: '0' }).catch((e) => { console.log('till', e.code); return null; });
  await mgr.post(`${base}/reservations/${b.id}/rooms/${b.line}/check-out`, { reason: 'Browser test' }).catch(async (e) => {
    if (e.code !== 'BALANCE_DUE') return console.log('check-out', e.code, e.message);
    const owes = /owes ([\d,]+(?:\.\d+)?)/.exec(e.message)?.[1]?.replace(/,/g, '');
    await hira.post(`${base}/reservations/${b.id}/payments`, { method: 'CASH', amount: owes }, ik()).catch((e2) => console.log('pay', e2.code, e2.message));
    await mgr.post(`${base}/reservations/${b.id}/rooms/${b.line}/check-out`, { reason: 'Browser test' }).catch((e2) => console.log('check-out', e2.code, e2.message));
  });
  if (!opened) return;                                                                        // someone's own till stays as it was
  const fig = await mgr.get(`${base}/cashier/sessions/${opened.id}`).catch(() => null);
  if (Number(fig?.expected?.amount ?? 0) > 0) await hira.post(`${base}/cashier/sessions/${opened.id}/drops`, { amount: fig.expected.amount, note: 'Banked after the test' }).catch((e) => console.log('drop', e.code));
  await hira.post(`${base}/cashier/sessions/${opened.id}/close`, { counted: '0' }).catch((e) => console.log('close till', e.code));
}
const WORDS = `Please leave your key at the desk ${tag}. A taxi to the airport takes 30 minutes.`;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  // 1. the manager writes the words and switches both on
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('manager@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  await page.evaluate(() => { window.location.hash = '/admin?tab=guestinfo'; });
  await page.getByRole('group', { name: 'Before guests leave' }).waitFor();
  await page.getByLabel('Departure instructions').fill(WORDS);
  await page.getByLabel('Email it to guests the evening before they leave').check();
  await page.getByLabel('Ask guests about their preferences and special days on the booking page').check();
  await page.getByRole('button', { name: 'Save guest information' }).first().click();
  await page.getByText('Saved. Guests see it straight away.').first().waitFor();
  const gi = await mgr.get(`${base}/guest-info`);
  check('guest information keeps the departure words and both switches', gi.departure === WORDS && gi.departureEmail === true && gi.askPreferences === true);
  if (shots) await page.locator('#gi-leaving').screenshot({ path: `${shots}/d3-guestinfo.png` });

  // 2. the guest tells the hotel about themselves on their booking page
  const gctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const gp = await gctx.newPage();
  gp.on('pageerror', (e) => { console.log('PAGEERROR guest', e.message); fail.push(`pageerror ${e.message}`); });
  await gp.goto(`${BASE}/#/b/${b1.token}`);
  const about = gp.locator('#bk-about');
  await about.getByRole('heading', { name: 'About you' }).waitFor();
  check('the page asks about the guest, with the branch’s preference list', await about.getByLabel('Soft pillow').count() === 1 && await about.getByLabel('Vegetarian').count() === 1);
  await about.getByLabel('Soft pillow').check(); await about.getByLabel('Vegetarian').check();
  await about.getByRole('button', { name: 'Add a day' }).click();
  const add = about.getByRole('group', { name: 'Add a day' });
  await add.getByLabel('What is it?').selectOption('BIRTHDAY');
  await add.locator('label', { hasText: /^Month/ }).locator('select').selectOption(String(Number(tomorrow.slice(5, 7))));
  await add.locator('label', { hasText: /^Day/ }).locator('select').selectOption(String(Number(tomorrow.slice(8, 10))));
  await add.getByLabel('Whose, or what (optional)').fill('My birthday');
  await add.getByRole('button', { name: 'Add' }).click();
  check('the day is listed before saving', await about.getByRole('list', { name: 'Days you celebrate' }).getByText(/Birthday/).count() === 1);
  await about.getByRole('button', { name: 'Save' }).click();
  await about.getByText('Saved. Thank you!').waitFor();
  const prof = await mgr.get(`/v1/guests/${b1.guestId}/profile`);
  check('the guest’s choices are on their profile, marked as theirs', JSON.stringify(prof.preferences.map((p) => [p.name, p.source]).sort()) === JSON.stringify([['Soft pillow', 'GUEST'], ['Vegetarian', 'GUEST']]));
  const occ = (await mgr.get(`/v1/guests/${b1.guestId}/occasions`)).items;
  check('the birthday is on the profile, from the guest', occ.length === 1 && occ[0].kind === 'BIRTHDAY' && occ[0].source === 'GUEST' && occ[0].note === 'My birthday');
  if (shots) await about.screenshot({ path: `${shots}/d3-about.png` });
  await gp.reload(); await about.getByRole('heading', { name: 'About you' }).waitFor();
  check('reopened, the page shows what they chose', await about.getByLabel('Soft pillow').isChecked() && await about.getByRole('list', { name: 'Days you celebrate' }).getByText(/My birthday/).count() === 1);
  // phone width, then Urdu
  await gp.setViewportSize({ width: 390, height: 844 });
  const wide = await gp.evaluate(() => document.documentElement.scrollWidth);
  check('no sideways scrolling at phone width', wide <= 392);
  if (shots) await about.screenshot({ path: `${shots}/d3-about-phone.png` });
  const urdu = gp.getByRole('button', { name: /اردو/ }).first();
  if (await urdu.count()) {
    await urdu.click();
    await about.getByRole('heading', { name: 'آپ کے بارے میں' }).waitFor();
    check('in Urdu, right to left', (await gp.evaluate(() => document.documentElement.dir)) === 'rtl');
    if (shots) await about.screenshot({ path: `${shots}/d3-about-urdu.png` });
  } else check('a way to switch the page to Urdu', false);

  // 3. the guest who leaves tomorrow sees how to leave
  const lp = await gctx.newPage();
  await lp.goto(`${BASE}/#/b/${b2.token}`);
  const leave = lp.locator('#bk-leave');
  await leave.waitFor({ timeout: 10_000 }).catch(() => {});
  if (!(await leave.count())) { await lp.evaluate(() => localStorage.clear()); await lp.reload(); }
  const leaveText = await leave.innerText().catch(() => '');
  check('"Before you leave" shows the branch’s words and the check-out time', leaveText.includes(WORDS) && /Check-out is on|چیک آؤٹ/.test(leaveText));
  if (shots) await leave.screenshot({ path: `${shots}/d3-leave.png` });

  // 4. the round: a task for the birthday, and the departure email
  const outboxBefore = existsSync(OUTBOX) ? readFileSync(OUTBOX, 'utf8').split('\n').filter(Boolean).length : 0;
  const run = await mgr.post(`${base}/guest-notices/run`, {});
  check('the round reminded the desk and sent departure messages', run.reminders >= 1 && run.departures >= 1);
  const mails = existsSync(OUTBOX) ? readFileSync(OUTBOX, 'utf8').split('\n').filter(Boolean).slice(outboxBefore).map((l) => JSON.parse(l)) : [];
  const mine = mails.find((m) => m.to === LEAVER);
  check('the leaving guest got the departure words by email', !!mine && /^Before you check out/.test(mine.subject) && mine.text.includes(WORDS));
  const notice = psql(`SELECT status FROM departure_notice WHERE reservation_id = '${b2.id}'`);
  check('the message is recorded once for the booking', notice === 'SENT');
  const again = await mgr.post(`${base}/guest-notices/run`, {});
  check('running again sends nothing more to them', !(existsSync(OUTBOX) ? readFileSync(OUTBOX, 'utf8') : '').split('\n').filter(Boolean).slice(outboxBefore + mails.length).some((l) => l.includes(LEAVER)) && again.reminders === 0);

  // 5. the desk: the task is on today's list, added automatically; the profile shows the guest's choices; the desk adds a date
  await page.evaluate(() => { window.location.hash = '/reservations?tab=services'; });
  const task = page.getByText(new RegExp(`Birthday on .*during this stay: My birthday`)).first();
  await task.waitFor({ timeout: 10_000 }).catch(() => {});
  check('the birthday task is on the front desk list', await task.count() === 1);
  const card = page.locator('li', { has: page.getByText(/during this stay: My birthday/) }).first();
  check('it says it was added automatically', await card.getByText('Added automatically').count() === 1);
  if (shots && await card.count()) await card.screenshot({ path: `${shots}/d3-task.png` });
  await page.evaluate((id) => { window.location.hash = `/guests?guest=${id}`; }, b1.guestId);
  const occBox = page.getByRole('region', { name: 'Special occasions' });
  await occBox.waitFor();
  check('the profile lists the guest’s birthday, from their booking page', await occBox.getByText('from the guest’s booking page').count() === 1);
  const prefBox = page.getByRole('region', { name: 'Preferences', exact: true });
  await prefBox.getByText(/Chosen by the guest/).waitFor({ timeout: 8000 }).catch(() => {});        // this part of the profile loads on its own
  const prefText = await prefBox.innerText().catch(() => '');
  check('the profile says which preferences the guest chose', prefText.includes('Chosen by the guest on their booking page: Soft pillow, Vegetarian'));
  if (!prefText.includes('Chosen by the guest')) console.log('PREFERENCES:', prefText.replace(/\s+/g, ' ').slice(0, 400));
  if (shots) await prefBox.screenshot({ path: `${shots}/d3-prefs.png` }).catch(() => {});
  await occBox.getByRole('button', { name: 'Add a date' }).click();
  const f = occBox.getByRole('group', { name: 'Add a date' });
  await f.getByLabel('What is it?').selectOption('ANNIVERSARY'); await f.locator('label', { hasText: /^Month/ }).locator('select').selectOption('3'); await f.locator('label', { hasText: /^Day/ }).locator('select').selectOption('14');
  await f.getByLabel('Year (optional)').fill('2015'); await f.getByLabel('Whose, or what (optional)').fill('Wedding');
  await f.getByRole('button', { name: 'Save date' }).click();
  await occBox.getByText(/Wedding/).waitFor();
  check('the desk added an anniversary', (await mgr.get(`/v1/guests/${b1.guestId}/occasions`)).items.some((o) => o.kind === 'ANNIVERSARY' && o.year === 2015 && o.source === 'STAFF'));
  if (shots) await occBox.screenshot({ path: `${shots}/d3-occasions.png` });
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); } finally {
  await browser.close();
  // the tasks go, the first booking is cancelled and the second checks out (nothing was charged yet)
  for (const t of (await mgr.get(`${base}/reservations/${b1.id}/traces`).catch(() => ({ items: [] }))).items ?? []) await mgr.post(`${base}/traces/${t.id}/remove`, {}).catch((e) => console.log('trace', e.code));
  await mgr.post(`${base}/reservations/${b1.id}/cancel`, { reason: 'Browser test', code: 'PLANS_CHANGED' }).catch((e) => console.log('cancel', e.code, e.message));
  await leaveNow(b2);
}
console.log(fail.length ? `${fail.length} FAILED` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
