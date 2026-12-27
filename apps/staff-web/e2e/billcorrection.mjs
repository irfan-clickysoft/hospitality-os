// Browser test: a wrong charge on a guest's bill. The front desk types 5,000 for 500 and the connection drops while it is sent: pressed again, it is one charge.
// The desk asks for the right amount, sees at check-out that it is waiting, finance approves it, and the bill is right. An owner corrects a line at check-out at once.
import { chromium } from 'playwright';
import { session, book, BASE, PASSWORD, setLang, cnic } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const shots = process.env.SHOTS ?? '.';

const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const NAME = `Wrong Charge ${stamp}`;
const mgr = await session('manager@sunset.local'); const sana = await session('sana@sunset.local');
const inHouse = async () => {
  const b = await book(mgr, pid, { name: NAME, phone: `0300${stamp}7`, arrival: bd, nights: 1, type: 'STD' }).catch(() => book(mgr, pid, { name: NAME, phone: `0300${stamp}7`, arrival: bd, nights: 1, type: 'DLX' }));
  const full = await mgr.get(`${P}/reservations/${b.id}`); const line = full.lines[0];
  for (const r of (await mgr.get(`${P}/rooms`)).items) {
    await sana.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined);
    if (await mgr.post(`${P}/reservations/${b.id}/rooms/${line.id}/check-in`, { roomId: r.id, occupants: [{ fullName: NAME, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] }).then(() => true).catch(() => false)) return b;
  }
  throw new Error('no room free: reset the local demo');
};
const folio = (id) => hira.get(`${P}/reservations/${id}/folio`);
const standing = async (id) => (await folio(id)).postings.filter((p) => !p.reversed && p.type !== 'REVERSAL').map((p) => [p.description, Number(p.amount.amount)]);

const open = async (email, viewport = { width: 1280, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation').first().waitFor();
  return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); };
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const seen = (loc) => loc.first().waitFor({ timeout: 8000 }).then(() => true).catch(() => false);

try {
  const stay = await inHouse();
  const h = await open('hira@sunset.local');
  await go(h, `/reservations/${stay.id}?tab=bill`);

  // adding the charge: the total is shown first, a quantity that cannot be read is not taken for one, and a comma is fine
  await h.getByRole('button', { name: 'Add a charge' }).click();
  const add = h.getByRole('dialog');
  await add.getByLabel('Kind').selectOption('LAUNDRY'); await add.getByLabel('Price each').fill('2,500'); await add.getByLabel('Quantity').fill('2x');
  check('a quantity that cannot be read is said, and nothing can be added', await seen(add.getByText('Enter a quantity')) && await add.getByRole('button', { name: 'Add to bill' }).isDisabled());
  await add.getByLabel('Quantity').fill('2'); await add.getByLabel('Description').fill('Laundry, 2 shirts');
  check('the total is shown before it is added', /5,000/.test(await add.getByRole('status').innerText()));
  await add.screenshot({ path: `${shots}/bc-charge.png` });
  let drops = 1;
  await h.route('**/charges', async (route) => { if (drops-- > 0) { await route.fetch(); await route.abort('connectionreset'); } else await route.continue(); });      // the server gets it, the answer is lost
  await add.getByRole('button', { name: 'Add to bill' }).click();
  await add.getByRole('alert').waitFor();
  await add.getByRole('button', { name: 'Add to bill' }).click();
  await add.waitFor({ state: 'detached' });
  check('sent again after the connection dropped, it is one charge', JSON.stringify(await standing(stay.id)) === JSON.stringify([['Laundry, 2 shirts', 5000]]));

  // the desk asks for it to be put right
  const line = h.locator('li', { hasText: 'Laundry, 2 shirts' });
  await line.getByRole('button', { name: 'Ask to correct' }).click();
  const askFor = h.getByRole('dialog');
  await askFor.getByLabel('Right amount').fill('5,000'); await askFor.getByLabel('Reason').fill('250 each, not 2,500');
  check('the same amount is not a correction', await seen(askFor.getByText('already on the bill')) && await askFor.getByRole('button', { name: 'Send for approval' }).isDisabled());
  await askFor.getByLabel('Right amount').fill('500');
  await askFor.screenshot({ path: `${shots}/bc-ask.png` });
  await askFor.getByRole('button', { name: 'Send for approval' }).click();
  await askFor.waitFor({ state: 'detached' });
  const asked = h.getByRole('region', { name: 'Corrections asked for' });
  check('the bill shows the request and says who it waits for', await seen(asked.getByText('Waiting for a manager or finance')) && /5,000/.test(await asked.innerText()) && /500/.test(await asked.innerText()));
  check('the same line cannot be asked for twice', await line.getByRole('button', { name: 'Ask to correct' }).count() === 0);
  check('the desk is offered no way to approve it', await asked.getByRole('button', { name: /Approve/ }).count() === 0);
  await h.screenshot({ path: `${shots}/bc-bill-asked.png`, fullPage: true });

  await go(h, `/reservations/${stay.id}/check-out`);
  check('check-out says a correction is waiting', await seen(h.getByText('A correction is waiting for approval')));
  check('nothing is left to ask for while the only line waits', await h.getByRole('button', { name: 'Is a line wrong?' }).count() === 0);
  await h.screenshot({ path: `${shots}/bc-checkout-waiting.png`, fullPage: true });

  // finance approves it
  const a = await open('accountant@sunset.local');
  await go(a, '/inbox');
  await a.getByRole('link', { name: /Bill line to correct.*Laundry, 2 shirts/ }).first().click();
  const card = a.locator('li.rq-card', { hasText: NAME });
  await card.waitFor();
  check('finance sees the guest, the room, the reason and who added it', /Room \d+/.test(await card.innerText()) && /250 each/.test(await card.innerText()) && /Added by/.test(await card.innerText()));
  await a.screenshot({ path: `${shots}/bc-finance.png`, fullPage: true });
  await card.getByRole('button', { name: 'Approve and correct the bill' }).click();
  await card.waitFor({ state: 'detached' });
  check('approved: the bill has the right amount', JSON.stringify(await standing(stay.id)) === JSON.stringify([['Laundry, 2 shirts', 500]]));
  await a.getByRole('button', { name: 'History' }).click();
  check('it is in the history', await seen(a.locator('li.rq-card', { hasText: NAME }).getByText('Corrected', { exact: true })));

  await h.reload(); const bill = h.locator('table.bill'); await bill.waitFor();
  check('check-out lists the right line once, without the wrong one', await bill.locator('tbody tr', { hasText: 'Laundry' }).count() === 1 && await seen(bill.locator('tbody').getByText('PKR 500')) && await bill.getByText('Reversal').count() === 0);

  // a second wrong line, asked for from check-out on a phone in Urdu, and turned down
  await hira.post(`${P}/folios/${(await folio(stay.id)).folio.id}/charges`, { txnCode: 'MINIBAR', amount: '900', description: 'Minibar, juice' });
  const p = await open('hira@sunset.local', { width: 390, height: 844 });
  await go(p, `/reservations/${stay.id}/check-out`);
  await setLang(p, 'ur');
  await p.getByRole('button', { name: 'کوئی لائن غلط ہے؟' }).click();
  const sheet = p.getByRole('dialog');
  await sheet.getByRole('combobox').selectOption({ index: (await sheet.getByRole('combobox').locator('option').allInnerTexts()).findIndex((x) => x.includes('Minibar')) });
  await sheet.getByLabel('یہ اس بل پر نہیں ہونی چاہیے').check();
  await sheet.getByLabel('وجہ').fill('Guest did not take it');
  check('phone, Urdu: the window fits', await fits(p));
  await p.screenshot({ path: `${shots}/bc-phone-ask.png` });
  await sheet.getByRole('button', { name: 'منظوری کے لیے بھیجیں' }).click();
  await sheet.waitFor({ state: 'detached' });
  check('phone, Urdu: it is waiting', await seen(p.getByText('ایک درستی منظوری کی منتظر ہے')) && await fits(p));
  await p.screenshot({ path: `${shots}/bc-phone-waiting.png`, fullPage: true });
  await go(a, '/today'); await go(a, '/finance?tab=refunds');
  const second = a.locator('li.rq-card', { hasText: 'Minibar, juice' }).filter({ hasText: NAME });
  await second.getByRole('button', { name: 'Turn down' }).click();
  await second.getByRole('textbox').fill('The juice is missing from the fridge');
  await second.getByRole('button', { name: 'Turn it down' }).click();
  await second.waitFor({ state: 'detached' });
  await go(h, '/inbox'); await h.getByRole('main').getByRole('button', { name: 'Refresh' }).click();
  check('the desk is told why it was turned down', await seen(h.getByRole('link', { name: new RegExp(`Correction for ${NAME} turned down.*missing from the fridge`) })));

  // someone who corrects bills does it at check-out, at once
  const o = await open('owner@sunset.local');
  await go(o, `/reservations/${stay.id}/check-out`);
  await o.getByRole('button', { name: 'Is a line wrong?' }).click();
  const fix = o.getByRole('dialog');
  await fix.getByRole('combobox').selectOption({ index: (await fix.getByRole('combobox').locator('option').allInnerTexts()).findIndex((x) => x.includes('Minibar')) });
  await fix.getByLabel('It should not be on this bill').check(); await fix.getByLabel('Reason').fill('Fridge was checked again');
  await fix.screenshot({ path: `${shots}/bc-owner.png` });
  await fix.getByRole('button', { name: 'Take it off the bill' }).click();
  await fix.waitFor({ state: 'detached' });
  check('an owner takes it off at once', JSON.stringify(await standing(stay.id)) === JSON.stringify([['Laundry, 2 shirts', 500]]));
  check('the owner is not told that the bill moved by itself', await o.getByText('The bill changed').count() === 0);
  await go(o, `/reservations/${stay.id}?tab=bill`);
  check('the bill keeps the wrong lines, struck through', await seen(o.locator('.struck', { hasText: 'Minibar, juice' })) && await o.locator('.struck', { hasText: 'Laundry, 2 shirts' }).count() === 1);
  await o.screenshot({ path: `${shots}/bc-bill-owner.png`, fullPage: true });
} catch (e) { console.log('ERROR', e.message); fail.push('error ' + e.message); for (const [i, c] of browser.contexts().entries()) for (const x of c.pages()) await x.screenshot({ path: `${shots}/bc-error-${i}.png` }).catch(() => {}); }
await hira.post('/v1/auth/locale', { locale: 'en' });      // the language is kept on the account: the next test signs in as the same person and reads English
await browser.close();
console.log(fail.length ? `\n${fail.length} failed` : '\nAll passed');
process.exit(fail.length ? 1 : 0);
