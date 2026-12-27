// Browser test: a deposit paid online, from end to end, with a made-up payment company in PayFast's place. The accountant enters the keys; the desk asks a guest for the deposit and gets the message
// with their link; the guest pays from their page (a try that fails first, then one that works) and sees only what the hotel's own records say; the bill and the guarantee follow by themselves.
// Then money that does not fit: the guest is told not to pay again, and the accountant settles it from the Cashier screen. Also withdrawing a request, Urdu, a phone, and accessibility.
// Run it against the server in apps/api/test/serve-fake-gateway.ts (it says how to start it) and `pnpm build && pnpm preview`. Needs DATABASE_URL_ADMIN: it stands in for the accountant's second factor.
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { session, book, setLang, addDays, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2] ?? process.env.SHOTS ?? '.'; const stamp = Date.now().toString().slice(-6);
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const secondFactor = () => psql("UPDATE user_session s SET mfa_verified_at = now() FROM staff_user u WHERE u.id = s.user_id AND u.email = 'accountant@sunset.local' AND s.revoked_at IS NULL");
const audit = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessible: ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => `${n.target.join(' ')} ${n.failureSummary?.split('\n')[1] ?? ''}`).join(' | ')}`).join('; '));
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`no sideways scrolling: ${name}`, wide <= 1, `${wide}px`);
};
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2, permissions: ['clipboard-write'] })).newPage();
  page.setDefaultTimeout(10_000); page.on('pageerror', (e) => check(`no crash (${email})`, false, e.message));
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor(); return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(500); };
const shot = (page, name, o = {}) => page.screenshot({ path: `${shots}/${name}.png`, ...o });

// ---- the payment company: a page that notes what it was sent, and its signed messages
const KEY = `key-${stamp}`; const orders = []; const seen = [];
const sign = (b) => createHmac('sha256', KEY).update(['order', 'txn', 'result', 'amount', 'cur'].map((k) => b[k] ?? '').join('|')).digest('hex');
const tell = async (order, o = {}) => { const b = { order, txn: `PF-${order.slice(-6)}`, result: 'ok', amount: '1600000', cur: 'PKR', how: 'wallet', ...o }; const r = await fetch(`${BASE}/v1/hooks/payfast`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...b, sig: sign(b) }) }); return r.status; };
const gateway = (page) => page.route('https://gateway.test/**', (route) => {
  const q = route.request(); seen.push({ url: q.url(), referer: q.headers().referer ?? '', body: q.postData() ?? '' }); orders.push(new URLSearchParams(q.postData() ?? '').get('order'));
  return route.fulfill({ contentType: 'text/html', body: `<h1>PayFast (stand-in)</h1><form method="post" action="${BASE}/v1/guest/pay-return"><button>Back by form</button></form><a href="${BASE}/v1/guest/pay-return">Back by link</a>` });
});

// ---- a clean start: gateway accounts left by an earlier run are closed
const acc = await session('accountant@sunset.local'); const hira = await session('hira@sunset.local'); secondFactor();
for (const a of (await acc.get('/v1/payment-accounts')).items.filter((x) => x.kind === 'GATEWAY' && x.status === 'ACTIVE')) await acc.post(`/v1/payment-accounts/${a.id}/close`, { version: a.version, reason: 'Browser test' });
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`; const bd = (await hira.get(`${P}/today`)).businessDate;
let nth = 0;
const make = async (name) => { nth += 1; let why = ''; for (const type of ['EXE', 'DLX', 'STD']) { const b = await book(hira, pid, { name: `${name} ${stamp}`, phone: `030${nth}${stamp}${'EDS'.indexOf(type[0]) + 1}`, arrival: addDays(bd, 3 + (Number(stamp) % 80)), nights: 2, type }).catch((e) => { why ||= e.message; return null; }); if (b) { psql(`UPDATE reservation SET deposit_required_minor = 1600000 WHERE id = '${b.id}'`); return { ...b, name: `${name} ${stamp}`, token: (await hira.get(`${P}/reservations/${b.id}/guest-link`)).token }; } } throw new Error(`no booking could be made: ${why}`); };
const one = await make('Ali Raza'); const two = await make('Sana Khan'); const three = await make('Omar Farooq');
const waitFor = async (what, fn, ms = 25_000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn().catch(() => false)) { check(what, true); return; } await new Promise((r) => setTimeout(r, 300)); } check(what, false, 'timed out'); };

// ---- nothing is offered before the hotel has online payment
const desk = await signIn('hira@sunset.local'); await go(desk, `/reservations/${one.id}`);
await desk.getByRole('button', { name: 'Deposit', exact: true }).first().waitFor();
check('a hotel without online payment is not offered it', await desk.getByRole('button', { name: 'Ask to pay online' }).count() === 0);

// ---- the accountant enters the keys
const book2 = await signIn('accountant@sunset.local'); secondFactor(); await go(book2, '/admin?tab=accounts');
await book2.getByRole('button', { name: /Add account|New account/ }).first().click();
await book2.getByLabel('Kind').selectOption('GATEWAY'); await book2.getByLabel('Account name').fill(`PayFast ${stamp}`);
check('says the keys come after saving', await book2.getByText('Save the account first, then').isVisible()); await book2.getByRole('button', { name: 'Save', exact: true }).click();
await book2.getByRole('button', { name: new RegExp(`PayFast ${stamp}`) }).click();
const keys = book2.getByRole('group', { name: 'PayFast keys' }); await keys.waitFor();
check('says this is a test system', await keys.getByText('This is a test system').isVisible()); check('shows the address to give PayFast', await keys.getByText('/v1/hooks/payfast').isVisible());
await keys.getByLabel('Merchant ID').fill('M-1001'); check('cannot be saved without the key', await keys.getByRole('button', { name: 'Save the keys' }).isDisabled());
await keys.getByLabel(/Secured key/).fill(KEY); check('the account cannot be saved over keys not yet saved', await book2.getByRole('button', { name: 'Save', exact: true }).isDisabled() && await book2.getByText('are not saved yet').isVisible()); await keys.getByRole('button', { name: 'Save the keys' }).click(); await keys.getByText('Saved.', { exact: true }).waitFor();
check('the key is not shown again', (await keys.getByLabel(/Secured key/).inputValue()) === '' && await keys.getByText('A key is saved').isVisible());
await keys.scrollIntoViewIfNeeded(); await shot(book2, 'online-1-keys'); await audit(book2, 'the keys form');
// a live system that is not opened for online payment yet (this server is a test system, so its answer is changed on the way)
const lockedTab = await book2.context().newPage(); await lockedTab.route('**/v1/payment-accounts/*/gateway', async (r) => { const x = await r.fetch(); return r.fulfill({ response: x, json: { ...(await x.json()), expectedEnvironment: 'LIVE', locked: true } }); });
await lockedTab.goto(`${BASE}/#/admin?tab=accounts`); await lockedTab.getByRole('button', { name: new RegExp(`PayFast ${stamp}`) }).click(); const locked = lockedTab.getByRole('group', { name: 'PayFast keys' }); await locked.getByText('Online payment is not open on this system yet').waitFor();
check('a locked system takes no keys, and says that saved ones are not used', await locked.locator('input, button').count() === 0 && await locked.getByText('They are not used until then').isVisible()); await locked.scrollIntoViewIfNeeded(); await shot(lockedTab, 'online-1b-keys-locked'); await audit(lockedTab, 'the locked keys form'); await lockedTab.close();

// ---- the desk asks, and the message is ready
await desk.reload(); await desk.getByRole('button', { name: 'Ask to pay online' }).first().waitFor(); await shot(desk, 'online-2-banner');
await desk.getByRole('button', { name: 'Ask to pay online' }).first().click(); const amount = desk.getByLabel(/^Amount/); await amount.waitFor();
check('the missing deposit is filled in', (await amount.inputValue()) === '16000.00', await amount.inputValue()); await shot(desk, 'online-3-ask'); await audit(desk, 'the ask panel');
await desk.getByRole('button', { name: 'Ask the guest' }).click(); await desk.getByText('The guest can now pay').waitFor();
await waitFor('the message holds the amount and the link', async () => { const v = await desk.getByRole('dialog').getByRole('textbox', { name: /^Message/ }).inputValue(); return v.includes('PKR 16,000') && v.includes(`/#/b/${one.token}`); });
const said = (await desk.getByRole('dialog').getByRole('textbox', { name: /^Message/ }).inputValue()).match(/Please pay by: \d+ \w+ \d+ at (\d+):(\d+) ([AP])M/); const hhmm = `${String((Number(said?.[1]) % 12) + (said?.[3] === 'P' ? 12 : 0)).padStart(2, '0')}:${said?.[2]}`;
check('screen and message give the same time limit, on the hotel’s clock', await desk.getByText(new RegExp(`until .*${hhmm}`)).first().isVisible(), hhmm); await shot(desk, 'online-4-message'); await audit(desk, 'the message panel'); await desk.getByRole('button', { name: 'Close', exact: true }).last().click();
check('the banner now leads to the request', await desk.getByRole('button', { name: 'See online request' }).first().isVisible());

// ---- the guest pays, on a phone
const gctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); const guest = await gctx.newPage(); await gateway(guest); guest.setDefaultTimeout(10_000);
guest.on('pageerror', (e) => check('no crash (guest)', false, e.message));
await guest.goto(`${BASE}/#/b/${one.token}`); const pay = guest.getByRole('group', { name: 'Pay your advance online' }); await pay.waitFor(); await pay.scrollIntoViewIfNeeded();
await shot(guest, 'online-5-guest'); await audit(guest, 'the guest’s page');
check('one main button in the payment part', await guest.locator('#bk-pay button.primary').count() === 1, `${await guest.locator('#bk-pay button.primary').count()}`);
await pay.getByRole('button', { name: /^Pay / }).click(); await guest.getByText('stand-in').waitFor();
const token = one.token; check('the payment company never gets the booking link', seen.every((x) => !`${x.url}${x.referer}${x.body}`.includes(token) && !x.referer.includes('/b/')), JSON.stringify(seen)); check('it gets an order number', /^HOS/.test(orders.at(-1) ?? ''));
check('its message is taken', (await tell(orders.at(-1), { result: 'failed' })) === 200);
await guest.getByRole('button', { name: 'Back by form' }).click(); await pay.waitFor(); check('back on their own booking page', guest.url().endsWith(`/#/b/${one.token}`), guest.url());
check('told the try did not go through', await pay.getByText('did not go through').isVisible()); await guest.waitForTimeout(600); check('brought to the payment part', await pay.getByRole('button').isVisible() && await pay.evaluate((e) => { const b = e.getBoundingClientRect(); return b.top < innerHeight && b.bottom > 0; })); await shot(guest, 'online-6-guest-failed');
await pay.getByRole('button', { name: /^Pay / }).click(); await guest.getByText('stand-in').waitFor(); await guest.getByRole('link', { name: 'Back by link' }).click();
await pay.getByText('Have you paid?').waitFor(); check('coming back does not count as having paid', await guest.getByText('Your payment has arrived').count() === 0); await guest.waitForTimeout(600); await shot(guest, 'online-7-guest-waiting'); await audit(guest, 'waiting for the answer'); await guest.reload(); await pay.getByText('Have you paid?').waitFor();      // a page can load again while they wait: they are thanked all the same
await go(desk, `/reservations/${one.id}?tab=bill`); await desk.reload(); const row = desk.locator('.op-row').first(); await row.waitFor(); check('the desk sees that the guest opened the payment page', await row.getByText('Payment page opened').isVisible()); await row.scrollIntoViewIfNeeded(); await shot(desk, 'online-8-bill-open');
await row.getByRole('button', { name: /^Ask PayFast now/ }).click(); await row.getByText('has no payment for this request').waitFor(); check('asking the payment company directly says it knows of nothing yet', true);
check('its message about the money is taken', (await tell(orders.at(-1))) === 200); check('and taken only once', (await tell(orders.at(-1))) === 200);
await waitFor('the guest is thanked without doing anything', () => guest.getByText('Thank you. Your payment has arrived.').isVisible()); check('nothing is asked for any more', await pay.count() === 0); await shot(guest, 'online-9-guest-paid');
check('a forged message is refused', (await fetch(`${BASE}/v1/hooks/payfast`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ order: orders.at(-1), txn: 'X', result: 'ok', amount: '1600000', cur: 'PKR', sig: 'no' }) })).status === 403);
await waitFor('the desk’s screen shows it paid', () => row.getByText('Paid online').isVisible()); await waitFor('and on the bill', () => desk.locator('main').getByText('16,000').first().isVisible()); await desk.getByText('A payment has come in').waitFor(); check('told calmly that money came in, not that someone changed the booking', await desk.getByText('changed by someone else').count() === 0); check('the earlier answer is gone', await row.getByText('has no payment for this request').count() === 0); await shot(desk, 'online-10-bill-paid', { fullPage: true });
await desk.getByRole('button', { name: 'Got it' }).click(); check('and it goes away', await desk.getByText('A payment has come in').count() === 0);
const paid = (page) => page.locator('li.card', { hasText: 'Paid online by the guest. It can be refunded, not cancelled.' });
await paid(desk).waitFor(); check('the desk may ask for a refund of it, not for it to be cancelled', await paid(desk).getByRole('button', { name: 'Ask for a refund' }).isVisible() && await paid(desk).getByRole('button', { name: /cancel/i }).count() === 0);
await go(book2, `/reservations/${one.id}?tab=bill`); await paid(book2).waitFor(); check('nor may the accountant cancel it', await paid(book2).getByRole('button', { name: /cancel/i }).count() === 0); await paid(book2).scrollIntoViewIfNeeded(); await shot(book2, 'online-17-only-refund'); await audit(book2, 'a payment that can only be refunded');
const after = await hira.get(`${P}/reservations/${one.id}`); check('the booking is guaranteed, with one payment', after.guarantee.depositPaid.amount === '16000.00' && !after.guarantee.atRisk, JSON.stringify(after.guarantee));

// ---- money that does not fit
await hira.post(`${P}/reservations/${two.id}/online-payments`); await guest.goto(`${BASE}/#/b/${two.token}`); await pay.waitFor(); await pay.getByRole('button', { name: /^Pay / }).click(); await guest.getByText('stand-in').waitFor(); await tell(orders.at(-1), { amount: '100000' });
await guest.getByRole('link', { name: 'Back by link' }).click(); await guest.getByText('We have received money from you and are checking it.').waitFor(); check('and there is nothing left to press', await guest.locator('.bk-online').count() === 0); await guest.waitForTimeout(500); await shot(guest, 'online-11-guest-checking'); await audit(guest, 'money being checked');
await go(desk, `/reservations/${two.id}?tab=bill`); await desk.getByText('Money arrived but is not on the bill').waitFor(); check('the desk may not settle it', await desk.getByRole('button', { name: 'Mark as dealt with' }).count() === 0 && await desk.getByText('Someone who verifies payments').isVisible());
await go(book2, '/inbox'); await book2.reload(); await book2.getByText(`Online money from ${two.name}`).first().waitFor(); check('the accountant finds it in the inbox', true); await book2.getByText(`Online money from ${two.name}`).first().click(); await book2.getByText('Money arrived but is not on the bill').waitFor(); check('which leads to the bill', book2.url().includes(`${two.id}`) && book2.url().includes('tab=bill'), book2.url());
await go(book2, '/reservations?tab=cashier'); const held = book2.locator('li.card', { hasText: two.name }); await held.waitFor(); await held.scrollIntoViewIfNeeded(); await shot(book2, 'online-12-held'); await audit(book2, 'the cashier’s list');
check('it says what is wrong', await held.getByText('not the amount asked for').isVisible()); await held.getByLabel('What was done').fill('Sent back through PayFast'); await held.getByRole('button', { name: 'Mark as dealt with' }).click(); await waitFor('settled, it leaves the list', async () => await held.count() === 0);

// ---- a request withdrawn, and Urdu
await hira.post(`${P}/reservations/${three.id}/online-payments`); await go(desk, `/reservations/${three.id}?tab=bill`); await row.getByText('Waiting for the guest').waitFor(); 
await desk.setViewportSize({ width: 390, height: 844 }); await desk.waitForTimeout(500); await row.scrollIntoViewIfNeeded(); await shot(desk, 'online-15-bill-phone'); await audit(desk, 'the bill on a phone'); await desk.setViewportSize({ width: 1280, height: 1000 });
await desk.emulateMedia({ colorScheme: 'dark' }); await desk.waitForTimeout(400); await shot(desk, 'online-16-bill-dark'); await audit(desk, 'the bill in the dark'); await desk.emulateMedia({ colorScheme: 'light' }); await setLang(desk, 'ur'); await go(desk, `/reservations/${three.id}?tab=bill`); await row.scrollIntoViewIfNeeded(); await shot(desk, 'online-13-bill-ur'); await audit(desk, 'the bill in Urdu');
await setLang(desk, 'en'); await row.getByRole('button', { name: 'Withdraw' }).click(); await row.getByRole('button', { name: 'Withdraw the request' }).click(); await row.getByText('Withdrawn').waitFor(); await guest.goto(`${BASE}/#/b/${three.token}`); await guest.locator('#bk-pay').waitFor(); check('withdrawn, the guest is no longer asked online', await pay.count() === 0);
await hira.post(`${P}/reservations/${three.id}/online-payments`); await guest.reload(); const ur = guest.getByRole('group', { name: 'اپنا ایڈوانس آن لائن ادا کریں' });
await guest.getByRole('button', { name: /اردو|Language/ }).first().click(); await ur.waitFor(); await ur.scrollIntoViewIfNeeded(); await shot(guest, 'online-14-guest-ur'); await audit(guest, 'the guest’s page in Urdu');

// ---- a payment company that cannot be asked, as PayFast's sandbox: the desk is not offered it, and is told which number to look up
const canAsk = (can) => fetch(`${BASE}/v1/test/online-payments-can-ask/${can}`, { method: 'POST' }); await canAsk('no');
const begun = await (await fetch(`${BASE}/v1/guest/booking/${three.token}/online-payment`, { method: 'POST', headers: { origin: BASE } })).json();
await go(desk, `/reservations/${three.id}?tab=bill`); await desk.reload(); await row.getByText('Payment page opened').waitFor(); check('a company that cannot be asked: the order number to look up instead', await row.getByText('on PayFast’s own website').isVisible() && await row.getByText(begun.fields.order).isVisible() && await row.getByRole('button', { name: /^Ask PayFast/ }).count() === 0);
await row.scrollIntoViewIfNeeded(); await shot(desk, 'online-18-look-up'); await audit(desk, 'the order number to look up'); await setLang(desk, 'ur'); await go(desk, `/reservations/${three.id}?tab=bill`); await row.getByText(begun.fields.order).waitFor(); await row.scrollIntoViewIfNeeded(); await shot(desk, 'online-19-look-up-ur'); await setLang(desk, 'en');
await canAsk('down'); await desk.reload(); await row.getByRole('button', { name: /^Ask PayFast now/ }).click(); await row.getByText('did not answer').waitFor(); check('a company that does not answer: said so, with the order number to look up', await row.getByText(begun.fields.order).isVisible()); await row.scrollIntoViewIfNeeded(); await shot(desk, 'online-20-no-answer'); await canAsk('yes');

// ---- a payment company that insists on an email address the booking does not have, as PayFast's live system
const needs = (what) => fetch(`${BASE}/v1/test/online-payments-needs/${what}`, { method: 'POST' }); await needs('email,phone');
const four = await make('Bilal Shah'); await hira.post(`${P}/reservations/${four.id}/online-payments`); const g4 = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })).newPage(); await gateway(g4); g4.setDefaultTimeout(10_000);
g4.on('pageerror', (e) => check('no crash (guest without email)', false, e.message)); await g4.goto(`${BASE}/#/b/${four.token}`); const p4 = g4.getByRole('group', { name: 'Pay your advance online' }); await p4.waitFor(); const mail = p4.getByLabel('Your email address');
check('asked only for what the booking lacks', await mail.isVisible() && await p4.getByLabel('Your mobile number').count() === 0); await p4.getByRole('button', { name: /^Pay / }).click(); await p4.getByText('Please enter your email address').waitFor();
check('without it nobody leaves, and the field is ready to type in', await mail.evaluate((e) => e === document.activeElement) && g4.url().includes(four.token)); await p4.scrollIntoViewIfNeeded(); await shot(g4, 'online-21-guest-email'); await audit(g4, 'the guest’s missing email address');
await mail.fill('bilal@example.com'); await p4.getByRole('button', { name: /^Pay / }).click(); await g4.getByText('stand-in').waitFor(); check('with it they go to pay', true); await needs('none');
await g4.getByRole('link', { name: 'Back by link' }).click(); await p4.getByText('Have you paid?').waitFor(); await needs('email,phone'); await g4.reload(); await mail.waitFor(); await g4.getByRole('button', { name: /اردو|Language/ }).first().click(); const u4 = g4.getByRole('group', { name: 'اپنا ایڈوانس آن لائن ادا کریں' }); await u4.waitFor(); await u4.scrollIntoViewIfNeeded(); await shot(g4, 'online-22-guest-email-ur'); await audit(g4, 'the guest’s missing email address in Urdu'); await needs('none');

await browser.close(); console.log(fail.length ? `\n${fail.length} failed: ${fail.join('; ')}` : '\nall passed'); process.exit(fail.length ? 1 : 0);
