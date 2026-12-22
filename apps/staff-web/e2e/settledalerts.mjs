// Browser test: the bell and the inbox let go of what is settled. The requests of a cancelled booking leave with it; a payment entered twice, one of them rejected by finance, asks nobody for anything:
// finance ticks "duplicate" as they reject it, or whoever is told of it presses "Nothing more to do". A rejection that still matters stays.
import { chromium } from 'playwright';
import { session, BASE, PASSWORD, book, addDays } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6); let n = 0;
const hira = await session('hira@sunset.local'); const mgr = await session('manager@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const account = ((await hira.get(`${P}/payment-accounts`)).items ?? []).find((a) => a.kind === 'BANK')?.id;
const make = (name) => book(hira, pid, { name: `${name} ${stamp}`, phone: `0300${stamp}${n++}`, arrival: addDays(bd, 5), nights: 2 });
const transfer = async (b, amount, reference) => (await hira.post(`${P}/reservations/${b.id}/payments`, { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount, reference, counterparty: 'Test Bank', ...(account ? { paymentAccountId: account } : {}) }, { 'idempotency-key': `sa-${stamp}-${n++}` })).payment.id;

const asks = await make('Pickup Guest'); const { token } = await hira.get(`${P}/reservations/${asks.id}/guest-link`);
for (const body of [{ kind: 'AIRPORT_PICKUP', neededOn: addDays(bd, 5), neededTime: '09:30', flightNo: 'PK301', passengers: 2 }, { kind: 'EXTRA_BED' }]) await hira.post(`/v1/guest/booking/${token}/requests`, body);
const twice = await make('Paid Twice'); await transfer(twice, '4000', `FIRST${stamp}`); await transfer(twice, '4000', `AGAIN${stamp}`);

const signIn = async (email, size = { width: 1280, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport: size })).newPage(); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor(); return page;
};
const go = async (page, h) => { await page.evaluate((x) => { window.location.hash = x; }, h); await page.waitForTimeout(600); };
const shot = (page, x) => page.screenshot({ path: `${process.env.SHOTS ?? '.'}/${x}.png` });
const inbox = async (page) => { await go(page, '/inbox'); await page.getByRole('button', { name: 'Refresh' }).click(); await page.waitForTimeout(700); return page.getByRole('main').innerText(); };
const bell = async (page) => Number((await page.getByRole('button', { name: /Alerts/ }).first().innerText()).replace(/\D/g, '') || 0);
const desk = await signIn('hira@sunset.local');

// 1. the requests of a booking that is cancelled
let text = await inbox(desk); check('a guest\'s requests are in the inbox while the booking is live', text.includes(`Pickup Guest ${stamp} asks for airport pickup`) && text.includes(`Pickup Guest ${stamp} asks for an extra bed`)); const before = await bell(desk);
await mgr.post(`${P}/reservations/${asks.id}/cancel`, { reason: 'Guest changed plans' });
text = await inbox(desk); check('when the booking is cancelled they leave the inbox', !text.includes(`Pickup Guest ${stamp}`)); check('and the number on the bell goes down by both', (await bell(desk)) === before - 2);
await go(desk, '/reservations?tab=requests'); check('they leave the list the desk answers from', (await desk.getByText(`Pickup Guest ${stamp}`).count()) === 0);
await desk.getByLabel(/Show answered requests too/).first().check(); await desk.getByText(`Pickup Guest ${stamp}`).first().waitFor({ timeout: 8000 }); check('and stay on record as no longer needed', (await desk.getByText('No longer needed').count()) >= 2);

// 2. finance rejects the second entry as a duplicate, in one step
const fin = await signIn('accountant@sunset.local'); await go(fin, '/finance?tab=transfers'); const row = (ref) => fin.locator('.tv-item').filter({ hasText: ref });
await row(`AGAIN${stamp}`).waitFor({ timeout: 10000 }); await row(`AGAIN${stamp}`).getByRole('button', { name: 'Reject' }).click(); const now = row(`AGAIN${stamp}`).getByRole('button', { name: 'Reject it' });
check('a reason is asked for', await now.isDisabled()); await row(`AGAIN${stamp}`).getByLabel(/It is a duplicate/).check(); check('unless it is a duplicate', await now.isEnabled()); await shot(fin, 'settled-duplicate');
await now.click(); await row(`AGAIN${stamp}`).waitFor({ state: 'detached', timeout: 10000 });
check('nobody is asked to do anything about it', !(await inbox(desk)).includes('was rejected') && !(await inbox(fin)).includes(`Paid Twice ${stamp} was rejected`));

// 3. a rejection that still matters stays, until whoever is told of it says nothing more is needed
const half = await make('Second Half'); await transfer(half, '3000', `HALFA${stamp}`); const missing = await transfer(half, '3000', `HALFB${stamp}`); const acct = await session('accountant@sunset.local');
await acct.post(`${P}/payments/${missing}/verify`, { approve: false, note: 'Entered twice by mistake' });
text = await inbox(desk); check('a rejection with a reason is still shown', text.includes(`A payment for Second Half ${stamp} was rejected`)); await shot(desk, 'settled-inbox');
await go(desk, `/reservations/${half.id}`); const banner = desk.getByText('A payment of PKR 3,000 was rejected'); await banner.waitFor({ timeout: 10000 }); check('on the booking too, with a way to say nothing more is needed', (await desk.getByRole('button', { name: 'Nothing more to do' }).count()) === 1); await shot(desk, 'settled-booking');
await desk.setViewportSize({ width: 390, height: 844 }); await inbox(desk); check('no sideways scroll on a phone', await desk.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)); await shot(desk, 'settled-phone');
await desk.locator('li').filter({ hasText: `Second Half ${stamp}` }).getByRole('button', { name: 'Nothing more to do' }).click(); await desk.getByText(`Second Half ${stamp}`).first().waitFor({ state: 'detached', timeout: 10000 });
await go(desk, `/reservations/${half.id}`); await desk.waitForTimeout(800); check('pressing it clears the warning on the booking', (await banner.count()) === 0);
const theirs = await inbox(fin); check('and finance is no longer told either, while the other half still waits to be verified', !theirs.includes(`Second Half ${stamp} was rejected`) && theirs.includes(`Second Half ${stamp}`));
const left = (await hira.get(`${P}/reservations/${half.id}/folio`)).payments.find((p) => p.id === missing); check('the payment itself stays rejected, with its reason', left.status === 'REJECTED' && left.note === 'Entered twice by mistake');
await browser.close();
console.log(fail.length ? `\nFAILED: ${fail.length}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
