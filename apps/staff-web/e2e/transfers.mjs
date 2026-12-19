// Browser test: Finance → Transfers to approve. Transfers recorded at two branches are listed bank by bank (the hotel account each went into, its last four digits),
// with each bank's total and the total still to approve. Finance picks one bank, approves a line found on the statement and rejects one that is not there,
// and the totals go down. The cashier screen shows the same list for its branch. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const shown = (amount) => Number(amount).toLocaleString('en-US', { maximumFractionDigits: 2 });       // 3000.00 → 3,000, as the page writes it

const owner = await session('owner@sunset.local'); const acc = await session('accountant@sunset.local');
const props = (await owner.get('/v1/me/properties')).items;
const blvd = props.find((p) => p.name.endsWith('Boulevard')).id; const creek = props.find((p) => p.name.endsWith('Creek')).id;
const bank = async (pid, re) => { const all = (await owner.get(`/v1/properties/${pid}/payment-accounts`)).items.filter((a) => a.kind === 'BANK'); return all.find((a) => re.test(a.bankName ?? a.name)) ?? all[0]; };
const alfalah = await bank(blvd, /Alfalah/); const faysal = await bank(creek, /Faysal/);
async function transfer(pid, name, account, amount, ref, n) {
  const bd = (await owner.get(`/v1/properties/${pid}/today`)).businessDate;
  const b = await book(owner, pid, { name, phone: `0301${stamp}${n}`, arrival: addDays(bd, 40 + (Number(stamp) % 20)), type: 'STD', nights: 1 });
  const r = await owner.post(`/v1/properties/${pid}/reservations/${b.id}/payments`, { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount, reference: ref, counterparty: `${name} (Meezan)`, paymentAccountId: account.id }, { 'idempotency-key': `tv-${ref}` });
  return { ...b, paymentId: r.payment.id, pid };
}
const a = await transfer(blvd, `Alfa Guest ${stamp}`, alfalah, '1500', `ALF${stamp}`, 1);
const f = await transfer(creek, `Fays Guest ${stamp}`, faysal, '2500', `FAY${stamp}`, 2);
const before = await acc.get('/v1/bank-transfers/pending');

async function login(email) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
}
const fin = await login('accountant@sunset.local');

// the cashier screen at Boulevard: only Boulevard's transfers, with a way to the whole list
await fin.evaluate(() => { window.location.hash = '/reservations?tab=cashier'; });
const cashRow = fin.locator('.tv-item', { hasText: `ALF${stamp}` });
check('the cashier screen lists its own branch\'s transfer under its bank', await cashRow.waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
check('…and not the other branch\'s', (await fin.locator('.tv-item', { hasText: `FAY${stamp}` }).count()) === 0);
check('…with a link to every branch, bank by bank', (await fin.getByRole('link', { name: 'All branches, bank by bank' }).count()) === 1);

await fin.getByRole('link', { name: 'All branches, bank by bank' }).click();
check('the link opens Finance → Transfers to approve', await fin.getByRole('heading', { name: 'Transfers to approve' }).waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await fin.locator('.tv-item', { hasText: `FAY${stamp}` }).waitFor({ timeout: 15000 });
const summary = fin.locator('.tv-summary');
check('the total waiting for approval is on the page', (await summary.locator('.big').innerText()).includes(shown(before.totals[0].in.amount)));
const names = await summary.locator('tbody th').allInnerTexts();
check('one line per hotel bank account, by name', names.some((x) => x.includes(alfalah.bankName ?? alfalah.name)) && names.some((x) => x.includes(faysal.bankName ?? faysal.name)));
const withDigits = before.banks.find((b) => b.account?.last4);
if (withDigits) check('an account with a number shows its last four digits', names.some((x) => x.includes(`••••${withDigits.account.last4}`)));
check('a personal account says whose name it is in', (await fin.locator('.tv-bank', { hasText: faysal.bankName ?? faysal.name }).first().getByText(/Held in the name of/).count()) > 0);

// one bank at a time, as finance works through each statement
await fin.locator('.chips').getByRole('button', { name: new RegExp(faysal.bankName ?? faysal.name) }).click();
const cards = await fin.locator('.tv-bank .tv-name').allInnerTexts();
check('picking a bank shows that bank only', cards.length === 1 && cards[0].includes(faysal.bankName ?? faysal.name));
const fRow = fin.locator('.tv-item', { hasText: `FAY${stamp}` });
check('the line reads like the statement: sender, reference, amount, branch', /Fays Guest .* \(Meezan\)/.test(await fRow.innerText()) && (await fRow.innerText()).includes('2,500') && (await fRow.innerText()).includes('Creek'));
await fRow.getByRole('button', { name: /approve/i }).click();
check('approving takes the line off the list', await fRow.waitFor({ state: 'detached', timeout: 15000 }).then(() => true).catch(() => false));

if (await fin.locator('.chips').count()) await fin.locator('.chips').getByRole('button', { name: new RegExp(alfalah.bankName ?? alfalah.name) }).click();     // with one bank left there is nothing to pick
const aRow = fin.locator('.tv-item', { hasText: `ALF${stamp}` });
await aRow.getByRole('button', { name: 'Reject' }).click();
check('rejecting needs a reason', await aRow.getByRole('button', { name: 'Reject it' }).isDisabled());
await aRow.getByLabel('Why is it rejected?').fill('Not on the Alfalah statement');
await aRow.getByRole('button', { name: 'Reject it' }).click();
check('rejecting takes the line off the list', await aRow.waitFor({ state: 'detached', timeout: 15000 }).then(() => true).catch(() => false));

const after = await acc.get('/v1/bank-transfers/pending');
check('the total still to approve went down by both amounts', Number(before.totals[0].in.amount) - Number(after.totals[0]?.in.amount ?? 0) === 4000);
await fin.waitForTimeout(500);
check('the page shows the new total', after.count === 0 ? (await fin.getByText('Nothing is waiting for approval.').count()) === 1 : (await summary.locator('.big').innerText()).includes(shown(after.totals[0].in.amount)));
const pays = async (b) => (await owner.get(`/v1/properties/${b.pid}/reservations/${b.id}/folio`)).payments;
check('the approved transfer counts, the rejected one does not', (await pays(f)).find((p) => p.id === f.paymentId)?.status === 'CAPTURED' && (await pays(a)).find((p) => p.id === a.paymentId)?.status === 'REJECTED');
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
