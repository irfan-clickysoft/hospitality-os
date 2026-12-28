// Browser test, Phase 2 D9 slice 3: spending points. With a programme switched on and a point worth PKR 0.50 on a bill, the owner keeps a catalogue
// of rewards (one for every branch, one for Creek only) and gives a member a reward at Boulevard, then gives the points back. The member is in the house
// with laundry on the bill: the front desk pays part of it with points in the payment sheet and cannot give them back; the owner,
// who may cancel payments, gives them back there and the bill owes it again. A rate sold to loyalty members only is offered on the New booking form once
// the member number is given, with a button that books it for that member. The guest's booking page lists the rewards (also in Arabic), and the
// owner's screen reads in Urdu on a phone. At the end the demo is put back: the laundry comes off the bill, the check-in is undone, the bookings are
// cancelled, the rate is switched off and the programme goes.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { session, addDays, setLang, cnic, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.env.SHOTS ?? '.'; const stamp = Date.now().toString().slice(-6);
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const audit = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessible: ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`).join('; '));
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`no sideways scrolling: ${name}`, wide <= 1, `${wide}px`);
};
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const b32 = (x) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of x.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const OWNER = 'owner@sunset.local';
const tenant = psql(`SELECT tenant_id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
const ownerId = psql(`SELECT id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
if (psql(`SELECT count(*) FROM loyalty_programme WHERE tenant_id = '${tenant}'`) !== '0') throw new Error('The demo already has a loyalty programme; this check sets one up from the start, so it leaves that one alone and stops.');
process.on('exit', () => {                                                                     // whatever happens: the programme goes, as the demo had none, and the owner's second factor
  psql(`DELETE FROM loyalty_points WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_reward WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_stay WHERE tenant_id = '${tenant}';
    DELETE FROM loyalty_tier_change WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_member WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_earn_rule WHERE tenant_id = '${tenant}';
    DELETE FROM loyalty_tier WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_programme WHERE tenant_id = '${tenant}';
    DELETE FROM user_recovery_code WHERE user_id = '${ownerId}'; DELETE FROM user_mfa_totp WHERE user_id = '${ownerId}'; UPDATE staff_user SET mfa_enabled = false WHERE id = '${ownerId}'`);
});
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
await own.put('/v1/loyalty', { name: 'Sunset Rewards', nameUr: 'سن سیٹ ریوارڈز', active: true, numberPrefix: 'SB', guestPageJoin: false, pointValue: '0.50' });
const { secret } = await own.post('/v1/auth/mfa/enroll');                                     // giving points back is cancelling a payment: it needs a second factor
const s0 = stepNow(); await own.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });

const mgr = await session('manager@sunset.local');
const hira = await session('hira@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const g = await mgr.post('/v1/guests', { fullName: `Points Guest ${stamp}`, phone: `0304${stamp}1`, nationality: 'PK' });
let A = null; let plan = null; const extra = []; let lastStep = s0;
{ // the member in the house today: booked, given a room, the room cleaned, checked in
  const q = await mgr.post(`${P}/quotes`, { arrival: bd, departure: addDays(bd, 2), adults: 2, children: 0, residency: 'RESIDENT' });
  const opt = q.options.filter((x) => x.bookable !== false).sort((a, b) => (b.roomsLeft ?? 0) - (a.roomsLeft ?? 0))[0];
  if (!opt) throw new Error('no room free today at Boulevard');
  const r = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `d9r-${stamp}` });
  A = { id: r.id, line: r.lines[0].id, arrival: bd, guestId: g.id, name: `Points Guest ${stamp}`, token: (await mgr.get(`${P}/reservations/${r.id}/guest-link`)).token };
  await mgr.post(`${P}/rooms/auto-assign`, { date: bd });
  const room = (await mgr.get(`${P}/reservations/${A.id}`)).lines[0].assignedRoom;
  await (await session('sana@sunset.local')).put(`${P}/housekeeping/rooms/${room.id}/status`, { status: 'CLEAN' }).catch(() => {});
  await hira.post(`${P}/reservations/${A.id}/rooms/${A.line}/check-in`, { roomId: room.id, occupants: [{ fullName: A.name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp) % 700), nationality: 'PK' }] });
}
const member = await mgr.post(`${P}/loyalty/members`, { guestId: A.guestId });
psql(`INSERT INTO loyalty_points (tenant_id, member_id, kind, points, note, created_by) VALUES ('${tenant}', '${member.id}', 'ADJUST', 3000, 'Browser test: opening balance', '${ownerId}')`);
const folio = (await hira.get(`${P}/reservations/${A.id}/folio`)).folio;
const laundry = await hira.post(`${P}/folios/${folio.id}/charges`, { txnCode: 'LAUNDRY', amount: '800', description: 'Shirts' });
// a rate for loyalty members only, at Boulevard
const types = (await mgr.get(`${P}/room-types`)).items;
plan = await mgr.post(`${P}/rate-plans`, { code: `MEM${stamp.slice(-3)}`, name: `Members rate ${stamp}`, residency: 'RESIDENT', audience: 'MEMBER' });
await mgr.put(`${P}/rate-plans/${plan.id}/base-rates`, { items: types.map((t) => ({ roomTypeId: t.id, amount: '9000', extraAdult: '2000', extraChild: '1000' })) });
await sleep(Math.max(0, (s0 + 1) * 30_000 - Date.now() + 1500));                              // the next code for the browser sign-in

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
const pages = [];
try {
  const signIn = async (email, viewport = { width: 1366, height: 1000 }, mfa = null) => {
    const page = await (await browser.newContext({ viewport })).newPage(); pages.push(page);
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    if (mfa) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); lastStep = stepNow(); await page.getByLabel('Enter your 6-digit code').fill(totp(mfa, lastStep)); await page.locator('form button.primary').click(); }
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const ok = (page, part, method = 'POST') => page.waitForResponse((r) => r.url().includes(part) && r.request().method() === method && r.ok(), { timeout: 10_000 });

  // 1. the owner keeps the catalogue of rewards
  const o = await signIn(OWNER, undefined, secret);
  await go(o, '/admin?tab=loyalty');
  const prog = o.locator('[data-programme]'); await prog.waitFor();
  check('the programme shows what a point is worth on a bill', (await prog.getByLabel(/What one point is worth on a bill/).inputValue()) === '0.50');
  const rw = o.locator('[data-rewards]'); await rw.waitFor();
  await rw.getByText('No rewards yet.').waitFor({ timeout: 8000 }).catch(() => {});
  check('with no rewards yet, it says so', await rw.getByText('No rewards yet.').isVisible());
  const addReward = async (x) => {
    await rw.getByRole('button', { name: 'Add a reward' }).click();
    const form = rw.getByRole('group', { name: 'Add a reward' });
    await form.getByLabel('Reward', { exact: true }).fill(x.name);
    if (x.desc) await form.getByLabel(/^What the member gets/).fill(x.desc);
    await form.getByLabel('Points it costs').fill(String(x.points));
    if (x.at) await form.getByRole('combobox', { name: /^At\b/ }).selectOption({ label: x.at });
    await Promise.all([ok(o, '/v1/loyalty/rewards'), form.getByRole('button', { name: 'Add a reward' }).click()]);
    await rw.locator(`[data-reward="${x.name}"]`).waitFor();
  };
  await addReward({ name: 'Free dinner for two', desc: 'At the restaurant, any evening', points: 500 });
  await addReward({ name: 'Creek spa hour', points: 300, at: 'Sunset BnB Creek' });
  const rText = async (n) => (await rw.locator(`[data-reward="${n}"]`).innerText()).replace(/\s+/g, ' ');
  check('a reward reads with its cost, at every branch', (await rText('Free dinner for two')).includes('500 points') && (await rText('Free dinner for two')).includes('every branch'), await rText('Free dinner for two'));
  check('a reward for one branch names it', (await rText('Creek spa hour')).includes('Sunset BnB Creek'));
  await audit(o, 'loyalty rewards');
  if (shots) await o.screenshot({ path: `${shots}/d9s3-1-rewards.png`, fullPage: true });

  // 2. the member gets a reward at Boulevard, then the points go back
  await go(o, '/today'); await o.waitForTimeout(300); await go(o, '/admin?tab=loyalty');
  const row = o.locator(`[data-member="${member.memberNo}"]`); await row.waitFor();
  await row.getByRole('button', { name: /^Open/ }).click();
  const panel = o.locator('[data-member-panel]'); await panel.waitFor();
  check('the card says what the points are worth on a bill', (await panel.locator('[data-worth]').innerText()).includes('PKR 1,500'), await panel.locator('[data-worth]').innerText());
  const giveBox = panel.locator('[data-give-reward]');
  const pick = giveBox.locator('select').first(); await pick.waitFor();
  const choices = await pick.locator('option').allInnerTexts();
  check('only rewards offered at this branch can be given here', choices.some((x) => x.includes('Free dinner for two')) && !choices.some((x) => x.includes('Creek')), choices.join(' | '));
  await pick.selectOption({ label: 'Free dinner for two · 500 points' });
  await giveBox.getByLabel(/^Note/).fill('Anniversary');
  await Promise.all([ok(o, '/rewards'), giveBox.getByRole('button', { name: 'Give the reward' }).click()]);
  await giveBox.getByText('Given: the points are off the balance.').waitFor();
  await o.waitForTimeout(400);
  const spent = panel.locator('[data-points-line="REDEEM"]').first();
  check('the history shows the points spent on the reward', (await spent.innerText()).includes('−500') && (await spent.innerText()).includes('Free dinner for two'), await spent.innerText());
  await spent.getByRole('button', { name: 'Give back' }).click();
  await spent.getByLabel('Why the points go back').fill('Restaurant closed that night');
  await Promise.all([ok(o, '/give-back'), spent.getByRole('button', { name: 'Give back' }).click()]);
  await panel.locator('[data-points-line="REVERSAL"]').first().waitFor();
  check('given back: a line adds the points again, and the spent line says so', (await panel.locator('[data-points-line="REVERSAL"]').first().innerText()).includes('+500') && (await panel.locator('[data-points-line="REDEEM"]').first().innerText()).includes('given back'));
  await audit(o, 'member panel with a reward given back');
  if (shots) await o.screenshot({ path: `${shots}/d9s3-2-member.png` });
  await o.keyboard.press('Escape'); await panel.waitFor({ state: 'detached' });

  // 3. the desk: part of the bill paid with points; giving them back is not theirs to do
  const d = await signIn('hira@sunset.local');
  await go(d, `/reservations/${A.id}?line=${A.line}&tab=bill`);
  await d.getByRole('button', { name: 'Take payment' }).first().click();
  const pay = d.getByRole('dialog', { name: 'Take payment' }); await pay.waitFor();
  await pay.getByRole('button', { name: 'Loyalty points' }).click();
  const pp = pay.locator('[data-points-pay]'); await pp.waitFor();
  check('the sheet shows the member and what a point is worth', (await pp.innerText()).includes(member.memberNo) && (await pp.innerText()).includes('Points: 3,000') && (await pp.innerText()).includes('PKR 0.50'), (await pp.innerText()).slice(0, 200));
  check('it offers as many points as the bill owes', (await pp.innerText()).includes('up to 1,600 (PKR 800)'), await pp.innerText());
  await pp.getByLabel('Points to use').fill('1000');
  check('it shows what the points take off the bill', (await pp.innerText()).includes('Takes PKR 500 off the bill'), await pp.innerText());
  await audit(d, 'paying with points');
  if (shots) await d.screenshot({ path: `${shots}/d9s3-3-pay.png` });
  await Promise.all([ok(d, '/points'), pp.getByRole('button', { name: 'Pay with points' }).click()]);
  await pay.waitFor({ state: 'detached' });
  const after = await hira.get(`${P}/reservations/${A.id}/points`);
  check('the bill now owes PKR 300 and the member holds 2,000 points', after.owed.amount === '300.00' && after.points === 2000, JSON.stringify(after).slice(0, 200));
  await d.getByRole('button', { name: 'Take payment' }).first().click(); await pay.waitFor();
  await pay.getByRole('button', { name: 'Loyalty points' }).click();
  await pay.locator('[data-points-used]').waitFor();
  check('the points used are listed, with no way for the desk to give them back', (await pay.locator('[data-points-used-line="kept"]').count()) === 1 && (await pay.locator('[data-points-used]').getByRole('button', { name: 'Give back' }).count()) === 0);
  await d.keyboard.press('Escape');

  // 4. the owner gives them back from the bill
  await go(o, `/reservations/${A.id}?line=${A.line}&tab=bill`);
  await o.getByRole('button', { name: 'Take payment' }).first().click();
  const opay = o.getByRole('dialog', { name: 'Take payment' }); await opay.waitFor();
  await opay.getByRole('button', { name: 'Loyalty points' }).click();
  const used = opay.locator('[data-points-used]'); await used.waitFor();
  await used.getByRole('button', { name: /^Give back/ }).click();
  await used.getByLabel('Why the points go back').fill('Guest paid in cash instead');
  await Promise.all([ok(o, '/give-back'), used.getByRole('button', { name: 'Give back', exact: true }).click()]);
  await used.locator('[data-points-used-line="back"]').waitFor();
  const back = await hira.get(`${P}/reservations/${A.id}/points`);
  check('given back: the bill owes PKR 800 again and the member holds 3,000 points', back.owed.amount === '800.00' && back.points === 3000);
  await o.keyboard.press('Escape');

  // 5. a rate for members only, opened by the member number
  await d.goto(`${BASE}/#/reservations?tab=bookings&new=1`);
  const sheet = d.getByRole('dialog', { name: 'New booking' }); await sheet.waitFor();
  await sheet.getByLabel('Arrival').fill(addDays(bd, 10));
  await sheet.getByLabel(/^Member number/).fill(member.memberNo.toLowerCase());
  await sheet.getByRole('button', { name: 'Check availability' }).click();
  const note = sheet.locator('[data-quoted-member]'); await note.waitFor();
  check('the options say they are for the member', (await note.innerText()).includes(A.name) && (await note.innerText()).includes(member.memberNo));
  const opt = sheet.locator('.card.inner').filter({ hasText: plan.name }).first();
  check('the members rate is offered', (await opt.count()) > 0);
  await audit(d, 'new booking with a member number');
  if (shots) await d.screenshot({ path: `${shots}/d9s3-4-member-rate.png` });
  await opt.getByRole('button', { name: 'One room more' }).click();
  await sheet.getByRole('button', { name: /Continue with 1 room/ }).click();
  await sheet.getByRole('button', { name: `Book for the member: ${A.name} (${member.memberNo})` }).click();
  await sheet.getByRole('button', { name: /Confirm booking/ }).click();
  await sheet.getByText(/BLVD-/).first().waitFor();
  const found = (await mgr.get(`${P}/reservations?q=${encodeURIComponent(A.name)}`)).items.map((x) => x.reservationId).filter((x) => x !== A.id);
  extra.push(...found);
  const mb = found[0] ? await mgr.get(`${P}/reservations/${found[0]}`) : null;
  check('the booking is for the member, on the members rate', mb?.guest?.id === A.guestId && mb?.lines?.[0]?.ratePlan?.id === plan.id, JSON.stringify(mb?.lines?.[0] ?? {}).slice(0, 200));
  await d.keyboard.press('Escape');

  // 6. the guest's booking page lists the rewards of the branch, also in Arabic
  const gp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })).newPage();
  gp.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await gp.goto(`${BASE}/#/b/${A.token}`);
  const list = gp.locator('[data-loyalty-rewards]'); await list.waitFor();
  check('the booking page lists the rewards of this branch only', (await list.innerText()).includes('Free dinner for two') && (await list.innerText()).includes('500 points') && !(await list.innerText()).includes('Creek'));
  await audit(gp, 'booking page with rewards');
  await gp.locator('.bk-langs').getByRole('button', { name: 'العربية', exact: true }).click();
  await gp.waitForFunction(() => document.documentElement.lang === 'ar');
  check('in Arabic the rewards heading is in Arabic', (await list.innerText()).includes('ما يمكنك إنفاق النقاط عليه هنا'));
  if (shots) await gp.screenshot({ path: `${shots}/d9s3-5-guest-ar.png`, fullPage: true });
  await gp.locator('.bk-langs').getByRole('button', { name: 'English', exact: true }).click().catch(() => {});

  // 7. Urdu on a phone for the owner
  await setLang(o, 'ur');
  await go(o, '/admin?tab=dashboard'); await go(o, '/admin?tab=loyalty');
  await o.getByRole('heading', { name: 'لائلٹی', exact: true }).waitFor();
  await o.locator('[data-rewards] [data-reward]').first().waitFor();
  const urR = (await o.locator('[data-rewards]').innerText()).replace(/\s+/g, ' ');
  check('in Urdu the rewards read in Urdu', urR.includes('انعامات') && urR.includes('500 پوائنٹس'), urR.slice(0, 200));
  await o.setViewportSize({ width: 390, height: 844 });
  await audit(o, 'loyalty rewards, Urdu, phone');
  if (shots) await o.screenshot({ path: `${shots}/d9s3-6-urdu-phone.png`, fullPage: true });
  await o.setViewportSize({ width: 1366, height: 1000 });
  await setLang(o, 'en');
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0], e.message.split('\n').find((x) => x.includes('waiting for')) ?? ''); fail.push(e.message.split('\n')[0]);
  for (const [i, pg] of pages.entries()) await pg.screenshot({ path: `${shots}/d9s3-error-${i}.png` }).catch(() => {});
} finally {
  await own.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  // the laundry comes off the bill (a correction: the owner, with a fresh code), the check-in is undone, and the bookings are cancelled
  if (stepNow() <= lastStep) await sleep((lastStep + 1) * 30_000 - Date.now() + 1500);
  await own.post('/v1/auth/mfa/verify', { code: totp(secret, stepNow()) }).catch((e) => console.log('verify', e.code));
  await own.post(`${P}/folios/${folio.id}/postings/${laundry.postingId}/reverse`, { reason: 'Browser test done' }).catch((e) => console.log('reverse', e.code));
  await hira.post(`${P}/reservations/${A.id}/rooms/${A.line}/undo-check-in`, { reason: 'Browser test done' }).catch((e) => console.log('undo check-in', e.code, e.message));
  for (const id of [A.id, ...extra]) await own.post(`${P}/reservations/${id}/cancel`, { reason: 'Browser test done', waiveFee: true }).catch((e) => console.log('cancel', e.code));   // no fee: it was a test
  const left = await mgr.get(`${P}/reservations/${A.id}/folio`).catch(() => null);
  check('the demo is left with nothing owed on the bill', !left?.folio || Number(left.folio.balance?.amount ?? left.folio.balance ?? 0) === 0, JSON.stringify(left?.folio ?? {}).slice(0, 200));
  const pl = plan ? await mgr.get(`${P}/rate-plans/${plan.id}`).catch(() => null) : null;
  if (pl) await mgr.patch(`${P}/rate-plans/${plan.id}`, { status: 'INACTIVE', version: pl.version }).catch((e) => console.log('plan off', e.code));
  await browser.close();
}
console.log(fail.length ? `FAILED: ${fail.length}\n- ${fail.join('\n- ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
