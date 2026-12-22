// Browser test: a guest changes their own booking (dates, rooms, cancelling) on their page, and the front desk makes each change in one press.
import { chromium } from 'playwright';
import { session, book, addDays, mainNav, BASE, PASSWORD } from './lib.mjs';

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const seen = (l, ms = 6000) => l.first().waitFor({ timeout: ms }).then(() => true).catch(() => false);
const stamp = Date.now().toString().slice(-6);

const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const bd = (await hira.get(`/v1/properties/${pid}/today`)).businessDate;
const arrival = addDays(bd, 40 + (Number(stamp) % 200));
const b = await book(hira, pid, { name: `Changes ${stamp}`, phone: `0300${stamp}8`, arrival, nights: 2, type: 'DLX' });
const { token } = await hira.get(`/v1/properties/${pid}/reservations/${b.id}/guest-link`);

const guest = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(); guest.setDefaultTimeout(8000);
guest.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await guest.goto(`${BASE}/#/b/${token}`); await guest.locator('.bk-ticket').waitFor();
const change = guest.locator('#bk-change'); const dialog = guest.locator('dialog[open]'); const tile = (k) => change.locator(`[data-change=${k}]`);
/** Prices are written with a space that does not break; plain ones compare more easily. */
const text = async (l) => (await l.innerText()).replace(/\u00a0/g, ' ');
const total = async () => (await text(guest.locator('.bk-money:visible').first())).match(/Total\s+(PKR [\d,.]+)/)?.[1];
const first = await total();
check('one room: dates, one more room and cancelling are offered, taking a room away is not', (await tile('CHANGE_DATES').count()) === 1 && (await tile('ADD_ROOM').count()) === 1 && (await tile('CANCEL_BOOKING').count()) === 1 && (await tile('REMOVE_ROOM').count()) === 0);

// the front desk
const staff = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); staff.setDefaultTimeout(8000);
staff.on('pageerror', (e) => { console.log('PAGEERROR staff', e.message); fail.push('pageerror ' + e.message); });
await staff.goto(BASE); await staff.getByLabel(/Company code/).fill('sunset'); await staff.getByLabel(/^Email/).fill('hira@sunset.local'); await staff.getByLabel(/^Password/).fill(PASSWORD);
await staff.locator('form button.primary').click(); await mainNav(staff).waitFor();
const card = staff.locator('li.card', { hasText: b.confirmationNo });
const openRequests = async () => { await staff.evaluate(() => { window.location.hash = '/today'; }); await staff.waitForTimeout(200); await staff.evaluate(() => { window.location.hash = '/reservations?tab=requests'; }); return seen(card); };
/** The guest's page asks again when it is looked at. */
const look = () => guest.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

// ── other dates ──
await tile('CHANGE_DATES').click();
check('nothing can be sent before the dates are different', await dialog.getByRole('button', { name: 'See the new price' }).isDisabled());
await dialog.getByLabel('Check-out').fill(addDays(arrival, 3));
await dialog.getByRole('button', { name: 'See the new price' }).click(); await dialog.locator('.bk-figures').waitFor();
const quoted = await text(dialog.locator('.bk-compare tr', { hasText: 'Total' }).locator('td').last());
check('the new price is shown next to the old one', !!first && (await text(dialog.locator('.bk-compare'))).includes(first) && quoted !== first);
await dialog.getByLabel(/note for the front desk/i).fill('Our flight moved');
await dialog.getByRole('button', { name: 'Send to the front desk' }).click();
check('it waits for the front desk, and the booking has not moved', await seen(change.locator('.bk-waiting')) && (await total()) === first);
check('no second change can be sent meanwhile', (await tile('ADD_ROOM').count()) === 0);
await staff.evaluate(() => { window.location.hash = '/inbox'; });
const alert = staff.locator('.qrow', { hasText: `Changes ${stamp} asks to change the dates` });
await staff.getByRole('button', { name: 'Refresh' }).first().click();
check('the front desk is told', await seen(alert));
await alert.first().click().catch(() => undefined);
check('the alert opens the change with its price', await seen(card) && (await text(card)).includes(quoted) && (await card.innerText()).includes('Our flight moved'));
await card.getByRole('button', { name: 'Not possible' }).click();
check('declining needs a reason', await seen(card.getByText(/Write the reason first/)) && (await card.count()) === 1);
await card.getByRole('button', { name: 'Change the dates' }).click();
check('one press makes the change', await seen(staff.getByText(`${b.confirmationNo}: the dates are changed`)));
await look();
check('the guest’s page shows the new total', await guest.waitForFunction((q) => document.querySelector('.bk-money')?.textContent.replace(/\s+/g, '').includes(q.replace(/\s+/g, '')), quoted, { timeout: 10_000 }).then(() => true).catch(() => false) && await seen(change.getByText('Booking changed')));

// ── one more room ──
await tile('ADD_ROOM').click(); await dialog.locator('button.primary').first().click();
await dialog.locator('.bk-offers button').first().click(); await dialog.locator('.bk-figures').waitFor();
await dialog.getByRole('button', { name: 'Send to the front desk' }).click(); await change.locator('.bk-waiting').waitFor();
await openRequests(); await card.getByRole('button', { name: 'Add the room' }).click();
check('the front desk adds the room', await seen(staff.getByText(`${b.confirmationNo}: the room is added`)));
await look();
check('the guest sees Room 1 and Room 2', await seen(guest.locator('.bk-room', { hasText: 'Room 2' })) && (await guest.locator('.bk-room').count()) === 2 && (await guest.locator('.bk-room').first().innerText()).includes('Room 1'));

// ── one room fewer: asked, taken back, asked again, declined ──
await tile('REMOVE_ROOM').click(); await dialog.locator('input[type=radio]').nth(1).check(); await dialog.locator('.bk-figures').waitFor();
await dialog.getByRole('button', { name: 'Send to the front desk' }).click(); await change.locator('.bk-waiting').waitFor();
await change.getByRole('button', { name: /Take .*back/i }).click();
check('a guest can take a request back', await seen(tile('REMOVE_ROOM')));
await tile('REMOVE_ROOM').click(); await dialog.locator('input[type=radio]').nth(1).check(); await dialog.locator('.bk-figures').waitFor();
await dialog.getByRole('button', { name: 'Send to the front desk' }).click(); await change.locator('.bk-waiting').waitFor();
await openRequests(); await card.getByLabel('Reply to the guest').fill('Please call us first'); await card.getByRole('button', { name: 'Not possible' }).click(); await card.waitFor({ state: 'detached' });
await look();
check('the guest reads why it was declined, and keeps both rooms', await seen(change.getByText('Please call us first')) && (await guest.locator('.bk-room').count()) === 2);

// ── cancelling ──
await tile('CANCEL_BOOKING').click(); await dialog.locator('.bk-figures').waitFor();
check('the fee is shown before anything is sent', (await dialog.locator('.bk-figures').innerText()).includes('Cancellation fee') && await dialog.getByRole('button', { name: 'Ask to cancel' }).isDisabled());
await dialog.getByLabel(/Why are you cancelling/).selectOption('PLANS_CHANGED'); await dialog.getByRole('button', { name: 'Ask to cancel' }).click(); await change.locator('.bk-waiting').waitFor();
await openRequests(); await card.getByRole('button', { name: 'Cancel the booking' }).click();
check('the front desk is asked once more before a booking is cancelled', await seen(card.getByText(/This cancels every room/)));
await card.locator('.inlineconfirm button.danger').click();
check('the booking is cancelled', await seen(staff.getByText(`${b.confirmationNo} is cancelled`)) && (await hira.get(`/v1/properties/${pid}/reservations/${b.id}`)).status === 'CANCELLED');
await look();
check('the guest’s page says so, and offers no more changes', await seen(guest.getByText(/booking (is|was) cancelled|cancelled/i)) && await guest.waitForFunction(() => !document.querySelector('[data-change]'), null, { timeout: 10_000 }).then(() => true).catch(() => false));
check('no sideways scroll on a phone', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); }
console.log('\nALL PASSED');
