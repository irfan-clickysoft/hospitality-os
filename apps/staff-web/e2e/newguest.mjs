// Browser test, US review step 1: a guest made from Guests with no booking, two people who share a phone, and going on to a booking and to check-in.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS; const tag = String(Date.now()).slice(-7); const phone = `0305-${tag}`;
const hira = await session('hira@sunset.local');
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage(); page.setDefaultTimeout(15_000);
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
const shot = (n) => (shots ? page.screenshot({ path: `${shots}/newguest-${n}.png` }) : null);
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill('hira@sunset.local'); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);
const panel = page.getByRole('dialog');
const find = async (text) => { await go('/guests'); await page.getByRole('button', { name: 'New guest' }).click(); await panel.getByRole('searchbox').fill(text); };
// made-up names, new on every run: the search also finds names that are only close
const word = () => Array.from({ length: 9 }, () => 'bcdfghjklmnpqrstvwxz'[Math.floor(Math.random() * 20)]).join(''); const first = `${word()} ${word()}`, second = `${word()} ${word()}`;

await find(first);
await panel.getByText('Nobody on file matches.').waitFor(); await shot('1-find');
await panel.getByRole('button', { name: 'Add a new guest' }).click();
check('the name searched for is filled in', (await panel.getByLabel(/Full name/).inputValue()) === first);
await panel.getByRole('button', { name: 'Save guest' }).click();
check('a phone or an e-mail is asked for', await panel.locator('.field.has-error').getByText(/Give a phone number or an e-mail/).isVisible());
await panel.getByLabel('Guest phone').fill(phone);
await panel.getByText('Address, company and preferences').click();
await panel.getByLabel('Street address').fill('12 Clifton Road'); await panel.getByLabel('City').fill('Karachi'); await panel.getByLabel('High floor').check(); await shot('2-form');
await panel.getByRole('button', { name: 'Save guest' }).click();
await panel.getByText(`${first} is saved`).waitFor(); await shot('3-saved');
const a = (await hira.get(`/v1/guests/search?q=${encodeURIComponent(first)}`)).items.find((g) => g.fullName === first);
check('the address is saved', a?.address?.city === 'Karachi');
check('the preference is saved', (await hira.get(`/v1/guests/${a.id}/profile`)).preferences.some((p) => p.code === 'HIGH_FLOOR'));

await find(phone);
await panel.getByRole('button', { name: new RegExp(first) }).waitFor(); check('a phone number finds who has it', true);
await panel.getByRole('button', { name: 'Add a new guest' }).click();
await panel.getByLabel(/Full name/).fill(second); await panel.getByRole('button', { name: 'Save guest' }).click();
await panel.getByText('This phone or e-mail is already on file').waitFor(); await shot('4-shared');
check('nothing is saved before the desk says it is someone else', !(await hira.get(`/v1/guests/search?q=${encodeURIComponent(second)}`)).items.some((g) => g.fullName === second));
await panel.getByRole('button', { name: /A different person/ }).click(); await panel.getByText(`${second} is saved`).waitFor();
const dups = (await hira.get('/v1/guest-duplicates')).items.filter((x) => [x.a.fullName, x.b.fullName].includes(second));
check('sharing a phone does not make them a possible duplicate', dups.length === 0);

await panel.getByRole('button', { name: 'Check in now' }).click();
const sheet = page.getByRole('dialog', { name: /Walk-in/i }); await sheet.getByText(second).first().waitFor(); check('check-in starts with this guest', true); await shot('5-walkin');
await go('/today'); await go(`/reservations?tab=bookings&new=1&guest=${a.id}`);
const book = page.getByRole('dialog'); await book.getByRole('button', { name: 'Check availability' }).click();
await book.locator('button[aria-label="One room more"]:enabled').first().click(); await book.locator('.card.inner.row.between button.primary').click();
await book.getByRole('button', { name: `Book for ${first}` }).waitFor(); check('a booking is offered for this guest', true); await shot('6-booking');
await book.getByRole('button', { name: `Book for ${first}` }).click(); await book.getByText(first).first().waitFor();
await browser.close();
if (fail.length) { console.log(`\n${fail.length} failed`); process.exit(1); } console.log('\nall passed');
