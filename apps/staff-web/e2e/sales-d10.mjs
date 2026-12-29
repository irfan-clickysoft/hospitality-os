// Browser test, Phase 2 D10 slice 1: the sales pipeline. The owner (who works the pipeline) adds a lead that came by referral, logs a call with it
// (the lead is then being worked), plans a visit for today, and qualifies it into an opportunity for Boulevard with a company account. On the board it
// moves from Prospect to Proposal sent; Lost asks why first; it ends at Negotiating with its worth on the column. The visit is in the Follow-ups list
// and the Inbox; done with an outcome, both are clear. On the company's account the business and the calls show, and a call logged there joins them.
// The manager sees the pipeline but cannot change it; the front desk has no Sales menu. In Urdu on a phone the board reads in Urdu and fits.
// At the end the demo is put back: the sales rows go (the demo had none) and the test company is archived.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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

const OWNER = 'owner@sunset.local';
const tenant = psql(`SELECT tenant_id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
if (psql(`SELECT (SELECT count(*) FROM sales_lead WHERE tenant_id = '${tenant}') + (SELECT count(*) FROM sales_opportunity WHERE tenant_id = '${tenant}') + (SELECT count(*) FROM sales_activity WHERE tenant_id = '${tenant}')`) !== '0')
  throw new Error('The demo already has sales leads, opportunities or activities; this check starts from none, so it leaves them alone and stops.');
process.on('exit', () => {                                                                     // whatever happens: the sales rows go, as the demo had none
  psql(`DELETE FROM sales_activity WHERE tenant_id = '${tenant}'; UPDATE sales_opportunity SET lead_id = NULL WHERE tenant_id = '${tenant}';
    DELETE FROM sales_lead WHERE tenant_id = '${tenant}'; DELETE FROM sales_opportunity WHERE tenant_id = '${tenant}'`);
});
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
const props = (await own.get('/v1/me/properties')).items;
const pid = props.find((p) => p.name.endsWith('Boulevard')).id;
const bd = (await own.get(`/v1/properties/${pid}/today`)).businessDate;
// follow-ups fall due by the branch's calendar, which may be ahead of a business day not yet closed
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const mgrApi = await session('manager@sunset.local');
const co = await mgrApi.post('/v1/companies', { name: `Pak Telecom ${stamp}` });
const LEAD = `Pak Telecom training ${stamp}`;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
const pages = [];
try {
  const signIn = async (email, viewport = { width: 1366, height: 1000 }) => {
    const page = await (await browser.newContext({ viewport })).newPage(); pages.push(page);
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const ok = (page, part, method = 'POST') => page.waitForResponse((r) => r.url().includes(part) && r.request().method() === method && r.ok(), { timeout: 10_000 });

  // 1. the owner adds a lead and works it
  const o = await signIn(OWNER);
  check('the owner has a Sales menu', await o.getByRole('navigation', { name: /Main navigation/ }).first().getByRole('link', { name: 'Sales' }).count() > 0);
  await go(o, '/sales?tab=pipeline');
  const board = o.locator('[data-sales-pipeline]'); await board.waitFor();
  await board.locator('[data-stage]').first().waitFor();
  check('the board has the five stages', (await board.locator('[data-stage]').evaluateAll((xs) => xs.map((x) => x.getAttribute('data-stage')).join(','))) === 'PROSPECT,PROPOSAL,NEGOTIATION,WON,LOST');
  await go(o, '/sales?tab=leads');
  const leads = o.locator('[data-sales-leads]'); await leads.waitFor();
  await leads.getByRole('button', { name: 'New lead' }).click();
  const lf = o.locator('[data-lead-form]'); await lf.waitFor();
  await lf.getByLabel('Who it is').fill(LEAD);
  await lf.locator('select').first().selectOption('REFERRAL');
  await lf.getByLabel(/^Contact/).fill('Sadia Khan'); await lf.getByLabel(/^Phone/).fill('0300 1234567');
  await lf.getByRole('button', { name: 'Add', exact: true }).click();
  const lp = o.locator('[data-lead-panel]'); await lp.waitFor();
  check('the new lead opens, from a referral, with the owner as its salesperson', /Referral/.test(await lp.innerText()) && (await lp.innerText()).includes('Sadia Khan'));
  await audit(o, 'a lead');
  if (shots) await o.screenshot({ path: `${shots}/d10s1-1-lead.png` });

  const logOne = async (scope, { kind, subject, outcome, later }) => {
    await scope.getByRole('button', { name: 'Log or plan one' }).click();
    const f = scope.locator('[data-activity-form]'); await f.waitFor();
    await f.locator('select').first().selectOption(kind); await f.getByLabel('About', { exact: true }).fill(subject);
    if (later) { await f.getByLabel(/Plan it for a day/).check(); await f.getByLabel('On', { exact: true }).fill(later); }
    else if (outcome) await f.getByLabel(/What came of it/).fill(outcome);
    const done = ok(o, '/v1/sales/activities'); await f.getByRole('button', { name: later ? 'Plan it' : 'Log it' }).click(); await done;
  };
  await logOne(lp, { kind: 'CALL', subject: 'First call', outcome: 'Wants rates for 40 nights a quarter' });
  await lp.locator('[data-activity="First call"]').waitFor();
  await o.getByRole('dialog').getByText('Being worked').first().waitFor({ timeout: 8000 }).catch(() => {});
  check('a call logged with a new lead: it is being worked', (await o.getByRole('dialog').innerText()).includes('Being worked'));
  await logOne(lp, { kind: 'VISIT', subject: 'Visit their office', later: today });
  const visit = lp.locator('[data-activity="Visit their office"]'); await visit.waitFor();
  check('a visit planned for today shows as today\'s', (await visit.innerText()).includes('Today'));

  // 2. qualified into an opportunity for Boulevard, with the account
  await lp.getByRole('button', { name: 'Qualify' }).click();
  const qf = lp.locator('[data-qualify]'); await qf.waitFor();
  await qf.locator('select').first().selectOption({ label: 'Sunset BnB Boulevard' });
  await qf.locator('select').nth(1).selectOption({ label: `Pak Telecom ${stamp}` });
  await qf.getByLabel('Worth').fill('480000'); await qf.getByLabel('Expected to close on').fill(addDays(bd, 30)); await qf.getByLabel(/Room nights/).fill('160');
  await qf.getByRole('button', { name: 'Make it an opportunity' }).click();
  const op = o.locator('[data-opp-panel]'); await op.waitFor();
  const opText = await op.innerText();
  check('qualified, it is an opportunity worth PKR 480,000 with the account and the lead\'s source', opText.includes('PKR 480,000') && opText.includes(`Pak Telecom ${stamp}`) && opText.includes('Referral'), opText.slice(0, 300));
  check('the lead\'s calls and visits come with it', (await op.locator('[data-activity]').count()) === 2);

  // 3. along the board
  const moveTo = async (stage, reason) => {
    await op.locator('fieldset select').first().selectOption(stage);
    if (reason !== undefined) await op.getByLabel('Why it was lost').fill(reason);
    const done = ok(o, '/stage'); await op.getByRole('button', { name: 'Move', exact: true }).click(); await done;
  };
  await moveTo('PROPOSAL');
  await o.getByRole('dialog').getByText('Proposal sent').first().waitFor();
  await op.locator('fieldset select').first().selectOption('LOST');
  check('lost asks why before it moves', await op.getByRole('button', { name: 'Move', exact: true }).isDisabled());
  await moveTo('NEGOTIATION');
  await o.keyboard.press('Escape');
  await go(o, '/sales?tab=pipeline'); await board.waitFor();
  const neg = board.locator('[data-stage="NEGOTIATION"]');
  await neg.locator(`[data-opp="${LEAD}"]`).waitFor({ timeout: 8000 });
  check('on the board it is under Negotiating, and the column says what it is worth', (await neg.innerText()).includes('PKR 480,000') && (await neg.innerText()).includes('1 opportunity'));
  await audit(o, 'the pipeline board');
  if (shots) await o.screenshot({ path: `${shots}/d10s1-2-board.png` });

  // 4. the follow-up, in the list and in the Inbox, then done
  await go(o, '/inbox');
  await o.getByRole('button', { name: 'Refresh' }).click();                                  // the Inbox shows what it had at sign-in until it refreshes
  await o.getByText('Sales follow-ups due: 1').waitFor({ timeout: 10_000 }).catch(() => {});
  check('the Inbox has the follow-up due today', await o.getByText('Sales follow-ups due: 1').isVisible());
  await o.getByText('Sales follow-ups due: 1').click();
  const fu = o.locator('[data-sales-followups]'); await fu.waitFor();
  const v = fu.locator('[data-activity="Visit their office"]'); await v.waitFor();
  check('the follow-up names the opportunity and the account', (await v.innerText()).includes(LEAD) && (await v.innerText()).includes(`Pak Telecom ${stamp}`), await v.innerText());
  await audit(o, 'follow-ups');
  await v.getByRole('button', { name: 'Done', exact: true }).click();
  await v.getByLabel(/What came of it/).fill('They want a two-year contract');
  const d = ok(o, '/done'); await v.getByRole('button', { name: 'Confirm' }).click(); await d;
  await fu.getByText('No follow-ups planned.').waitFor();
  check('done, the follow-up leaves the list', true);
  await go(o, '/inbox'); await o.getByRole('button', { name: 'Refresh' }).click(); await o.waitForTimeout(1200);
  check('and the Inbox', !(await o.getByText(/Sales follow-ups due/).count()));

  // 5. on the company's account
  await go(o, '/reservations?tab=companies');
  await o.getByRole('button', { name: new RegExp(`Pak Telecom ${stamp}`) }).click();
  const acc = o.locator('[data-account-sales]'); await acc.waitFor();
  await acc.locator('[data-activity]').first().waitFor();
  const accText = await acc.innerText();
  check('the account shows the business and the calls with it', accText.includes(LEAD) && accText.includes('Negotiating') && accText.includes('First call') && accText.includes('They want a two-year contract'), accText.slice(0, 400));
  await logOne(acc, { kind: 'EMAIL', subject: 'Sent the rate sheet' });
  await acc.locator('[data-activity="Sent the rate sheet"]').waitFor();
  check('an e-mail logged on the account joins its history', true);
  if (shots) await o.screenshot({ path: `${shots}/d10s1-3-account.png` });

  // 6. the manager sees the pipeline but cannot change it; the front desk has none
  const m = await signIn('manager@sunset.local');
  await go(m, '/sales?tab=pipeline');
  const mb = m.locator('[data-sales-pipeline]'); await mb.locator(`[data-opp="${LEAD}"]`).waitFor();
  check('the manager sees the board, without a button to add', !(await mb.getByRole('button', { name: 'New opportunity' }).count()));
  await mb.locator(`[data-opp="${LEAD}"]`).click();
  await m.locator('[data-opp-panel]').waitFor();
  check('nor to move it along', !(await m.locator('[data-opp-panel]').getByRole('button', { name: 'Move', exact: true }).count()));
  const h = await signIn('hira@sunset.local');
  check('the front desk has no Sales menu', !(await h.getByRole('navigation', { name: /Main navigation/ }).first().getByRole('link', { name: 'Sales' }).count()));

  // 7. Urdu, on a phone
  await o.bringToFront(); await o.keyboard.press('Escape'); await o.keyboard.press('Escape');      // the company's sheet closes first
  await go(o, '/sales?tab=pipeline'); await board.waitFor();
  await setLang(o, 'ur');
  await o.setViewportSize({ width: 390, height: 844 });
  await go(o, '/sales?tab=leads'); await go(o, '/sales?tab=pipeline');
  await o.getByRole('heading', { name: 'پائپ لائن', exact: true }).waitFor();
  await board.locator(`[data-opp="${LEAD}"]`).waitFor();
  const ur = (await board.innerText()).replace(/\s+/g, ' ');
  check('in Urdu the board reads in Urdu', ur.includes('بات چیت جاری') && ur.includes('1 موقع'), ur.slice(0, 200));
  await audit(o, 'the pipeline board, Urdu, phone');
  if (shots) await o.screenshot({ path: `${shots}/d10s1-4-urdu-phone.png`, fullPage: true });
  await o.setViewportSize({ width: 1366, height: 1000 });
  await setLang(o, 'en');
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0], e.message.split('\n').find((x) => x.includes('waiting for')) ?? ''); fail.push(e.message.split('\n')[0]);
  for (const [i, pg] of pages.entries()) await pg.screenshot({ path: `${shots}/d10s1-error-${i}.png` }).catch(() => {});
} finally {
  await own.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  await mgrApi.put(`/v1/companies/${co.id}/status`, { status: 'ARCHIVED', reason: 'Browser test' }).catch((e) => console.log('archive', e.code));
  await browser.close();
}
console.log(fail.length ? `FAILED: ${fail.length}\n- ${fail.join('\n- ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
