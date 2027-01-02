// Browser test: a company pays by cheque (Companies → a company → "Record payment received").
// The manager records a Habib Bank cheque with two pictures, paid into the hotel's Bank Al Habib account: the day its money should arrive is worked out,
// it waits in the company's payments, in the Bank Book's note and in Transfers to approve, and counts only when the accountant confirms the day it arrived.
// A second cheque is kept with the hotel, paid in later and returned by the bank. A picture that does not upload is offered again, never the payment.
// Then a phone, Urdu and a screen reader's view of the form.
// Run against the running stack:  node e2e/companycheque.mjs [shots-dir]   (from apps/staff-web; manager@, accountant@ and owner@sunset.local)
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { BASE, PASSWORD, addDays, authenticator, session, setLang } from './lib.mjs';

const shots = process.argv[2] ?? process.env.SHOTS;
const fail = []; const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fail.push(m); };
const browser = await chromium.launch(); const errors = []; const stamp = Date.now().toString().slice(-6);
const shot = (page, name) => (shots ? page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) : undefined);
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(300); };
const flat = (s) => s.replace(/\s+/g, ' ');
const NAME = `Orchid Traders ${stamp}`, NO = `4567${stamp}`, NO2 = `8899${stamp}`;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAFklEQVR4nGP4z8CAB+GTG8HSDCNVGgD0Y2OdQ1bGPwAAAABJRU5ErkJggg==', 'base64');
const pic = (name) => ({ name, mimeType: 'image/png', buffer: png });

const mgr = await session('manager@sunset.local'); const owner = await session('owner@sunset.local'); await authenticator(owner);   // adding a bank account needs a fresh code; taken away again at the end
const bd = (await mgr.get('/v1/me/properties')).items.find((p) => /Boulevard/.test(p.name)).businessDate;
const co = await mgr.post('/v1/companies', { name: NAME }); const owed = async () => (await mgr.get(`/v1/companies/${co.id}`)).owed.amount;
const BANK = `Al Habib ${stamp}`; const account = await owner.post('/v1/payment-accounts', { kind: 'BANK', name: BANK, bankName: 'Bank Al Habib', last4: '1122', ownerType: 'COMPANY' });
// three working days on, Saturday and Sunday not counted
let due = bd; for (let n = 3; n > 0;) { due = addDays(due, 1); if (![0, 6].includes(new Date(`${due}T00:00:00Z`).getUTCDay())) n--; }

async function login(email, ctx) {
  const page = await ctx.newPage(); page.setDefaultTimeout(12000); page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor(); return page;
}
const openCompany = async (page) => {
  await go(page, '/reservations?tab=companies'); await page.getByLabel('Search companies').fill(NAME);
  await page.getByRole('button', { name: new RegExp(NAME) }).click(); await page.getByRole('region', { name: 'Payments received' }).waitFor();
  return page.getByRole('dialog', { name: NAME });
};

// 1. the manager records a cheque of another bank, with two pictures
const page = await login('manager@sunset.local', await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 }));
const sheet = await openCompany(page);
await sheet.getByRole('button', { name: 'Record payment received' }).click();
let f = page.getByRole('dialog', { name: /Record payment received/ });
ok(await f.getByLabel('Photo or PDF of the transfer (optional)').count() === 1, 'a transfer can have a picture too');
await f.getByLabel('How it was paid').selectOption('CHEQUE');
await f.getByLabel('Amount').fill('50000'); await f.getByLabel('Cheque number').fill(NO); await f.getByLabel('Date on the cheque').fill(bd);
const save = f.getByRole('button', { name: 'Save' });
ok(await save.isDisabled(), 'it asks for the bank and where the cheque is before saving');
await f.getByLabel('Which bank is the cheque from?').selectOption('Habib Bank (HBL)'); await f.getByLabel('Paid into our bank').check();
await f.getByLabel(/^Account/).selectOption(account.id);
await f.getByText('From another bank: usually 3 working days').waitFor();
ok(await f.getByLabel('Money expected by').inputValue() === due, `a Habib Bank cheque paid into Bank Al Habib on ${bd} is expected by ${due} (${await f.getByLabel('Money expected by').inputValue()})`);
await f.getByLabel('Photo of the cheque, pay order or deposit slip (optional)').setInputFiles([pic('cheque.png'), pic('slip.png')]);
await shot(page, 'cheque-form');
// the second picture does not go through the first time
let n = 0; await page.route('**/v1/ar/receipts/*/files', (r) => (r.request().method() === 'POST' && ++n === 2 ? r.abort() : r.continue()));
await save.click(); await page.getByText('did not upload: slip.png').waitFor();
await page.getByRole('button', { name: 'Try again' }).click(); await page.getByText('did not upload').waitFor({ state: 'detached' });
ok(true, 'the payment is saved once; the picture that failed is sent again on its own'); await page.unroute('**/v1/ar/receipts/*/files');
await page.getByRole('dialog', { name: 'Record payment received' }).getByRole('button', { name: 'Close' }).last().click();

const pays = sheet.getByRole('region', { name: 'Payments received' }); const line = pays.locator('li').filter({ hasText: NO }); await line.waitFor();
await line.getByRole('link', { name: 'View picture 2' }).waitFor();
let text = flat(await line.innerText()); ok(/Waiting for the bank/.test(text) && /From Habib Bank \(HBL\)/.test(text) && /The money should be there by/.test(text), `the company's payments say where the cheque is (${text})`);
const got = await page.request.get(new URL(await line.getByRole('link', { name: 'View picture 1' }).getAttribute('href'), BASE).href); ok(got.status() === 200 && got.headers()['content-type'] === 'image/png', 'the picture opens');
ok(await line.getByRole('button', { name: 'Money has arrived' }).count() === 0 && await line.getByText('someone else must confirm').count() === 1, 'who recorded it cannot confirm it');
ok(await owed() === '0.00', 'it does not count yet'); await shot(page, 'cheque-company');

// 2. a second cheque stays with the hotel
await sheet.getByRole('button', { name: 'Record payment received' }).click(); f = page.getByRole('dialog', { name: /Record payment received/ });
await f.getByLabel('How it was paid').selectOption('PAY_ORDER'); await f.getByLabel('Amount').fill('20000'); await f.getByLabel('Pay order number').fill(NO2);
await f.getByLabel('Which bank is the pay order from?').selectOption('OTHER'); await f.getByLabel('Name of the bank').fill('Test Cooperative Bank'); await f.getByLabel('Still with us, to be paid in later').check();
await f.getByRole('button', { name: 'Save' }).click(); await page.getByText('Mark it as paid in when you take it to the bank.').waitFor();
await page.getByRole('dialog', { name: 'Record payment received' }).getByRole('button', { name: 'Close' }).last().click();
const line2 = pays.locator('li').filter({ hasText: NO2 }); await line2.waitFor(); ok(/Not paid in yet/.test(await line2.innerText()), 'a pay order still with us says so');
await line2.locator('input[type=file]').setInputFiles(pic('order.png')); await line2.getByRole('link', { name: 'View picture' }).waitFor(); ok(true, 'a picture can be added afterwards');

// 3. finance: the Bank Book names the money to come, Transfers to approve has both, the cheque in hand apart
const fin = await login('accountant@sunset.local', await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 }));
await go(fin, '/finance?tab=bankbook'); await fin.locator('section.books select').first().selectOption(account.id);
const note = fin.getByText('paid in, but not in the account yet: 1'); await note.waitFor(); ok(/50,000/.test(await note.innerText()), 'the Bank Book says how much is waiting to clear'); await shot(fin, 'cheque-bankbook');
await go(fin, '/finance?tab=transfers'); const bank = fin.getByRole('region', { name: 'Bank Al Habib 1122' }); await bank.waitFor(); const hand = fin.getByRole('region', { name: 'Cheques not paid in yet' });
ok(await hand.getByText(NO2).count() === 1 && await bank.getByText(NO2).count() === 0, 'a cheque still with the hotel is in a list of its own');
ok(await fin.getByText('1 received into the banks · cheques not paid in yet: 1').count() === 1, 'and is not said to be in a bank');
const row = bank.locator('li').filter({ hasText: NO }); ok(await row.getByRole('link', { name: /View picture/ }).count() === 2, 'the pictures are there for the person who approves'); await shot(fin, 'cheque-transfers');
await row.getByRole('button', { name: 'Money has arrived' }).click(); ok(await row.getByRole('button', { name: 'Confirm' }).isDisabled(), 'it asks for the day on the bank statement');
await row.getByLabel('Day the money arrived').fill(bd); await row.getByRole('button', { name: 'Confirm' }).click(); await row.waitFor({ state: 'detached' });
ok(await owed() === '-50000.00', 'now it counts on the company\'s account');
const lines = (await owner.get(`/v1/books/bank?accountId=${account.id}&from=${bd}&to=${bd}`)).lines; ok(lines.length === 1 && lines[0].in.amount === '50000.00' && lines[0].party === NAME, 'and is in the Bank Book on that day');

// 4. the pay order is paid in from that page; whoever paid it in does not also say what the bank did, so the manager takes the deposit over and the accountant says it came back
const r2 = hand.locator('li').filter({ hasText: NO2 }); await r2.getByRole('button', { name: 'Mark as paid in' }).click(); await r2.getByLabel(/^Account/).selectOption(account.id); await r2.getByRole('button', { name: 'Save' }).click();
let in2 = bank.locator('li').filter({ hasText: NO2 }); await in2.waitFor();
ok(await in2.getByRole('button', { name: 'Returned unpaid' }).count() === 0 && await in2.getByRole('button', { name: 'Money has arrived' }).count() === 0 && await in2.getByText('You paid this in, so someone else confirms').count() === 1, 'who paid it in is not offered the bank\'s answer, and is told why');
await page.reload(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor(); const sheet1 = await openCompany(page); const mine2 = sheet1.getByRole('region', { name: 'Payments received' }).locator('li').filter({ hasText: NO2 });
await mine2.getByRole('button', { name: 'Change the deposit' }).click(); await mine2.getByLabel(/^Account/).selectOption(account.id); await mine2.getByRole('button', { name: 'Save' }).click(); await mine2.getByRole('button', { name: 'Change the deposit' }).waitFor();
await go(fin, '/finance?tab=bankbook'); await go(fin, '/finance?tab=transfers'); in2 = fin.getByRole('region', { name: 'Bank Al Habib 1122' }).locator('li').filter({ hasText: NO2 }); await in2.waitFor();
await in2.getByRole('button', { name: 'Returned unpaid' }).click(); await in2.getByLabel('Reason the bank gave').fill('Not enough funds'); await in2.getByRole('button', { name: 'Mark as returned' }).click(); await in2.waitFor({ state: 'detached' });
await page.reload(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor(); const sheet2 = await openCompany(page); const back = sheet2.getByRole('region', { name: 'Payments received' }).locator('li').filter({ hasText: NO2 }); await back.waitFor();
text = flat(await back.innerText()); ok(/Returned unpaid/.test(text) && /Not enough funds/.test(text), `the company's payments say that it came back, and why (${text})`); ok(await owed() === '-50000.00', 'a returned cheque never counts'); await shot(page, 'cheque-returned');

// 5. a phone, in both languages, and a screen reader
const phone = await login('manager@sunset.local', await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }));
const s3 = await openCompany(phone); await s3.getByRole('button', { name: 'Record payment received' }).click(); f = phone.getByRole('dialog', { name: /Record payment received/ }); await f.getByLabel('How it was paid').selectOption('CHEQUE'); await f.getByLabel('Which bank is the cheque from?').selectOption('Habib Bank (HBL)'); await f.getByLabel('Paid into our bank').check(); await f.getByText('usually 3 working days').waitFor();
const wide = () => phone.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); ok(await wide() <= 0, 'nothing is wider than a phone'); await shot(phone, 'cheque-phone-form');
await phone.evaluate(readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8'));
const bad = await phone.evaluate(async () => (await window.axe.run(document, { resultTypes: ['violations'] })).violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 120)}`)); ok(bad.length === 0, `no serious accessibility finding (${bad.join(' | ') || 'none'})`);
await f.getByRole('button', { name: 'Cancel' }).click(); await s3.getByRole('region', { name: 'Payments received' }).locator('li').first().scrollIntoViewIfNeeded(); ok(await wide() <= 0, 'nor is the list of payments'); if (shots) await phone.screenshot({ path: `${shots}/cheque-phone-list.png` });
await phone.keyboard.press('Escape'); await setLang(phone, 'ur'); await go(phone, '/reservations?tab=companies'); await phone.getByLabel('کمپنی تلاش کریں').fill(NAME); await phone.getByRole('button', { name: new RegExp(NAME) }).click();
await phone.getByRole('region', { name: 'موصول ادائیگیاں' }).locator('li').first().scrollIntoViewIfNeeded(); ok(await wide() <= 0, 'nor in Urdu'); if (shots) await phone.screenshot({ path: `${shots}/cheque-phone-urdu.png` });
await phone.getByRole('button', { name: 'موصول ادائیگی درج کریں' }).click(); await phone.getByLabel('ادائیگی کا طریقہ').selectOption('CHEQUE'); await phone.getByLabel('ہمارے بینک میں جمع کرا دیا').check(); await phone.waitForTimeout(500); await shot(phone, 'cheque-phone-urdu-form');

await mgr.post('/v1/auth/locale', { locale: 'en' });
ok(errors.length === 0, `no page errors (${errors.join(' | ') || 'none'})`);
await browser.close(); console.log(fail.length ? `\n${fail.length} FAILED` : '\nall ok'); process.exit(fail.length ? 1 : 0);
