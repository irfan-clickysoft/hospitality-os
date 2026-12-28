// Browser test, Phase 2 D9 slice 2: earning points and qualifying for tiers. With a programme switched on, the owner writes earning rules in
// Administration (points for each night, for each amount spent on the room, and one for a single branch, then switches that one off), sets what it
// takes to reach Silver and Gold, and sees how each tier is reached. A guest at Boulevard is enrolled and a counted stay of theirs is put in place
// (the demo's own stays have not ended on a closed day, and this check does not close the demo's days); the owner's "Run now" moves them up to Silver.
// The member's card shows what they stayed and spent and what is left for Gold; the history names the rules and the figures the move was decided on.
// The desk sees the same on the profile, the guest's booking page lists how points are earned (also in Arabic), and the owner's screen reads in Urdu
// on a phone. At the end the demo is put back: as it had no programme before, everything of the programme is removed and the booking is cancelled
// with no fee.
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

const OWNER = 'owner@sunset.local';
const tenant = psql(`SELECT tenant_id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
if (psql(`SELECT count(*) FROM loyalty_programme WHERE tenant_id = '${tenant}'`) !== '0') throw new Error('The demo already has a loyalty programme; this check sets one up from the start, so it leaves that one alone and stops.');
process.on('exit', () => {                                                                     // whatever happens: the programme goes, as the demo had none
  psql(`DELETE FROM loyalty_points WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_stay WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_tier_change WHERE tenant_id = '${tenant}';
    DELETE FROM loyalty_member WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_earn_rule WHERE tenant_id = '${tenant}'; DELETE FROM loyalty_tier WHERE tenant_id = '${tenant}';
    DELETE FROM loyalty_programme WHERE tenant_id = '${tenant}';
    DELETE FROM user_recovery_code WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}'); DELETE FROM user_mfa_totp WHERE user_id IN (SELECT id FROM staff_user WHERE email = '${OWNER}');
    UPDATE staff_user SET mfa_enabled = false WHERE email = '${OWNER}'`);
});
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
await own.put('/v1/loyalty', { name: 'Sunset Rewards', nameUr: 'سن سیٹ ریوارڈز', active: true, numberPrefix: 'SB', guestPageJoin: false });
const today = psql(`SELECT max(business_date) FROM property WHERE tenant_id = '${tenant}' AND status = 'LIVE'`);

const mgr = await session('manager@sunset.local');
const props = (await mgr.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const g = await mgr.post('/v1/guests', { fullName: `Earning Guest ${stamp}`, phone: `0303${stamp}1`, nationality: 'PK' });
let A = null;
for (let d = 3; d < 40 && !A; d += 2) {
  const q = await mgr.post(`${P}/quotes`, { arrival: addDays(bd, d), departure: addDays(bd, d + 2), adults: 2, children: 0, residency: 'RESIDENT' });
  if (!q.options[0]) continue;
  const r = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, { 'idempotency-key': `d9e-${stamp}` });
  A = { id: r.id, guestId: g.id, name: g.fullName ?? `Earning Guest ${stamp}`, token: (await mgr.get(`${P}/reservations/${r.id}/guest-link`)).token };
}
if (!A) throw new Error('no room free in the next 40 days at Boulevard');
const member = await mgr.post(`${P}/loyalty/members`, { guestId: A.guestId });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
try {
  const signIn = async (email, viewport = { width: 1366, height: 1000 }) => {
    const page = await (await browser.newContext({ viewport })).newPage();
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const ok = (page, part, method = 'POST') => page.waitForResponse((r) => r.url().includes(part) && r.request().method() === method && r.ok(), { timeout: 10_000 });

  // 1. the owner writes the earning rules
  const o = await signIn(OWNER);
  await go(o, '/admin?tab=loyalty');
  const earn = o.locator('[data-earning]');
  await earn.waitFor();
  check('the programme says from which day stays earn', (await o.locator('[data-earn-from]').getAttribute('data-earn-from')) === today);
  await earn.getByText('No rules yet: members earn nothing until there is one.').waitFor({ timeout: 8000 }).catch(() => {});
  check('with no rules yet, it says members earn nothing', await earn.getByText('No rules yet: members earn nothing until there is one.').isVisible());
  check('the nightly run has not run yet', (await earn.locator('[data-last-run]').innerText()).includes('Not run yet'));
  const addRule = async (o2) => {
    await earn.getByRole('button', { name: 'Add a rule' }).click();
    const form = earn.getByRole('group', { name: 'Add a rule' });
    await form.getByLabel('Name members see').fill(o2.name);
    await form.getByLabel('Points', { exact: true }).fill(String(o2.points));
    await form.getByRole('combobox', { name: /^For\b/ }).selectOption({ label: o2.basis });
    if (o2.per) { await form.getByLabel(/^For each/).fill(o2.per); await form.getByLabel('Spent on').selectOption({ label: o2.on }); }
    if (o2.at) await form.getByRole('combobox', { name: /^At\b/ }).selectOption({ label: o2.at });
    await Promise.all([ok(o, '/v1/loyalty/rules'), form.getByRole('button', { name: 'Add a rule' }).click()]);
    await earn.locator(`[data-rule="${o2.name}"]`).waitFor();
  };
  await addRule({ name: 'Every night', points: 50, basis: 'each night' });
  await addRule({ name: 'Room spend', points: 10, basis: 'each amount spent', per: '1000', on: 'the room' });
  await addRule({ name: 'Creek stays', points: 200, basis: 'each stay', at: 'Sunset BnB Creek' });
  const ruleText = async (n) => (await earn.locator(`[data-rule="${n}"]`).innerText()).replace(/\s+/g, ' ');
  check('a rule on nights reads as points for each night, at every branch', (await ruleText('Every night')).includes('50 points for each night') && (await ruleText('Every night')).includes('every branch'), await ruleText('Every night'));
  check('a rule on spend says how much earns the points, and on what', (await ruleText('Room spend')).includes('10 points for each PKR 1,000 spent on the room'), await ruleText('Room spend'));
  check('a rule for one branch names it', (await ruleText('Creek stays')).includes('200 points for each stay') && (await ruleText('Creek stays')).includes('Sunset BnB Creek'));
  await Promise.all([ok(o, '/v1/loyalty/rules/', 'PATCH'), earn.getByRole('button', { name: 'Switch off: Creek stays' }).click()]);
  await o.waitForTimeout(300);
  check('a rule switched off says so', (await ruleText('Creek stays')).includes('switched off'));

  // 2. what it takes to reach each tier
  const tiers = o.locator('[data-tiers]');
  const silver = tiers.locator('[data-tier="SILVER"]'), gold = tiers.locator('[data-tier="GOLD"]');
  await silver.getByLabel('Nights').fill('2');
  await Promise.all([ok(o, '/v1/loyalty/tiers/', 'PATCH'), silver.getByRole('button', { name: 'Save' }).click()]);
  await gold.getByLabel('Stays').fill('5'); await gold.getByLabel('Spend').fill('100000');
  await Promise.all([ok(o, '/v1/loyalty/tiers/', 'PATCH'), gold.getByRole('button', { name: 'Save' }).click()]);
  await o.waitForTimeout(400);
  const reach = async (c) => (await tiers.locator(`[data-tier="${c}"] [data-reach]`).innerText()).trim();
  check('the first tier is where every member starts', (await reach('MEMBER')) === 'Every member starts here.', await reach('MEMBER'));
  check('Silver is reached by two nights over the look-back', (await reach('SILVER')) === 'Reached by 2 nights over 12 months.', await reach('SILVER'));
  check('Gold by five stays or the amount spent', (await reach('GOLD')) === 'Reached by 5 stays or PKR 100,000 spent over 12 months.', await reach('GOLD'));
  check('the first tier has no qualification to fill in', (await tiers.locator('[data-tier="MEMBER"]').getByLabel('Nights').count()) === 0);
  await audit(o, 'loyalty earning and tiers');
  if (shots) await o.screenshot({ path: `${shots}/d9s2-1-rules.png`, fullPage: true });

  // 3. a counted stay for the member, then the owner runs the nightly run now
  const rules = Object.fromEntries((await own.get('/v1/loyalty/rules')).items.map((r) => [r.name, r.id]));
  const stay = psql(`INSERT INTO loyalty_stay (tenant_id, member_id, reservation_id, property_id, nights, spend_minor, room_minor, currency, ended_on, points)
    VALUES ('${tenant}', '${member.id}', '${A.id}', '${pid}', 2, 2400000, 2400000, 'PKR', '${bd}', 340) RETURNING id`).split('\n')[0];
  psql(`INSERT INTO loyalty_points (tenant_id, member_id, kind, points, property_id, reservation_id, stay_id, rule_id) VALUES
    ('${tenant}', '${member.id}', 'EARN', 100, '${pid}', '${A.id}', '${stay}', '${rules['Every night']}'), ('${tenant}', '${member.id}', 'EARN', 240, '${pid}', '${A.id}', '${stay}', '${rules['Room spend']}')`);
  await Promise.all([ok(o, '/v1/loyalty/run'), earn.getByRole('button', { name: 'Run now' }).click()]);
  const done = earn.locator('[data-run-done]'); await done.waitFor();
  check('"Run now" says what it did: one member moved up', (await done.innerText()).includes('moved up 1'), await done.innerText());
  await o.waitForTimeout(500);
  check('the last run is shown', (await earn.locator('[data-last-run]').innerText()).startsWith('Last run'), await earn.locator('[data-last-run]').innerText());

  // 4. the member: their card, what is left for Gold, and the history
  const row = o.locator(`[data-member="${member.memberNo}"]`);
  await go(o, '/today'); await o.waitForTimeout(300); await go(o, '/admin?tab=loyalty');
  await row.waitFor();
  check('the members list shows the member in Silver with their points', (await row.innerText()).includes('Silver') && (await row.innerText()).includes('340'));
  await row.getByRole('button', { name: /^Open/ }).click();
  const panel = o.locator('[data-member-panel]'); await panel.waitFor();
  const prog = (await panel.locator('[data-progress]').innerText()).replace(/\s+/g, ' ');
  check('the card shows what they stayed and spent over the look-back', prog.includes('Last 12 months: stays 1 · nights 2 · spent PKR 24,000'), prog);
  check('and what is left for Gold', prog.includes('To reach Gold: 4 more stays or PKR 76,000 more spent.'), prog);
  check('and that they qualify to keep Silver', prog.includes('Qualifies to keep Silver.'), prog);
  const hist = (await panel.locator('[data-history]').innerText()).replace(/\s+/g, ' ');
  check('the history names the rule each point was earned by', hist.includes('Every night') && hist.includes('Room spend') && hist.includes('+240 earned'), hist.slice(0, 300));
  check('the tier history says the run qualified them, and on what', hist.includes('Member → Silver') && hist.includes('qualified') && hist.includes('Stays 1 · nights 2 · spent PKR 24,000 · over 12 months'), hist);
  await audit(o, 'member with progress and earned points');
  if (shots) await o.screenshot({ path: `${shots}/d9s2-2-member.png` });
  await o.keyboard.press('Escape'); await panel.waitFor({ state: 'detached' });

  // 5. the desk sees the same on the profile
  const d = await signIn('hira@sunset.local');
  await go(d, `/guests?q=${encodeURIComponent(A.name)}&guest=${A.guestId}`);
  const card = d.locator('[data-guest-loyalty]'); await card.waitFor();
  await card.locator('[data-progress]').waitFor();
  check('the profile shows the tier and what is left for the next', (await card.innerText()).includes('Silver') && (await card.locator('[data-next]').innerText()).includes('To reach Gold'));
  await audit(d, 'guest profile with progress');

  // 6. the guest's booking page lists how points are earned at the branch, also in Arabic
  const gp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true })).newPage();
  gp.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await gp.goto(`${BASE}/#/b/${A.token}`);
  const sec = gp.locator('#bk-loyalty'); await sec.waitFor();
  const how = gp.locator('[data-loyalty-earn]');
  check('the booking page lists how points are earned, without the rule switched off', (await how.innerText()).includes('How you earn points') && (await how.innerText()).includes('Every night') && (await how.innerText()).includes('Room spend') && !(await how.innerText()).includes('Creek'));
  await audit(gp, 'booking page with how to earn');
  await gp.locator('.bk-langs').getByRole('button', { name: 'العربية', exact: true }).click();
  await gp.waitForFunction(() => document.documentElement.lang === 'ar');
  check('in Arabic the heading is in Arabic', (await how.innerText()).includes('كيف تكسب النقاط'));
  if (shots) await gp.screenshot({ path: `${shots}/d9s2-3-guest-ar.png`, fullPage: true });
  await gp.locator('.bk-langs').getByRole('button', { name: 'English', exact: true }).click().catch(() => {});

  // 7. Urdu on a phone for the owner
  await setLang(o, 'ur');
  await go(o, '/admin?tab=dashboard'); await go(o, '/admin?tab=loyalty');
  await o.getByRole('heading', { name: 'لائلٹی', exact: true }).waitFor();
  const urEarn = (await o.locator('[data-earning]').innerText()).replace(/\s+/g, ' ');
  check('in Urdu the rules read in Urdu', urEarn.includes('ہر رات پر 50 پوائنٹس') && urEarn.includes('کمرے پر ہر PKR 1,000 خرچ پر 10 پوائنٹس'), urEarn.slice(0, 300));
  check('in Urdu the tiers say how they are reached', (await o.locator('[data-tier="MEMBER"] [data-reach]').innerText()).includes('ہر ممبر یہاں سے شروع کرتا ہے'));
  await o.setViewportSize({ width: 390, height: 844 });
  await audit(o, 'loyalty earning, Urdu, phone');
  if (shots) await o.screenshot({ path: `${shots}/d9s2-4-urdu-phone.png`, fullPage: true });
  await o.setViewportSize({ width: 1366, height: 1000 });
  await setLang(o, 'en');
} finally {
  await own.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  // cancelled with no fee, as it was a test: waiving one needs a fresh second factor, so the owner turns one on for this alone (it goes again on exit)
  await own.post('/v1/auth/mfa/enroll').then(({ secret }) => own.post('/v1/auth/mfa/confirm', { code: totp(secret, Math.floor(Date.now() / 30_000)) })).catch((e) => console.log('mfa', e.code));
  await own.post(`${P}/reservations/${A.id}/cancel`, { reason: 'Browser test done', waiveFee: true }).catch((e) => console.log('cancel', e.code));
  await browser.close();
}
console.log(fail.length ? `FAILED: ${fail.length}\n- ${fail.join('\n- ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
