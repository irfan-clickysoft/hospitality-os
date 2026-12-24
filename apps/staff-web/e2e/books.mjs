// Browser test: Finance → Bank Book and Cash Book, and the hotel account a guest says they paid into.
// The guest picks the hotel account on their booking page; Finance → Transfers shows "Paid into" that account. The Bank Book takes an
// opening balance, an expense with its bill, and a void; the Cash Book takes a cash expense and cash moved to the bank, with a line per day.
// Head office's own Cash Book takes the cash a branch hands over, and banks it.
// Both books are also under Reports, read in Urdu, and fit a phone.
// Run against the running stack:  node e2e/books.mjs [shots-dir]   (from apps/staff-web; owner@ and hira@sunset.local)
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, authenticator, book, removeAuthenticator, session, setLang } from './lib.mjs';

const shots = process.argv[2];
const fail = []; const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fail.push(m); };
const browser = await chromium.launch();
const errors = [];
const stamp = Date.now().toString().slice(-6);
const pdf = (name) => ({ name, mimeType: 'application/pdf', buffer: Buffer.from(`%PDF-1.4\n% ${name}\n%%EOF\n`) });
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined);

async function login(ctx, email = 'owner@sunset.local') {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset');
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
  return page;
}
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(400); };

const owner = await session('owner@sunset.local');
const setup = await owner.get('/v1/books');
const blvd = setup.branches.find((b) => b.name.endsWith('Boulevard'));
const bd = blvd.businessDate;

// 1. the guest says which hotel account they paid into
const hira = await session('hira@sunset.local');
const b = await book(hira, blvd.id, { name: `Books Guest ${stamp}`, phone: `0301${stamp}1`, arrival: addDays(bd, 5 + (Number(stamp) % 60)), nights: 1, type: 'DLX' });   // a different night each run, so a busy demo hotel still has a room
const { token } = await hira.get(`/v1/properties/${blvd.id}/reservations/${b.id}/guest-link`);
const gctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const guest = await gctx.newPage(); guest.on('pageerror', (e) => errors.push(`guest: ${e.message}`));
await guest.goto(`${BASE}/#/b/${token}`);
await guest.getByRole('heading', { name: 'Paid by bank transfer or mobile wallet?' }).waitFor();
await guest.getByRole('button', { name: 'Send a payment slip' }).click();
const choice = guest.getByLabel('Which of our accounts did you pay into?');
const options = await choice.locator('option').allTextContents();
ok(options.length >= 2 && options[0] === 'Not sure', `the guest is offered the hotel accounts (${options.slice(1).join(' | ')})`);
ok(options.every((o) => !/\d{6,}/.test(o)), 'no full account number is shown to the guest');
await choice.selectOption({ index: 1 });
const pickedId = await choice.inputValue(); const bank = setup.banks.find((x) => x.id === pickedId);
await guest.getByLabel('Amount sent').fill('7000'); await guest.getByLabel('Which bank or app did you pay from?').selectOption({ label: 'Habib Bank (HBL)' }); await guest.getByLabel('Transfer reference').fill(`E2E-${stamp}`);
await guest.getByRole('dialog').locator('input[type=file]').setInputFiles(pdf('slip.pdf'));
await guest.getByText(/Slip sent|We have your slip|received/i).first().waitFor({ timeout: 10000 }).catch(() => undefined);
await shot(guest, 'guest-pay-into');
const slip = (await hira.get(`/v1/properties/${blvd.id}/payment-slips`)).items.find((s) => s.claimed?.reference === `E2E-${stamp}` || s.reference === `E2E-${stamp}`);
ok(slip?.paidInto?.id === bank.id, `the desk sees the account the guest chose (${slip?.paidInto?.bankName}${slip?.paidInto?.last4 ? ` ••••${slip.paidInto.last4}` : ''})`);
await hira.post(`/v1/properties/${blvd.id}/payment-slips/${slip.id}/record`, { kind: 'DEPOSIT', amount: '7000', reference: `E2E-${stamp}`, counterparty: `Books Guest ${stamp}` });

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await login(ctx);
// 2. Finance → Transfers says which hotel account each transfer went into
await go(page, '/finance?tab=transfers');
const trow = page.locator('.tv-item, tr').filter({ hasText: `E2E-${stamp}` }).first();
await trow.waitFor({ timeout: 10000 }).catch(() => undefined);
ok(/Paid into/.test(await trow.innerText().catch(() => '')) && (await trow.innerText().catch(() => '')).includes(bank.last4 ?? bank.label), 'the transfer to approve says "Paid into" the hotel account');
await shot(page, 'transfers-paid-into');

// 3. the Bank Book
await go(page, '/finance?tab=bankbook');
await page.getByRole('heading', { name: 'Bank Book', level: 2 }).waitFor();
await page.getByLabel('Bank account').selectOption(bank.id);
await page.locator('.books-table').first().waitFor();
if (await page.getByRole('button', { name: 'Set the opening balance' }).isVisible().catch(() => false)) {
  await page.getByRole('button', { name: 'Set the opening balance' }).click();
  const s = page.getByRole('dialog');
  await s.getByLabel('Balance at the start of').fill(addDays(bd, -30)); await s.getByLabel('Amount').fill('250000');
  await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
}
await page.locator('.kpi').filter({ hasText: 'Opening balance' }).waitFor({ timeout: 10000 }).catch(() => undefined);
ok(await page.locator('.kpi').filter({ hasText: 'Opening balance' }).isVisible(), 'the Bank Book shows its opening balance');
ok(await page.locator('.kpi').filter({ hasText: 'Closing balance' }).isVisible(), 'and the closing balance');
// with ledger posting on, an expense is entered against its expense head (a ledger account) instead of a free category
const head = async (sheet, label, category) => {
  if (await sheet.getByLabel('Expense head').isVisible().catch(() => false)) { await sheet.getByLabel('Expense head').selectOption({ label }); return label.split(' · ')[0]; }
  await sheet.getByLabel('Category').fill(category); return category;
};
await page.getByRole('button', { name: 'Record an expense' }).click();
let s = page.getByRole('dialog');
await s.getByLabel('Amount').fill('4500'); await s.getByLabel('Paid to').fill(`K-Electric ${stamp}`); const keCat = await head(s, 'Electricity Expense · 5020', 'Utilities');
await s.getByLabel('What it was for').fill('Electricity bill, e2e'); await s.getByLabel('Reference').fill(`KE-${stamp}`);
if (await s.getByLabel('For branch').isVisible().catch(() => false)) await s.getByLabel('For branch').selectOption(blvd.id);
await s.getByLabel(/^Bills/).setInputFiles(pdf('ke-bill.pdf'));
await shot(page, 'bank-expense-form');
await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
const erow = page.locator('.books-table tbody tr').filter({ hasText: `K-Electric ${stamp}` });
await erow.waitFor();
const etext = await erow.innerText();
ok(etext.includes('4,500') && etext.includes('Boulevard') && etext.includes('📎 1') && new RegExp(`${keCat} · Electricity bill`).test(etext), `the expense is in the book with its branch, category and bill (${etext.replace(/\s+/g, ' ')})`);
await shot(page, 'bank-book');
await erow.getByRole('button').first().click();
s = page.getByRole('dialog');
await s.getByRole('link', { name: 'ke-bill.pdf' }).waitFor({ timeout: 10000 }).catch(() => undefined);
ok(await s.getByRole('link', { name: 'ke-bill.pdf' }).isVisible(), 'the entry opens with its bill');
const ledgerOn = keCat !== 'Utilities';
if (ledgerOn) {
  const st = await s.innerText();
  ok(/Ledger account\s*Electricity Expense/.test(st), 'the entry shows the ledger account it is charged to');
  ok(/BPV-\d{4}-\d+/.test(st) || /Not in the ledger yet/.test(st), `it is in the ledger as a bank payment voucher, or says it is waiting to post (${st.match(/BPV-\S+|Not in the ledger yet/)?.[0]})`);
  // the accountant corrects the head; the line follows
  await s.getByRole('button', { name: 'Change the expense head' }).click();
  await s.getByLabel('Expense head').selectOption({ label: 'Miscellaneous Approved Expense · 5200' });
  await s.getByRole('button', { name: 'Change', exact: true }).click(); await s.waitFor({ state: 'detached' });
  await page.waitForTimeout(400);
  ok(/Miscellaneous Approved Expense · Electricity bill/.test(await erow.innerText()), 'a corrected expense head shows on the line');
  await erow.getByRole('button').first().click(); s = page.getByRole('dialog');
}
await s.getByLabel('Why it is wrong').fill('Entered twice, e2e');
await s.getByRole('button', { name: 'Void this entry' }).click(); await s.waitFor({ state: 'detached' });
await page.waitForTimeout(400);
ok(/Voided: Entered twice, e2e/.test(await erow.innerText()), 'a voided entry stays in the book, marked with its reason');

// 4. the Cash Book
await go(page, '/finance?tab=cashbook');
await page.getByRole('heading', { name: 'Cash Book', level: 2 }).waitFor();
await page.getByLabel('Branch').first().selectOption(blvd.id);
await page.locator('.books-table').first().waitFor();
if (await page.getByRole('button', { name: 'Set the opening balance' }).isVisible().catch(() => false)) {
  await page.getByRole('button', { name: 'Set the opening balance' }).click();
  const o = page.getByRole('dialog'); await o.getByLabel('Balance at the start of').fill(addDays(bd, -30)); await o.getByLabel('Amount').fill('20000');
  await o.getByRole('button', { name: 'Save' }).click(); await o.waitFor({ state: 'detached' });
}
await page.getByRole('button', { name: 'Record an expense' }).click();
s = page.getByRole('dialog');
await s.getByLabel('Amount').fill('1200'); await s.getByLabel('Paid to').fill(`Al-Fatah ${stamp}`); await head(s, 'Staff Meals & Welfare · 5190', 'Kitchen'); await s.getByLabel('What it was for').fill('Tea, milk and sugar');
await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
if (ledgerOn) {
  // a cash expense posts straight away: its voucher opens from the entry
  await page.locator('.books-table tbody tr').filter({ hasText: `Al-Fatah ${stamp}` }).getByRole('button').first().click();
  s = page.getByRole('dialog'); const v = s.getByRole('link', { name: /^CPV-/ });
  await v.waitFor({ timeout: 10000 }); const vno = (await v.innerText()).trim();
  await shot(page, 'cash-expense-ledger');
  await v.click();
  await page.getByRole('dialog').getByRole('heading', { name: vno }).waitFor({ timeout: 10000 });
  const vt = await page.getByRole('dialog').innerText();
  ok(/Staff Meals & Welfare/.test(vt) && /Cash in Hand/.test(vt) && vt.includes('1,200'), `the voucher ${vno} charges the expense head and takes it out of cash`);
  await shot(page, 'cash-expense-voucher');
  await go(page, '/finance?tab=cashbook'); await page.getByRole('heading', { name: 'Cash Book', level: 2 }).waitFor();
  await page.getByLabel('Branch').first().selectOption(blvd.id); await page.locator('.books-table').first().waitFor();
}
await page.getByRole('button', { name: 'Move money' }).click();
s = page.getByRole('dialog');
ok((await s.getByLabel('From').inputValue()) === `CASH:${blvd.id}`, 'moving money from the Cash Book starts from this branch\'s cash');
await s.getByLabel('To').selectOption(`BANK:${bank.id}`); await s.getByLabel('Amount').fill('5000'); await s.getByLabel('What it was for').fill(`Cash deposited ${stamp}`);
await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
await page.locator('.books-table tbody tr').filter({ hasText: `Cash deposited ${stamp}` }).waitFor();
const cashText = await page.locator('.books-table').last().innerText();
ok(cashText.includes(`Al-Fatah ${stamp}`) && cashText.includes('1,200'), 'the cash expense is in the Cash Book');
const moved = await page.locator('.books-table tbody tr').filter({ hasText: `Cash deposited ${stamp}` }).innerText();
ok(moved.includes(bank.label) && moved.includes('Transfer out'), `the cash taken to the bank says which account it went to (${moved.replace(/\s+/g, ' ')})`);
ok(await page.getByText('Day by day').isVisible(), 'the Cash Book has a line per day');
const closing = await page.locator('.kpi').filter({ hasText: 'Closing balance' }).innerText();
ok(closing.includes('−') === await page.getByText(/cash balance is below zero/).isVisible(), 'cash below zero is called out, and only then');
const kpis = await page.locator('.kpi').allInnerTexts();
ok(['Opening balance', 'Cash received', 'Payments and expenses', 'Closing balance'].every((k) => kpis.some((x) => x.includes(k))), `opening, received, paid and closing are shown (${kpis.map((x) => x.replace(/\s+/g, ' ')).join(' | ')})`);
await shot(page, 'cash-book');
await go(page, '/finance?tab=bankbook'); await page.getByLabel('Bank account').selectOption(bank.id);
await page.locator('.books-table tbody tr').filter({ hasText: `Cash deposited ${stamp}` }).waitFor({ timeout: 10000 }).catch(() => undefined);
ok(/Cash · /.test(await page.locator('.books-table tbody tr').filter({ hasText: `Cash deposited ${stamp}` }).innerText().catch(() => '')), 'the same deposit is in the Bank Book, from the branch\'s cash');

// 4b. head office's own Cash Book: what a branch hands over comes in by itself; head office banks it
// a little cash through the desk drawer into Boulevard's safe, so there is something to hand over
{ const P = `/v1/properties/${blvd.id}`;
  if (!(await owner.get(`${P}/cashier/sessions/current`)).session) await owner.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: 'e2e' }).catch(() => undefined);
  await owner.post(`${P}/reservations/${b.id}/payments`, { kind: 'PAYMENT', method: 'CASH', amount: '1500' }, { 'idempotency-key': `bk-${stamp}-cash` }).catch((e) => console.log('     cash payment:', e.message));
  const cs = (await owner.get(`${P}/cashier/sessions/current`)).session;
  if (cs) await owner.post(`${P}/cashier/sessions/${cs.id}/close`, { counted: '1500', note: 'e2e: books test' }).catch((e) => console.log('     drawer close:', e.message)); }
const safe = await owner.get(`/v1/properties/${blvd.id}/cash-safe`);
const inSafe = Number(safe.balance.amount);
if (inSafe >= 1) await authenticator(owner);                  // handing cash over asks for a fresh code
if (inSafe >= 1) await owner.post(`/v1/properties/${blvd.id}/cash-safe/handovers`, { amount: String(Math.min(1000, Math.floor(inSafe))), safeBefore: safe.balance.amount, receivedByName: `CFO ${stamp}`, note: inSafe > 1000 ? 'The rest stays for change' : undefined });
removeAuthenticator(owner.email);                                   // the owner signs in on a phone below, as the reset left them
await go(page, '/finance?tab=cashbook'); await page.getByRole('heading', { name: 'Cash Book', level: 2 }).waitFor();
const cashChoices = await page.getByLabel('Branch').first().locator('option').allTextContents();
ok(cashChoices[0] === 'Head office', `head office has a Cash Book of its own (${cashChoices.join(' | ')})`);
await page.getByLabel('Branch').first().selectOption('HEAD_OFFICE'); await page.locator('.books-table').first().waitFor();
ok(await page.getByText(/what each branch hands over comes in by itself/).isVisible(), 'the head office Cash Book says what it holds');
if (inSafe >= 1) {
  const hrow = page.locator('.books-table tbody tr').filter({ hasText: `CFO ${stamp}` });
  await hrow.waitFor({ timeout: 10000 }).catch(() => undefined);
  const ht = (await hrow.innerText().catch(() => '')).replace(/\s+/g, ' ');
  ok(/Cash from the branch/.test(ht) && ht.includes(blvd.name) && /received by/.test(ht), `the cash Boulevard handed over is in head office's Cash Book (${ht})`);
} else console.log('     (Boulevard\'s safe is empty: no handover this run)');
await page.getByRole('button', { name: 'Move money' }).click();
s = page.getByRole('dialog');
ok((await s.getByLabel('From').inputValue()) === 'CASH:HEAD_OFFICE', 'moving money from head office\'s Cash Book starts from head office cash');
await s.getByLabel('To').selectOption(`BANK:${bank.id}`); await s.getByLabel('Amount').fill('100'); await s.getByLabel('What it was for').fill(`Handover banked ${stamp}`);
await s.getByRole('button', { name: 'Save' }).click(); await s.waitFor({ state: 'detached' });
const hoMove = page.locator('.books-table tbody tr').filter({ hasText: `Handover banked ${stamp}` });
await hoMove.waitFor({ timeout: 10000 }).catch(() => undefined);
ok(/Transfer out/.test(await hoMove.innerText().catch(() => '')), 'head office\'s cash taken to the bank is in its Cash Book');
await shot(page, 'head-office-cash');

// 5. under Reports too, and in Urdu
await go(page, '/reports?tab=bankbook'); ok(await page.getByRole('heading', { name: 'Bank Book', level: 2 }).isVisible(), 'the Bank Book is under Reports');
await go(page, '/reports?tab=cashbook'); ok(await page.getByRole('heading', { name: 'Cash Book', level: 2 }).isVisible(), 'the Cash Book is under Reports');
await setLang(page, 'ur'); await page.waitForTimeout(400);
ok(await page.getByRole('heading', { name: 'کیش بک', level: 2 }).isVisible(), 'the Cash Book reads in Urdu');
await shot(page, 'cash-book-ur');
await setLang(page, 'en');

// 6. on a phone
const phone = await login(await browser.newContext({ viewport: { width: 430, height: 932 }, deviceScaleFactor: 1 }));
await go(phone, '/finance?tab=bankbook'); await phone.locator('.books-table').first().waitFor();
const over = await phone.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
ok(over <= 1, `the Bank Book fits a phone (overflow ${over}px)`);
await shot(phone, 'bank-book-phone');

ok(errors.length === 0, `no script errors ${errors.join(' | ')}`);
await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED` : '\nall passed');
process.exit(fail.length ? 1 : 0);
