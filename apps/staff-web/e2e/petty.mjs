// Browser test: Finance → Petty Cash, the way Sunset runs it. Head office sets up Boulevard's petty cash and issues PKR 100,000 by bank
// transfer; the accountant records expenses with their bills and, at 80% spent, sends the summary; the CEO (owner@) sees it in the Inbox,
// opens the bills on the page and approves it; the accountant applies for the next 100,000 and the owner records it. The Petty Cash Report
// is under Reports, reads in Urdu and fits a phone. It can be run again and again: whatever stage a previous run left is finished first.
// Run against the running stack:  node e2e/petty.mjs [shots-dir]   (from apps/staff-web; owner@ and accountant@sunset.local; PETTY_BRANCH=Creek for another branch)
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, setLang } from './lib.mjs';

const shots = process.argv[2];
const fail = []; const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fail.push(m); };
const browser = await chromium.launch();
const errors = [];
const stamp = Date.now().toString().slice(-6);
const pdf = (name) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from(`%PDF-1.4\n% ${name}\n%%EOF\n`) });
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined);

async function login(ctx, email) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${email}: ${e.message}`));
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset');
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
  return page;
}
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(500); };
const open = async (page, branchId) => {
  await go(page, '/today'); await go(page, '/finance?tab=petty'); await page.getByRole('heading', { name: 'Petty Cash', level: 2 }).waitFor();   // away and back, so it loads afresh
  await page.getByRole('combobox', { name: /^Branch/ }).selectOption(branchId); await page.waitForTimeout(600);
};

const owner = await session('owner@sunset.local');
const acc = await session('accountant@sunset.local');
const setup = await owner.get('/v1/books');
const blvd = setup.branches.find((b) => b.name.endsWith(process.env.PETTY_BRANCH ?? 'Boulevard'));   // PETTY_BRANCH=Creek runs it on a branch not yet set up
const bd = blvd.businessDate;
let fund = (await owner.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id);

const ownerPage = await login(await browser.newContext({ viewport: { width: 1280, height: 900 } }), 'owner@sunset.local');
const accPage = await login(await browser.newContext({ viewport: { width: 1280, height: 900 } }), 'accountant@sunset.local');

// 1. head office sets the branch up and issues the first 100,000 (only on the first run; later runs finish what an earlier run left)
if (!fund.setUp) {
  await open(ownerPage, blvd.id);
  ok(await ownerPage.getByText('Petty cash is not set up for this branch yet.').isVisible(), 'a branch without petty cash says so');
  await ownerPage.getByRole('button', { name: 'Set up petty cash' }).click();
  ok(await ownerPage.getByLabel('Issued each time').inputValue() === '100000' && await ownerPage.getByLabel('Summary at (% spent)').inputValue() === '80', 'the fund starts at 100,000 with the summary at 80%');
  await ownerPage.getByLabel('Kept by').fill(`Front office, ${blvd.name.split(' ').pop()}`);
  await ownerPage.getByRole('button', { name: 'Save' }).click();
  await ownerPage.getByText('No petty cash has been issued yet.', { exact: false }).waitFor();
  await ownerPage.getByRole('button', { name: 'Record the issue' }).click();
  await ownerPage.getByText('Paid from').waitFor();
  ok(await ownerPage.getByLabel('Bank transfer').isChecked(), 'the first issue is paid by bank transfer by default');
  await ownerPage.getByLabel('Reference').fill(`IBFT-${stamp}`);
  await ownerPage.getByRole('button', { name: 'Save' }).click();
  await ownerPage.getByText('In hand:').waitFor(); await ownerPage.waitForTimeout(500);
  ok((await ownerPage.locator('.card.inner strong').first().textContent()).includes('100,000'), 'after the first issue, 100,000 is in hand');
  await shot(ownerPage, 'petty-first-issue');
} else {
  console.log('     (Boulevard is already set up: finishing any summary or issue left by an earlier run)');
  if (fund.waiting) await owner.post(`/v1/petty/claims/${fund.waiting.id}/decide`, { approve: true, note: 'e2e' });
  fund = (await owner.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id);
  for (const c of fund.toApply) await acc.post(`/v1/petty/claims/${c.id}/apply`);
  fund = (await owner.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id);
  for (const r of fund.requested) await owner.post('/v1/petty/issues', { branchId: blvd.id, issueId: r.id, source: 'BANK', accountId: setup.banks.find((b) => b.kind === 'BANK' && !b.closed).id, date: bd });
  if (fund.firstIssueDue) await owner.post('/v1/petty/issues', { branchId: blvd.id, source: 'BANK', accountId: setup.banks.find((b) => b.kind === 'BANK' && !b.closed).id, date: bd });
}
fund = (await owner.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id);

// 2. the branch spends: most of it straight through the API (a fare with no bill), then one expense with its bill on the screen, which takes it past 80%
const spent = Number(fund.spentSinceSummary.amount); const issue = Number(fund.issueAmount.amount);
const fill = Math.round(issue * 0.79 - spent);
if (fill > 0) await acc.post('/v1/petty/entries', { branchId: blvd.id, kind: 'EXPENSE', date: bd, amount: String(fill), party: 'Various shops', category: 'Miscellaneous', purpose: 'Small purchases for the month', noBillReason: 'Many small purchases, listed on the sheet' });
await open(accPage, blvd.id);
ok(await accPage.getByText(/% spent since the last summary/).isVisible(), 'the branch sees how much of its petty cash is spent');
ok(await accPage.getByText(/The summary can be sent once 80% is spent/).isVisible(), 'below 80%, the summary cannot be sent yet');
await accPage.getByRole('button', { name: 'Record an expense' }).click();
await accPage.getByLabel('Amount').fill(String(Math.round(issue * 0.03)));
await accPage.getByLabel('Paid to').fill(`Ali Electric ${stamp}`);
const ledgerOn = await accPage.getByLabel('Expense head').isVisible().catch(() => false);    // with ledger posting on, the category is the expense head
if (ledgerOn) await accPage.getByLabel('Expense head').selectOption({ label: 'Repairs & Maintenance · 5100' }); else await accPage.getByLabel('Category').fill('Repairs');
await accPage.getByLabel('What it was for').fill('Bulbs and switches for rooms 101–104');
await accPage.getByLabel('Bills (PDF or photo)').setInputFiles(pdf(`ali-${stamp}.pdf`));
await accPage.getByRole('button', { name: 'Save' }).click();
await accPage.getByRole('button', { name: 'Send summary for approval' }).first().waitFor();
ok(await accPage.getByText(/82% is spent\. Send the summary for approval\./).isVisible(), 'at 82% the branch is told to send the summary');
const row = accPage.locator('.books-table tr', { hasText: `Ali Electric ${stamp}` });
ok(await row.getByRole('link', { name: new RegExp(`ali-${stamp}\\.pdf`) }).isVisible(), 'the expense shows its bill in the book');
await shot(accPage, 'petty-due');
if (ledgerOn) {
  ok((await row.innerText()).includes('Repairs & Maintenance'), 'the expense shows its head');
  await row.getByRole('button').first().click();
  const ls = accPage.getByRole('dialog'); await ls.getByText('Ledger account').waitFor();
  const lt = await ls.innerText();
  ok(/Repairs & Maintenance/.test(lt) && /CPV-\d{4}-\d+/.test(lt), `the petty expense is in the ledger against its head (${lt.match(/CPV-\S+/)?.[0]})`);
  await ls.getByRole('button', { name: 'Close' }).click().catch(() => accPage.keyboard.press('Escape'));
  await ls.waitFor({ state: 'detached' }).catch(() => undefined);
}
await accPage.getByRole('button', { name: 'Send summary for approval' }).first().click();
await accPage.getByLabel('Note').fill(`December, run ${stamp}`);
await accPage.locator('.sheet').getByRole('button', { name: 'Send summary for approval' }).click();
await accPage.getByText(/is waiting for approval\./).waitFor();
const sent = (await acc.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id).waiting;
ok(!!sent, `the summary is sent and waits for approval (${sent?.number})`);

// 3. the CEO approves it online, bills and all
await go(ownerPage, '/inbox');
await ownerPage.getByRole('button', { name: 'Refresh' }).click();   // the page was open before the summary was sent
const item = ownerPage.getByRole('link', { name: new RegExp(`Petty cash summary to approve: ${sent.number} · ${blvd.name}`) });
await item.waitFor();
ok(await item.isVisible(), 'the CEO finds the summary in the Inbox');
await item.click();
await ownerPage.getByRole('heading', { name: 'Your decision' }).waitFor();
const sheet = ownerPage.locator('.sheet');
ok(await sheet.getByRole('link', { name: new RegExp(`ali-${stamp}\\.pdf`) }).isVisible(), 'the bill opens from the summary');
ok(await sheet.getByText(`December, run ${stamp}`).isVisible() && await sheet.getByText('Many small purchases, listed on the sheet').first().isVisible(), 'the note and the reason for a missing bill are shown');
ok(await sheet.getByRole('button', { name: 'Send back' }).isDisabled(), 'sending back needs a note');
await shot(ownerPage, 'petty-approve');
await sheet.getByRole('button', { name: 'Approve' }).click();
await ownerPage.waitForTimeout(800);
ok(!(await ownerPage.locator('.sheet').isVisible()), 'approving closes the summary');

// 4. the branch applies for the next 100,000 and the owner records it
await open(accPage, blvd.id);
await accPage.getByRole('button', { name: 'Apply for the next petty cash' }).waitFor();
await accPage.getByRole('button', { name: 'Apply for the next petty cash' }).click();
await accPage.getByText(/applied for on/).waitFor();
ok(!(await accPage.getByRole('button', { name: 'Record the issue' }).isVisible()), 'whoever applied cannot record the issue themselves');
const before = (await owner.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id).balance.amount;
await open(ownerPage, blvd.id);
await ownerPage.getByRole('button', { name: 'Record the issue' }).click();
await ownerPage.getByText('Paid from').waitFor();
ok(await ownerPage.getByLabel('Amount').inputValue() === '100000', 'the next issue is the fund’s 100,000');
await ownerPage.getByRole('button', { name: 'Save' }).click();
await ownerPage.waitForTimeout(800);
const after = (await owner.get('/v1/petty')).funds.find((f) => f.branchId === blvd.id);
ok(Number(after.balance.amount) === Number(before) + issue && after.usedPct === 0, `the issue is added to what was left (${before} → ${after.balance.amount})`);
const bank = await owner.get(`/v1/books/bank?accountId=${setup.banks.find((b) => b.kind === 'BANK' && !b.closed).id}&from=${bd}&to=${bd}`);
ok(bank.lines.some((l) => l.party?.startsWith('Petty cash ·') && l.out?.amount === `${issue}.00`), 'the issue is a payment in the Bank Book');

// 5. the Petty Cash Report: under Reports, in Urdu, and on a phone
await go(ownerPage, '/reports?tab=pettyreport');
await ownerPage.getByRole('heading', { name: 'Petty Cash Report', level: 2 }).waitFor();
await ownerPage.getByRole('combobox', { name: /^Branch/ }).selectOption(blvd.id); await ownerPage.locator('.books-table').first().waitFor();
ok(await ownerPage.locator('.books-table tr', { hasText: `Ali Electric ${stamp}` }).getByRole('link', { name: new RegExp(`ali-${stamp}`) }).isVisible(), 'the report lists the expense with its bill');
ok(await ownerPage.getByRole('heading', { name: 'Spent by category' }).isVisible() && await ownerPage.getByRole('heading', { name: 'Summaries' }).isVisible(), 'the report has the totals by category and the summaries');
await shot(ownerPage, 'petty-report');
await setLang(ownerPage, 'ur');
ok(await ownerPage.getByRole('heading', { name: 'پیٹی کیش رپورٹ', level: 2 }).isVisible(), 'the report reads in Urdu');
await setLang(ownerPage, 'en');
const phone = await login(await browser.newContext({ viewport: { width: 430, height: 932 }, deviceScaleFactor: 1 }), 'accountant@sunset.local');
await open(phone, blvd.id); await phone.locator('.books-table').first().waitFor();
const over = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
ok(over <= 1, `Petty Cash fits a phone (overflow ${over}px)`);
await shot(phone, 'petty-phone');

ok(errors.length === 0, `no script errors ${errors.join(' | ')}`);
await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED` : '\nall passed');
process.exit(fail.length ? 1 : 0);
