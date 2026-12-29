// Browser test: a hotel's own address for its booking page (docs/booking-page.md, "Each hotel's own address"), behind the live system's web server
// config (deploy/Caddyfile). The owner names book.creek.test on the booking page screen and is shown the two DNS records; DNS cannot be faked here,
// so the test marks the address in use as the check would. Then a guest on a phone opens the hotel's name: the page of all branches goes on to
// the only one open, at its short address, and a whole booking is made there. A link to the old address goes on to the new one; the staff app,
// its sign-in and other businesses' pages are not on that name. Last, the manager's screen shows the address in use, and it is removed again.
// Run by scripts/e2e-booking.sh after bookingpage.mjs (Creek's page is on). Needs DATABASE_URL_ADMIN, and HOTEL_URL: the name as the browser
// opens it (http://book.creek.test:3001), which Chromium is told to find at this machine.
import { chromium, devices } from 'playwright';
import { execFileSync } from 'node:child_process';
import { session, addDays, BASE, BOOK, PASSWORD } from './lib.mjs';

const HOTEL = (process.env.HOTEL_URL ?? 'http://book.creek.test:3001').replace(/\/$/, '');
const NAME = new URL(HOTEL).hostname;
const shots = process.argv[2] ?? process.env.SHOTS ?? '.';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox', `--host-resolver-rules=MAP ${NAME} 127.0.0.1`] });
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const refused = []; const watch = (page) => page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) refused.push(m.text().slice(0, 200)); });
// what the web server answers for a name and an address, without the browser (fetch cannot set Host: curl sends it to this machine)
const ask = (url, method = 'GET') => execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code} %{redirect_url}', '-X', method, '--resolve', `${NAME}:${new URL(HOTEL).port || 80}:127.0.0.1`, url], { encoding: 'utf8' }).trim();

// ── the owner names the address, and is shown the records to add ──
const owner = await session('owner@sunset.local');
psql("UPDATE user_session s SET mfa_verified_at = now() FROM staff_user u WHERE u.id = s.user_id AND u.email = 'owner@sunset.local' AND s.revoked_at IS NULL");
const named = await owner.put('/v1/booking-page-address', { host: NAME.toUpperCase() });
check('the owner names the address, and is given a CNAME to the page and a TXT proof', named.address.host === NAME && named.address.status === 'PENDING'
  && named.address.records[0].type === 'CNAME' && named.address.records[0].value === new URL(BOOK).hostname
  && named.address.records[1].name === `_stay360.${NAME}` && /^stay360-verify=[a-z2-7]{32}$/.test(named.address.records[1].value));
check('until its records are found, the name is not the page', ask(`${HOTEL}/`).startsWith('404'));

/** The owner signed in to the staff app, at Creek's booking page screen; the card for the business's own address. */
async function ownCard(ctx) {
  const page = await ctx.newPage();
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor({ timeout: 30_000 });
  const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.code === 'CREEK').id;
  await page.evaluate((id) => { localStorage.setItem('hos.property', id); localStorage.setItem('hos.locale', 'en'); window.location.hash = '/admin?tab=bookingpage'; }, pid); await page.reload();
  const card = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Your own address' }) });
  await card.waitFor({ timeout: 30_000 }); await card.scrollIntoViewIfNeeded();
  return { page, card };
}
const staff = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const desk = await ownCard(staff);
{
  const { card } = desk;
  check('the manager’s screen shows both records to add, each with a button to copy its value', await card.getByText('Waiting for its records', { exact: true }).isVisible()
    && await card.getByRole('cell', { name: named.address.records[1].value }).isVisible() && (await card.getByRole('button', { name: 'Copy' }).count()) === 2);
  await card.screenshot({ path: `${shots}/hotel-address-0-records.png` });
}

// DNS cannot be faked for the API from here: mark it as the check does once it finds both records; naming it again forgets what was looked up
psql(`UPDATE booking_domain SET status = 'LIVE', live_since = now(), checked_at = now() WHERE host = '${NAME}'`);
await owner.put('/v1/booking-page-address', { host: NAME });

// ── a guest on a phone, at the hotel's own name ──
{
  const ctx = await browser.newContext({ ...devices['Pixel 5'] }); const page = await ctx.newPage(); watch(page);
  await page.goto(`${HOTEL}/?lang=en`);
  await page.getByRole('heading', { level: 1, name: /Creek/ }).waitFor({ timeout: 60_000 });
  check('the hotel’s own name opens its page; with one branch open it goes straight to that branch, at a short address', page.url() === `${HOTEL}/creek?lang=en`, page.url());
  const first = (await (await fetch(`${BOOK}/v1/public/sunset/creek`)).json()).booking.firstDate;
  await page.getByLabel('Check-in date').fill(addDays(first, 50)); await page.getByLabel('Check-out date').fill(addDays(first, 52));
  await page.getByRole('button', { name: 'See rooms and prices' }).click();
  await page.getByRole('heading', { name: /^Rooms for/ }).waitFor({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Book this' }).first().click();
  await page.getByRole('heading', { name: 'Your details' }).waitFor({ timeout: 60_000 });
  await page.getByLabel(/^Full name/).fill('Zara Own-Address'); await page.getByLabel(/^Mobile number/).fill('0321 5550188'); await page.getByLabel(/^Email/).fill('zara.own@example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: 'Check and confirm' }).waitFor({ timeout: 60_000 });
  await page.getByRole('radio', { name: /^Pay at the hotel/ }).check();
  await page.getByRole('button', { name: /^Confirm booking/ }).click();
  await page.getByRole('heading', { name: /Your booking is confirmed/ }).waitFor({ timeout: 60_000 });
  check('a whole booking is made on the hotel’s own name', psql("SELECT count(*) FROM reservation r JOIN guest g ON g.id = r.guest_id WHERE g.full_name = 'Zara Own-Address'") === '1');
  await page.screenshot({ path: `${shots}/hotel-address-1-booked.png` });

  await page.goto(`${BOOK}/book/sunset/creek?lang=ur`);
  await page.getByRole('heading', { level: 1, name: /Creek/ }).waitFor({ timeout: 60_000 });
  check('a link to the old address goes on to the hotel’s own, with what it carried', page.url() === `${HOTEL}/creek?lang=ur`, page.url());
  await ctx.close();
}

// ── that name is the hotel's page and nothing else ──
check('the page of all branches is at /, the branch at /creek, the link that stops offers at /stop-offers', ask(`${HOTEL}/`).startsWith('200') && ask(`${HOTEL}/creek`).startsWith('200') && ask(`${HOTEL}/stop-offers?t=x`).startsWith('200'));
check('a /book/ address there goes on to the short one', ask(`${HOTEL}/book/sunset/creek`) === `308 ${HOTEL}/creek`);
check('no staff app, no sign-in, no staff route there', ask(`${HOTEL}/index.html`).startsWith('404') && ask(`${HOTEL}/v1/auth/login`, 'POST').startsWith('404') && ask(`${HOTEL}/v1/me`).startsWith('404') && ask(`${HOTEL}/.well-known/oauth-authorization-server`).startsWith('404'));
check('another business’s page is not there', ask(`${HOTEL}/book/other/branch`).startsWith('404') && ask(`${HOTEL}/v1/public/other/branch`).startsWith('404'));
check('behind the real web server the page broke none of its own security rules', refused.length === 0, refused.slice(0, 3).join(' | '));

// ── the manager's screen ──
{
  const { page, card } = desk;
  await page.reload(); await card.getByText('In use', { exact: true }).waitFor({ timeout: 30_000 }); await card.scrollIntoViewIfNeeded();
  check('the manager sees the address in use, and guests’ links lead there', await card.getByText('In use', { exact: true }).isVisible() && (await page.getByRole('link', { name: `${HOTEL}/creek` }).count()) === 1);
  await card.screenshot({ path: `${shots}/hotel-address-2-manager.png` });
  await staff.close();
}

await owner.del('/v1/booking-page-address');
check('once removed, the name is not the page again', ask(`${HOTEL}/`).startsWith('404') && ask(`${BOOK}/book/sunset/creek`).startsWith('200'));

await browser.close();
if (fail.length) { console.error(`\n${fail.length} failed: ${fail.join(', ')}`); process.exit(1); }
console.log('\nall passed');
