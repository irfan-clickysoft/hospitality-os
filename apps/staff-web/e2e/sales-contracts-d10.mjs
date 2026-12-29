// Browser test, Phase 2 D10 slice 2: contracts and the sales reports. On a company's account the owner says who looks after it (themself) and
// makes a contract for Boulevard that ends in three weeks, with a month's renewal reminder. Marked as sent, its signature is recorded with the day,
// who signed and a PDF; the signed copy opens. Signed and inside its notice, it is due for renewal: the Inbox says so and leads to Sales →
// Contracts, where it is first. Renewed, the next contract is a draft that starts the day after, and the reminder is gone. The manager sees the
// contracts and the signed copy but cannot change them. The Reporting Centre has production per salesperson, lead conversion, and the forecast
// with group columns. In Urdu on a phone the Contracts list reads in Urdu and fits.
// At the end the demo is put back: the contracts and their stored copies go (the demo had none), the account has nobody again and is archived.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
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
const MEDIA = process.env.MEDIA_DIR ?? join(process.cwd(), '..', 'api', 'data', 'media');

const OWNER = 'owner@sunset.local';
const tenant = psql(`SELECT tenant_id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
if (psql(`SELECT count(*) FROM sales_contract WHERE tenant_id = '${tenant}'`) !== '0') throw new Error('The demo already has contracts; this check starts from none, so it leaves them alone and stops.');
const pdfPath = join(shots, `signed-${stamp}.pdf`); writeFileSync(pdfPath, '%PDF-1.4\n% signed contract for a browser test\n%%EOF\n');
let coId = null;
process.on('exit', () => {                                                                     // whatever happens: the contracts and their copies go, as the demo had none
  const files = psql(`SELECT coalesce(string_agg(signed_file, ' '), '') FROM sales_contract WHERE tenant_id = '${tenant}' AND signed_file IS NOT NULL`).split(' ').filter(Boolean);
  for (const f of files) rmSync(join(MEDIA, tenant, 'private', f), { force: true });
  psql(`UPDATE sales_contract SET renewed_from_id = NULL WHERE tenant_id = '${tenant}'; DELETE FROM sales_contract WHERE tenant_id = '${tenant}'`);
  if (coId) psql(`UPDATE company SET sales_owner_id = NULL WHERE id = '${coId}'`);
  rmSync(pdfPath, { force: true });
});
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
const meId = (await own.get('/v1/auth/me')).user.id;
// contracts fall due by the calendar at the business's first branch, which may be ahead of a business day not yet closed
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const mgrApi = await session('manager@sunset.local');
const CO = `Engro ${stamp}`;
const co = await mgrApi.post('/v1/companies', { name: CO }); coId = co.id;
const TITLE = `Engro corporate rates ${stamp}`;
const from = addDays(today, -60), to = addDays(today, 21);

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

  // 1. on the company's account: who looks after it, and a new contract
  const o = await signIn(OWNER);
  await go(o, '/reservations?tab=companies');
  await o.getByRole('button', { name: new RegExp(CO) }).click();
  const owner = o.locator('[data-account-owner]'); await owner.waitFor();
  await owner.locator('select').locator(`option[value="${meId}"]`).waitFor({ state: 'attached' });
  const setOwner = ok(o, '/owner', 'PUT'); await owner.locator('select').selectOption(meId); await setOwner;
  check('the account is now looked after by the owner', (await owner.locator('select').inputValue()) === meId);
  const ac = o.locator('[data-account-contracts]'); await ac.waitFor();
  check('the account has no contracts yet', (await ac.innerText()).includes('No contracts here.'));
  await ac.getByRole('button', { name: 'New contract' }).click();
  const cf = o.locator('[data-contract-form]'); await cf.waitFor();
  check('made from the account, the form does not ask which company', !(await cf.getByLabel(/^Account/).count()));
  await cf.getByLabel('What the contract is').fill(TITLE);
  await cf.locator('select').first().selectOption({ label: 'Sunset BnB Boulevard' });
  await cf.getByLabel('Valid from').fill(from); await cf.getByLabel('Valid to').fill(to);
  await cf.getByLabel(/Remind to renew/).fill('30'); await cf.getByLabel(/Room nights it commits to/).fill('300');
  await cf.getByLabel(/^Terms/).fill('PKR 11,000 a night with breakfast; late check-out free.');
  const made = ok(o, '/v1/sales/contracts'); await cf.getByRole('button', { name: 'Add', exact: true }).click(); await made;
  const cp = o.locator('[data-contract-panel]'); await cp.waitFor();
  const dlg = () => o.getByRole('dialog').filter({ has: o.locator('[data-contract-panel]') }).last();   // it opens inside the company's sheet: the innermost
  const t1 = await cp.innerText();
  check('the new contract opens as a draft, for Boulevard, with its dates and the owner looking after it', t1.includes(CO) && t1.includes('Sunset BnB Boulevard') && t1.includes('0 of 300') && (await dlg().innerText()).includes('Draft'), t1.slice(0, 300));
  await audit(o, 'a draft contract');

  // 2. sent, then signed with a copy
  const sent = ok(o, '/send'); await cp.getByRole('button', { name: 'Mark as sent' }).click(); await sent;
  await dlg().getByText('Sent, not signed').first().waitFor();
  check('marked as sent, it is waiting for the signature', true);
  await cp.getByRole('button', { name: 'Record the signature' }).click();
  const sf = cp.locator('[data-sign]'); await sf.waitFor();
  check('the signature needs the day, who signed and the copy', await sf.getByRole('button', { name: 'Save the signature' }).isDisabled());
  await sf.getByLabel('Signed on').fill(today); await sf.getByLabel('Signed for the company by').fill('Hamid Raza');
  await sf.locator('input[type=file]').setInputFiles(pdfPath);
  const signed = ok(o, '/sign'); await sf.getByRole('button', { name: 'Save the signature' }).click(); await signed;
  await cp.locator('[data-signed]').waitFor();
  const t2 = await cp.innerText();
  check('signed: the day and who signed show, and it is in force and due for renewal', t2.includes('by Hamid Raza') && t2.includes('Renewal due') && (await dlg().innerText()).includes('In force'), t2.slice(0, 400));
  const href = await cp.getByRole('link', { name: 'Open the signed copy' }).getAttribute('href');
  const copy = await o.request.get(new URL(href, BASE).toString());
  check('the signed copy opens, as the PDF that was sent', copy.ok() && copy.headers()['content-type'] === 'application/pdf' && (await copy.text()).startsWith('%PDF-'));
  await audit(o, 'a signed contract');
  if (shots) await o.screenshot({ path: `${shots}/d10s2-1-signed.png` });

  // 3. the Inbox reminds, and leads to the contracts due first
  await o.keyboard.press('Escape'); await o.keyboard.press('Escape');
  await go(o, '/inbox');
  await o.getByRole('button', { name: 'Refresh' }).click();
  await o.getByText('Contracts due for renewal: 1').waitFor({ timeout: 10_000 }).catch(() => {});
  check('the Inbox says a contract is due for renewal', await o.getByText('Contracts due for renewal: 1').isVisible());
  await o.getByText('Contracts due for renewal: 1').click();
  const list = o.locator('[data-sales-contracts]'); await list.waitFor();
  const first = list.locator('[data-contract]').first(); await first.waitFor();
  check('it leads to Sales → Contracts, with this one first and marked', (await first.innerText()).includes(TITLE) && (await first.innerText()).includes('Renewal due'));
  await audit(o, 'the contracts list');
  if (shots) await o.screenshot({ path: `${shots}/d10s2-2-list.png` });

  // 4. renewed: the next one is a draft from the day after; the reminder goes
  await first.click();
  const panel = o.locator('[data-contract-panel]'); await panel.waitFor();
  await panel.getByRole('button', { name: 'Renew', exact: true }).click();
  const rf = panel.locator('[data-renew]'); await rf.waitFor();
  check('the renewal starts the day after the contract ends', (await rf.getByLabel('Valid from').inputValue()) === addDays(to, 1));
  const renewed = ok(o, '/renew'); await rf.getByRole('button', { name: 'Make the renewal' }).click(); await renewed;
  await o.getByRole('dialog').getByText(/^Renews CT-/).waitFor();
  const t3 = await o.getByRole('dialog').innerText();
  check('the renewal opens as a draft that renews the first', t3.includes('Draft') && /Renews CT-\d{4}/.test(t3));
  await o.keyboard.press('Escape');
  await list.getByRole('button', { name: 'Due for renewal' }).click();
  await list.getByText('No contracts here.').waitFor();
  check('nothing is due for renewal any more', true);
  await go(o, '/inbox'); await o.getByRole('button', { name: 'Refresh' }).click(); await o.waitForTimeout(1200);
  check('and the Inbox has no reminder', !(await o.getByText(/Contracts due for renewal/).count()));

  // 5. the manager sees, opens the copy, changes nothing
  const m = await signIn('manager@sunset.local');
  await go(m, '/sales?tab=contracts');
  const ml = m.locator('[data-sales-contracts]'); await ml.locator('[data-contract]').first().waitFor();
  check('the manager sees the contracts, without a button to add', !(await ml.getByRole('button', { name: 'New contract' }).count()) && (await ml.innerText()).includes(TITLE));
  await ml.locator('[data-contract]').filter({ hasText: 'In force' }).first().click();
  const mp = m.locator('[data-contract-panel]'); await mp.waitFor();
  check('nor to change one, but the signed copy is there', !(await mp.getByRole('button', { name: 'Renew', exact: true }).count()) && !(await mp.getByRole('button', { name: 'End it', exact: true }).count()) && (await mp.getByRole('link', { name: 'Open the signed copy' }).count()) === 1);

  // 6. the reports
  await go(o, '/reports/center?r=sales-production');
  await o.getByRole('heading', { name: 'Sales production by salesperson' }).waitFor(); await o.getByRole('table').waitFor();
  check('production per salesperson is in the Reporting Centre', (await o.getByRole('columnheader', { name: 'Room revenue' }).count()) > 0 && (await o.getByRole('columnheader', { name: 'Contracts signed' }).count()) > 0);
  await audit(o, 'sales production report');
  await go(o, '/reports/center?r=sales-conversion');
  await o.getByRole('heading', { name: 'Lead conversion by source and salesperson' }).waitFor();
  check('so is lead conversion, by source or salesperson', (await o.getByText('Show by').count()) > 0);
  await go(o, '/reports/center?r=forecast');
  await o.getByRole('heading', { name: 'Occupancy and revenue forecast' }).waitFor(); await o.getByRole('table').waitFor();
  check('the forecast shows the group business on the books and held', (await o.getByRole('columnheader', { name: 'Group revenue on the books' }).count()) > 0 && (await o.getByRole('columnheader', { name: 'Group rooms still held' }).count()) > 0);
  if (shots) await o.screenshot({ path: `${shots}/d10s2-3-forecast.png` });

  // 7. Urdu, on a phone
  await go(o, '/sales?tab=contracts'); await list.waitFor();
  await setLang(o, 'ur');
  await o.setViewportSize({ width: 390, height: 844 });
  await go(o, '/sales?tab=leads'); await go(o, '/sales?tab=contracts');
  await o.getByRole('heading', { name: 'معاہدے', exact: true }).waitFor();
  await list.locator('[data-contract]').first().waitFor();
  const ur = (await list.innerText()).replace(/\s+/g, ' ');
  check('in Urdu the contracts read in Urdu', ur.includes('زیرِ عمل') && ur.includes('مسودہ'), ur.slice(0, 200));
  await audit(o, 'contracts, Urdu, phone');
  if (shots) await o.screenshot({ path: `${shots}/d10s2-4-urdu-phone.png`, fullPage: true });
  await o.setViewportSize({ width: 1366, height: 1000 });
  await setLang(o, 'en');
} catch (e) {
  console.log('ERROR', e.message.split('\n')[0], e.message.split('\n').find((x) => x.includes('waiting for')) ?? ''); fail.push(e.message.split('\n')[0]);
  for (const [i, pg] of pages.entries()) await pg.screenshot({ path: `${shots}/d10s2-error-${i}.png` }).catch(() => {});
} finally {
  await own.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  await mgrApi.put(`/v1/companies/${co.id}/status`, { status: 'ARCHIVED', reason: 'Browser test' }).catch((e) => console.log('archive', e.code));
  await browser.close();
}
console.log(fail.length ? `FAILED: ${fail.length}\n- ${fail.join('\n- ')}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
