// Browser test: cash a branch hands to somebody other than head office, who keeps it and pays from it (Finance → Banks → "Cash kept with a person").
// Ramna first hands cash over as every branch does, to head office. The owner then adds a cash account for it, sees how many earlier handovers
// come over, and Ramna's cash is in the account's own Cash Book and gone from head office's. The next handover at the desk offers the account with
// its keeper filled in; an expense is paid from it, petty cash and payroll offer it, and it reads on a phone, in Urdu and to a screen reader.
// Run against the running stack:  node e2e/cashaccount.mjs [shots-dir]   (from apps/staff-web; owner@sunset.local; needs DATABASE_URL_ADMIN or .env)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { BASE, PASSWORD, authenticator, book, nextCode, addDays, session, setLang } from './lib.mjs';

const shots = process.argv[2] ?? process.env.SHOTS;
const fail = []; const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fail.push(m); };
const browser = await chromium.launch(); const errors = []; const stamp = Date.now().toString().slice(-6);
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined);
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };
const NAME = `Cash in Islamabad ${stamp}`, KEEPER = `Keeper ${stamp}`;
const flat = (s) => s.replace(/\s+/g, ' ');

const owner = await session('owner@sunset.local'); const secret = await authenticator(owner);
async function login(ctx) {
  const page = await ctx.newPage(); page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  const code = page.locator('input[autocomplete="one-time-code"]'); const nav = page.getByRole('navigation', { name: 'Main navigation' }).first();
  await code.or(nav).first().waitFor(); if (await code.isVisible()) { await code.fill(await nextCode(secret)); await page.locator('form button.primary').click().catch(() => undefined); }
  await nav.waitFor(); return page;
}

// 1. Ramna takes cash and hands some of it over, as it has until now: to head office
const setup = await owner.get('/v1/books'); const ramna = setup.branches.find((b) => /Ramna/.test(b.name)); const P = `/v1/properties/${ramna.id}`; const bd = ramna.businessDate;
const takings = async (amount) => {
  const b = await book(owner, ramna.id, { name: `Cash Guest ${stamp}${amount}`, phone: `0302${stamp}${String(amount).slice(0, 1)}`, arrival: addDays(bd, 5 + (Number(stamp) % 60)), nights: 1, type: 'DLX' });
  if (!(await owner.get(`${P}/cashier/sessions/current`)).session) await owner.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: `e2e ${amount}` });
  await owner.post(`${P}/reservations/${b.id}/payments`, { kind: 'PAYMENT', method: 'CASH', amount: String(amount) }, { 'idempotency-key': `ca-${stamp}-${amount}` });
  const s = (await owner.get(`${P}/cashier/sessions/current`)).session; await owner.post(`${P}/cashier/sessions/${s.id}/close`, { counted: String(amount), note: 'e2e: cash account test' });
};
await takings(8000);
let safe = await owner.get(`${P}/cash-safe`);
await owner.post(`${P}/cash-safe/handovers`, { amount: '5000', safeBefore: safe.balance.amount, receivedByName: `First ${stamp}`, note: 'The rest stays for change' });

// 2. the owner adds the account, from the Cash Book's own link
const page = await login(await browser.newContext({ viewport: { width: 1280, height: 950 }, deviceScaleFactor: 2 }));
await go(page, '/finance?tab=cashbook'); await page.getByRole('heading', { name: 'Cash Book', level: 2 }).waitFor();
await page.getByRole('link', { name: 'Add a cash account' }).click();
await page.getByRole('heading', { name: 'Cash kept with a person' }).waitFor();
await page.getByRole('button', { name: 'Add a cash account' }).click();
let s = page.getByRole('dialog');
await s.getByLabel('Name of the account').fill(NAME); await s.getByLabel('Kept by').fill(KEEPER); await s.getByLabel(/^Role/).fill('Area manager');
await s.getByRole('checkbox', { name: ramna.name }).check();
await s.getByText(/already recorded that move here from head office/).waitFor({ timeout: 10000 });
ok(/5,000/.test(await s.getByText(/already recorded that move here/).innerText()), `before saving it says what comes over (${await s.getByText(/already recorded that move here/).innerText()})`);
ok((await s.getByLabel(new RegExp(`${ramna.name}: from which day`)).inputValue()) <= bd, 'the day offered is the branch\'s first handover to head office');
await shot(page, 'cash-account-form');
await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
const card = page.locator('.card').filter({ hasText: NAME }); await card.waitFor();
ok(/5,000/.test(await card.innerText()) && (await card.innerText()).includes(KEEPER), `the account shows who keeps the cash and how much (${flat(await card.innerText())})`);
await shot(page, 'cash-account-card');

// 3. its Cash Book holds Ramna's cash; head office's does not
await card.getByRole('link', { name: 'Open its Cash Book' }).click(); await page.locator('.books-table').first().waitFor();
ok((await page.getByLabel('Branch').first().locator('option:checked').innerText()).includes(NAME), 'the card opens the account\'s own Cash Book');
await page.getByText(`First ${stamp}`).waitFor({ timeout: 10000 }).catch(() => undefined);
ok(await page.getByText(new RegExp(`received by First ${stamp}`)).isVisible(), 'the earlier handover is in it'); ok(await page.getByText(new RegExp(`Kept by ${KEEPER}`)).isVisible(), 'and the book says who keeps the cash');
await page.getByLabel('Branch').first().selectOption('HEAD_OFFICE'); await page.waitForTimeout(700);
ok((await page.getByText(`First ${stamp}`).count()) === 0, 'head office\'s Cash Book no longer has it');

// 4. the next handover at the desk goes there, with the keeper filled in
await takings(3000); await page.evaluate((id) => localStorage.setItem('hos.property', id), ramna.id);
await page.reload(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
await go(page, '/reservations?tab=cashier'); await page.getByText('Safe (cash waiting to be handed over)').waitFor({ timeout: 10000 });
await page.getByRole('button', { name: 'Hand over cash' }).click(); s = page.getByRole('dialog');
ok(await s.getByRole('radio', { name: NAME }).isChecked() && (await s.getByLabel('Received by').inputValue()) === KEEPER, 'handing over offers the account, with its keeper');
await s.getByRole('radio', { name: 'Head office' }).check(); ok((await s.getByLabel('Received by').inputValue()) !== KEEPER, 'choosing head office fills in who receives it there');
await s.getByRole('radio', { name: NAME }).check(); await s.getByLabel('Amount handed over').fill('2000'); await s.getByLabel(/Why is it less/).fill('Change for the drawer');
await shot(page, 'cash-account-handover');
await s.getByRole('button', { name: 'Record handover' }).click(); await s.waitFor({ state: 'detached' });
await page.getByText(`To: ${NAME}`).nth(1).waitFor({ timeout: 10000 }).catch(() => undefined); ok((await page.getByText(`To: ${NAME}`).count()) === 2, 'the list says where each handover went');
safe = await owner.get(`${P}/cash-safe`); const paper = await page.request.get(`${BASE}${P}/cash-safe/handovers/${safe.handovers[0].id}/print`); ok((await paper.text()).includes(NAME), 'and so does the printed receipt');

// 5. a payment from that cash, with the branch it was for
const acct = (await owner.get('/v1/books')).cashAccounts.find((a) => a.name === NAME);
await go(page, `/finance?tab=cashbook&account=${acct.id}`); await page.getByLabel('Branch').first().waitFor(); await page.getByLabel('Branch').first().selectOption(`ACCT_${acct.id}`); await page.locator('.books-table').first().waitFor();
await page.getByRole('button', { name: 'Record an expense' }).click(); s = page.getByRole('dialog');
ok((await s.getByLabel('For branch').inputValue()) === ramna.id, 'a payment is for the branch whose cash it is, unless another is chosen');
await s.getByLabel('Amount').fill('1750'); await s.getByLabel('Paid to').fill(`Gas company ${stamp}`); await s.getByLabel('What it was for').fill('Gas bill');
if (await s.getByLabel('Expense head').isVisible().catch(() => false)) await s.getByLabel('Expense head').selectOption({ index: 1 });
await shot(page, 'cash-account-expense');
await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
const row = page.locator('.books-table tbody tr').filter({ hasText: `Gas company ${stamp}` }); await row.waitFor();
ok(/1,750/.test(await row.innerText()) && (await row.innerText()).includes(ramna.name), `the payment is in the book (${flat(await row.innerText())})`);
const closing = flat(await page.locator('.kpi').filter({ hasText: 'Closing balance' }).innerText().catch(async () => page.locator('.kpis').innerText())); ok(/5,250/.test(closing), `5,000 and 2,000 in, 1,750 out leaves 5,250 (${closing})`);
await shot(page, 'cash-account-book');
await page.getByRole('button', { name: 'Move money' }).click(); s = page.getByRole('dialog');
ok((await s.getByLabel('From').inputValue()) === `CASH:ACCT_${acct.id}`, 'moving money starts from this cash'); await s.getByRole('button', { name: 'Cancel' }).click();

// 6. petty cash and staff advances can be paid from it
await go(page, '/payroll?tab=advances'); const give = page.getByRole('button', { name: /Give an advance/ }).first();
if (await give.isVisible().catch(() => false)) { await give.click(); await page.getByRole('dialog').getByLabel('Paid from').waitFor(); await page.waitForTimeout(500); ok((await page.getByRole('dialog').getByLabel('Paid from').locator('option').allTextContents()).includes(NAME), 'an advance to staff can be paid from it'); await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click(); }
else ok(false, 'the advances screen opens');

// 7. on a phone, in Urdu, and for a screen reader
const phone = await login(await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 }));
for (const [hash, name] of [['/finance?tab=banks', 'banks'], [`/finance?tab=cashbook&account=${acct.id}`, 'book']]) {
  await go(phone, hash); await phone.getByText(NAME).first().waitFor({ state: 'attached' }); await phone.waitForTimeout(500);
  const over = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth); ok(over <= 1, `${name} fits a phone (overflow ${over}px)`);
  await shot(phone, `cash-account-phone-${name}`);
}
await go(phone, '/finance?tab=banks'); await phone.locator('.card').filter({ hasText: NAME }).getByRole('button', { name: 'Change' }).click(); await phone.getByRole('dialog').waitFor(); await phone.waitForTimeout(500);
await shot(phone, 'cash-account-phone-form');
await phone.evaluate(readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8'));
const bad = (await phone.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] } }))).violations.filter((v) => ['serious', 'critical'].includes(v.impact)); ok(bad.length === 0, `no serious accessibility problems in the form (${bad.map((v) => v.id).join(', ')})`);
await phone.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
await setLang(page, 'ur'); await go(page, '/finance?tab=banks'); await page.getByRole('heading', { name: 'کسی شخص کے پاس رکھی نقدی' }).waitFor({ timeout: 10000 }); ok(true, 'it reads in Urdu'); await shot(page, 'cash-account-ur'); await setLang(page, 'en');

ok(errors.length === 0, `no script errors ${errors.join(' | ')}`);
await browser.close(); console.log(fail.length ? `\n${fail.length} FAILED` : '\nall passed'); process.exit(fail.length ? 1 : 0);
