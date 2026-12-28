// Browser test, Phase 2 D9 slice 1: the loyalty programme. The owner sets it up in Administration (it starts with three tiers and stays off until switched
// on), gives Gold a benefit and switches it on. The desk at Boulevard enrols a guest from their profile; the booking shows the member badge. The owner adds
// points by hand (with a second factor) and moves the member to Gold; the history shows both. The guest's booking page shows their card; another guest joins
// on their own page. Then Urdu, a phone, accessibility, and switching it off hides it again. At the end the demo is put back as it was: this run's
// second factor goes, and as the demo had no programme before, everything of the programme is removed.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { session, addDays, setLang, BASE, PASSWORD } from './lib.mjs';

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
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

const OWNER = 'owner@sunset.local';
const tenant = psql(`SELECT tenant_id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
if (psql(`SELECT count(*) FROM loyalty_programme WHERE tenant_id = '${tenant}'`) !== '0') throw new Error('The demo already has a loyalty programme; this check sets one up from the start, so it leaves that one alone and stops.');
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
process.on('exit', () => {                                                                     // whatever happens: this run's second factor goes, and the programme with it
  psql(`DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}')`);
  psql(`DELETE FROM loyalty_points WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_tier_change WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_member WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_tier WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_programme WHERE tenant_id = '${tenant}'`);
});
const secret = (await own.post('/v1/auth/mfa/enroll')).secret; const s0 = stepNow();
await own.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });

const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const bookAny = async (name, from) => {
  const g = await mgr.post('/v1/guests', { fullName: name, phone: `0302${stamp}${from % 10}`, nationality: 'PK' });
  for (let d = from; d < from + 40; d += 2) {
    const q = await mgr.post(`${P}/quotes`, { arrival: addDays(bd, d), departure: addDays(bd, d + 2), adults: 2, children: 0, residency: 'RESIDENT' });
    const opt = q.options[0]; if (!opt) continue;
    const r = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `d9-${stamp}-${from}` });
    return { id: r.id, guestId: g.id, name, token: (await mgr.get(`${P}/reservations/${r.id}/guest-link`)).token };
  }
  throw new Error('no room free in the next 40 days at Boulevard');
};
const A = await bookAny(`Loyal Guest ${stamp}`, 3);
const B = await bookAny(`Joiner ${stamp}`, 5);
await sleep((s0 + 1) * 30_000 - Date.now() + 1500);                                             // a code not yet used, for signing in

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
try {
  const signIn = async (email, code) => {
    const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    if (code) { await page.getByLabel('Enter your 6-digit code').waitFor({ timeout: 8000 }); await page.getByLabel('Enter your 6-digit code').fill(code()); await page.locator('form button.primary').click(); }
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const ok = (page, part, method = 'POST') => page.waitForResponse((r) => r.url().includes(part) && r.request().method() === method && r.ok(), { timeout: 10_000 });

  // 1. the owner sets the programme up: off at first, with three tiers to start from
  const o = await signIn(OWNER, () => totp(secret, stepNow()));
  await go(o, '/admin?tab=loyalty');
  const prog = o.locator('[data-programme]');
  await prog.waitFor();
  check('Administration has a Loyalty tab for the owner', await o.getByRole('heading', { name: 'Loyalty', exact: true }).isVisible());
  check('with no programme yet, it says it is off', await prog.getByText('Switched off', { exact: true }).isVisible());
  await prog.getByLabel('Programme name').fill('Sunset Rewards');
  await prog.getByLabel('Name in Urdu (optional)').fill('سن سیٹ ریوارڈز');
  await prog.getByLabel('Member number starts with').fill('sb');
  check('the number start is kept to capital letters, with an example', await prog.getByText('For example SB0000017').isVisible());
  await prog.getByLabel('Guests may join on their booking page').check();
  await prog.getByLabel('Terms for members (optional)').fill('Points have no cash value. One membership per guest.');
  await Promise.all([ok(o, '/v1/loyalty', 'PUT'), prog.getByRole('button', { name: 'Set up the programme' }).click()]);
  const tiers = o.locator('[data-tiers]');
  await tiers.locator('[data-tier="GOLD"]').waitFor();
  check('it starts with three tiers: Member, Silver and Gold', (await tiers.locator('[data-tier]').evaluateAll((els) => els.map((e) => e.getAttribute('data-tier')))).join() === 'MEMBER,SILVER,GOLD');
  check('saved, it is still off', await prog.getByText('Switched off', { exact: true }).isVisible());
  await audit(o, 'loyalty set-up');
  // Gold gets a benefit
  const gold = tiers.locator('[data-tier="GOLD"]');
  await gold.getByRole('button', { name: 'Add a benefit' }).click();
  await gold.getByLabel('Benefit 1', { exact: true }).fill('Late check-out until 2 pm');
  await gold.getByLabel('Benefit 1 in Urdu').fill('دوپہر 2 بجے تک چیک آؤٹ');
  await Promise.all([ok(o, '/v1/loyalty/tiers/', 'PATCH'), gold.getByRole('button', { name: 'Save' }).click()]);
  check('a tier keeps its benefits', (await own.get('/v1/loyalty')).tiers.find((t) => t.code === 'GOLD').benefits[0].en === 'Late check-out until 2 pm');
  // switched on
  await prog.getByLabel('Programme switched on').check();
  await Promise.all([ok(o, '/v1/loyalty', 'PUT'), prog.getByRole('button', { name: 'Save' }).click()]);
  await prog.getByText('Switched on', { exact: true }).waitFor();
  check('switched on', (await own.get('/v1/loyalty')).programme.active === true);
  if (shots) await o.screenshot({ path: `${shots}/d9-1-setup.png`, fullPage: true });

  // 2. the desk at Boulevard enrols a guest from their profile
  const d = await signIn('hira@sunset.local');
  await go(d, `/guests?q=${encodeURIComponent(A.name)}&guest=${A.guestId}`);
  const card = d.locator('[data-guest-loyalty]');
  await card.waitFor();
  check('the profile shows the programme and that the guest is not a member', await card.getByRole('heading', { name: 'Sunset Rewards' }).isVisible() && await card.getByText('Not a member.').isVisible());
  await Promise.all([ok(d, '/loyalty/members'), card.getByRole('button', { name: 'Enrol in Sunset Rewards' }).click()]);
  await card.locator('[data-member-card]').waitFor();
  const no = await card.locator('[data-member-card]').getAttribute('data-member-card');
  check('the member has a number with the programme\'s start and a check digit', /^SB\d{7}$/.test(no ?? ''), no);
  check('a new member starts in the first tier with no points', await card.getByText('Member', { exact: true }).isVisible() && await card.getByText('0 points').isVisible());
  await audit(d, 'guest profile with membership');
  check('the desk has no Loyalty settings', (await d.getByRole('tab', { name: 'Loyalty' }).count()) === 0);
  // the booking shows the member
  await go(d, `/reservations/${A.id}`);
  const badge = d.locator(`[data-member-badge="${no}"]`);
  await badge.waitFor({ timeout: 10_000 }).catch(() => {});
  check('the booking shows the member\'s tier and number beside the guest', await badge.isVisible() && (await badge.innerText()).includes(`Member · ${no}`));
  if (shots) await d.screenshot({ path: `${shots}/d9-2-booking.png` });

  // 3. the owner adds points by hand and moves the member to Gold; the history keeps both
  await go(o, '/today'); await o.waitForTimeout(300); await go(o, '/admin?tab=loyalty');
  const row = o.locator(`[data-member="${no}"]`);
  await row.waitFor();
  check('the members list shows the new member', (await row.innerText()).includes(A.name));
  await row.getByRole('button', { name: `Open the membership of ${A.name}` }).click();
  const panel = o.locator('[data-member-panel]');
  await panel.waitFor();
  await panel.getByLabel('Points (a minus sign takes away)').fill('500');
  await panel.getByRole('group', { name: 'Add or take away points' }).getByLabel('Reason').fill('Welcome bonus');
  await panel.getByRole('button', { name: 'Add the line' }).click();
  const c = o.getByRole('dialog').getByLabel('Enter your 6-digit code');
  if (await c.isVisible({ timeout: 2000 }).catch(() => false)) {
    await sleep((stepNow() + 1) * 30_000 - Date.now() + 1500);
    await c.fill(totp(secret, stepNow())); await o.getByRole('dialog').getByRole('button').filter({ hasText: /Confirm|Continue|Verify/ }).first().click();
  }
  await panel.locator('[data-points-line="ADJUST"]').waitFor({ timeout: 15_000 });
  check('the history has the line, with the balance after it', (await panel.locator('[data-points-line="ADJUST"]').innerText()).includes('+500') && await panel.getByText('balance 500').isVisible());
  await panel.getByRole('group', { name: 'Tier and membership' }).getByLabel('Reason').fill('Regular corporate guest');
  await panel.getByLabel('Move to tier').selectOption({ label: 'Gold' });
  await Promise.all([ok(o, `/v1/loyalty/members/`, 'PATCH'), panel.getByRole('button', { name: 'Move', exact: true }).click()]);
  await panel.getByText('Member → Gold').waitFor();
  check('the tier history shows the move and who made it', (await panel.getByText('Member → Gold').locator('..').innerText()).includes('by a manager'));
  check('the card shows Gold, its benefit and 500 points', await panel.getByText('Late check-out until 2 pm').isVisible() && await panel.getByText('500 points').isVisible());
  await audit(o, 'member panel');
  if (shots) await o.screenshot({ path: `${shots}/d9-3-member.png` });

  // 4. the booking pages: the member sees their card; another guest joins
  const gp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })).newPage();
  gp.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await gp.goto(`${BASE}/#/b/${A.token}`);
  const sec = gp.locator('#bk-loyalty');
  await sec.waitFor();
  check('the member\'s booking page shows their number, tier, points and benefit', await sec.locator(`[data-loyalty-member="${no}"]`).isVisible()
    && await sec.getByText('Gold', { exact: true }).isVisible() && await sec.getByText('500', { exact: true }).isVisible() && await sec.getByText('Late check-out until 2 pm').isVisible());
  await audit(gp, 'booking page, member (phone)');
  await gp.goto(`${BASE}/#/b/${B.token}`); await gp.reload();
  const join = gp.locator('#bk-loyalty [data-loyalty-join]');
  await join.waitFor();
  check('a guest who is not a member is offered joining, after the terms', await join.getByRole('button', { name: 'Join' }).isDisabled());
  await join.locator('summary', { hasText: 'Terms' }).click();
  check('the terms are there to read', await join.getByText('Points have no cash value.').isVisible());
  await join.getByLabel('I accept the terms').check();
  await Promise.all([ok(gp, '/loyalty/join'), join.getByRole('button', { name: 'Join' }).click()]);
  await gp.locator('#bk-loyalty [data-loyalty-member]').waitFor();
  const noB = await gp.locator('#bk-loyalty [data-loyalty-member]').getAttribute('data-loyalty-member');
  check('they are a member at once, with their own number', /^SB\d{7}$/.test(noB ?? '') && noB !== no, noB);
  const mB = (await own.get(`/v1/guests/${B.guestId}/loyalty`)).member;
  check('the desk sees they joined on their booking page', mB?.joinedVia === 'GUEST_PAGE');
  await audit(gp, 'booking page, joined (phone)');
  if (shots) await gp.screenshot({ path: `${shots}/d9-4-guest.png`, fullPage: true });

  // 5. Urdu and a phone for the owner's screen
  await o.keyboard.press('Escape'); await panel.waitFor({ state: 'detached' });
  check('Escape closes the member panel', (await o.locator('[data-member-panel]').count()) === 0);
  await setLang(o, 'ur');
  await go(o, '/admin?tab=dashboard'); await go(o, '/admin?tab=loyalty');
  await o.getByRole('heading', { name: 'لائلٹی', exact: true }).waitFor();
  const urTiers = await o.locator('[data-tiers]').innerText();
  check('in Urdu the tiers carry their Urdu names', urTiers.includes('گولڈ') && urTiers.includes('ممبر'));
  check('in Urdu the switch reads in Urdu', await o.locator('[data-programme]').getByText('چالو ہے', { exact: true }).isVisible());
  await o.setViewportSize({ width: 390, height: 844 });
  await audit(o, 'loyalty set-up, Urdu, phone');
  if (shots) await o.screenshot({ path: `${shots}/d9-5-urdu-phone.png`, fullPage: true });
  await o.setViewportSize({ width: 1366, height: 1000 });
  await setLang(o, 'en');

  // 6. switched off, nobody sees it
  const now = (await own.get('/v1/loyalty')).programme;
  await own.put('/v1/loyalty', { name: now.name, nameUr: now.nameUr, active: false, numberPrefix: now.numberPrefix, guestPageJoin: now.guestPageJoin, terms: now.terms, termsUr: now.termsUr, version: now.version });
  await gp.goto(`${BASE}/#/b/${A.token}`); await gp.reload();
  await gp.locator('#bk-pay, #bk-rooms').first().waitFor();
  check('switched off, the booking page shows nothing of it', (await gp.locator('#bk-loyalty').count()) === 0);
  await go(d, `/guests?q=${encodeURIComponent(A.name)}&guest=${A.guestId}`);
  await d.getByRole('dialog').getByRole('heading', { name: 'Stays and spending' }).waitFor();
  check('switched off, the profile shows nothing of it', (await d.locator('[data-guest-loyalty]').count()) === 0);
} finally {
  await own.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  for (const r of [A, B]) await mgr.post(`${P}/reservations/${r.id}/cancel`, { reason: 'Browser test done' }).catch(() => {});
  await browser.close();
}
console.log(fail.length ? `FAILED: ${fail.length}\n- ${fail.join('\n- ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
