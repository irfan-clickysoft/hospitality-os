// Browser test: a branch's public booking page (docs/booking-page.md, step 4). A guest on a phone, on a slow 3G line, finds a room, holds it, gives their details,
// chooses bank transfer and books; the booking number and the account in full are shown, and their own booking page opens with the account too.
// Then the same in Urdu (right to left) paying at the hotel; a reload while the room is held; giving the room back; a hold that runs out; an address with no page.
// Then (step 5) the emails, and (step 6) the hotel's side: the manager's screen, the preview inside the staff app, the test booking that keeps nothing,
// the card printed for reception, the web bookings in the inbox and Selling online in the Setup check.
// The accessibility check (axe-core, WCAG 2.2 AA) runs at every step in English (light and dark) and Urdu.
// Run against the API (`pnpm --filter @hos/api dev`) and `pnpm build && pnpm preview` after scripts/reset-dev.sh. Needs DATABASE_URL_ADMIN: it stands in for the accountant's second factor.
import { chromium, devices } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { session, addDays, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2] ?? process.env.SHOTS ?? '.';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const audit = async (page, name) => {
  // evaluated through the debugging channel, which the page's Content-Security-Policy does not cover (a script tag would be refused behind the real web server)
  await page.waitForTimeout(300); if (!(await page.evaluate(() => 'axe' in window))) await page.evaluate(AXE);
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessibility · ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(', ')}`).join('; '));
  for (const v of r.violations.filter((x) => !bad.includes(x))) console.log(`     minor: ${v.id} (${v.impact}) ×${v.nodes.length}`);
};

// ── the branch: Creek, with an account for guests' transfers and its page ON ──
const owner = await session('owner@sunset.local'); const accountant = await session('accountant@sunset.local');
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.code === 'CREEK').id;
psql("UPDATE user_session s SET mfa_verified_at = now() FROM staff_user u WHERE u.id = s.user_id AND u.email = 'accountant@sunset.local' AND s.revoked_at IS NULL");
const IBAN = 'PK71MEZN0001010102345678';
let account = (await accountant.get('/v1/payment-accounts')).items?.find((a) => a.name === 'Meezan — guests');
if (!account) account = await accountant.post('/v1/payment-accounts', { kind: 'BANK', name: 'Meezan — guests', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', iban: IBAN, ownerType: 'COMPANY' });
await accountant.put(`/v1/properties/${pid}/booking-page/transfer-account`, { paymentAccountId: account.id });
const settings = await owner.get(`/v1/properties/${pid}/booking-page`);
await owner.put(`/v1/properties/${pid}/booking-page`, { state: 'ON', version: settings.version, welcome: 'A quiet guest house by the sea, ten minutes from the airport.', welcomeUr: 'سمندر کے قریب ایک پُرسکون گیسٹ ہاؤس، ایئرپورٹ سے دس منٹ۔', directBenefit: 'Free late check-out until 2 pm', directBenefitUr: 'دوپہر 2 بجے تک مفت لیٹ چیک آؤٹ' });
const ramna = (await owner.get('/v1/me/properties')).items.find((p) => p.code === 'RAMNA').id;
const r0 = await owner.get(`/v1/properties/${ramna}/booking-page`); if (r0.state !== 'OFF') await owner.put(`/v1/properties/${ramna}/booking-page`, { state: 'OFF', version: r0.version });
// a photo for each of Creek's rooms (the demo has none), taken away again at the end
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const photos = [];
for (const type of (await owner.get(`/v1/properties/${pid}/room-types`)).items) {
  const fd = new FormData(); fd.append('file', new Blob([PNG], { type: 'image/png' }), 'room.png');
  photos.push(`/v1/properties/${pid}/room-types/${type.id}/media/${(await owner.upload(`/v1/properties/${pid}/room-types/${type.id}/media`, fd)).id}`);
}
const URL = `${BASE}/book/sunset/creek`;
const first = (await (await fetch(`${BASE}/v1/public/sunset/creek`)).json()).booking.firstDate;
const latest = () => psql('SELECT status FROM booking_hold ORDER BY created_at DESC LIMIT 1');
// behind deploy/Caddyfile the page runs under the real Content-Security-Policy: anything it refuses is a fault
const refused = []; const watch = (page) => page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) refused.push(m.text().slice(0, 200)); });

/** Goes from the search to the details: dates, search, the first room. */
async function toDetails(page, { arrival, nights = 2, lang = 'en' }) {
  const L = lang === 'ur' ? { a: 'آمد کی تاریخ', d: 'روانگی کی تاریخ', s: 'کمرے اور قیمتیں دیکھیں', r: /کے لیے کمرے/, b: 'یہ بُک کریں', h: 'آپ کی تفصیلات' } : { a: 'Check-in date', d: 'Check-out date', s: 'See rooms and prices', r: /^Rooms for/, b: 'Book this', h: 'Your details' };
  await page.getByLabel(L.a).fill(arrival); await page.getByLabel(L.d).fill(addDays(arrival, nights));
  await page.getByRole('button', { name: L.s }).click();
  await page.getByRole('heading', { name: L.r }).waitFor({ timeout: 60_000 });
  return { L, book: async () => { await page.getByRole('button', { name: L.b }).first().click(); await page.getByRole('heading', { name: L.h }).waitFor({ timeout: 60_000 }); } };
}

// ── 1. a phone on a slow 3G line books with a bank transfer, in English ──
{
  const ctx = await browser.newContext({ ...devices['Pixel 5'] }); const page = await ctx.newPage(); watch(page);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  // Chrome's own "Slow 3G": 2 s round trips, 400 kbit/s each way; and a phone's slower processor
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 2000, downloadThroughput: 50_000, uploadThroughput: 50_000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  let bytes = 0; cdp.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength; });       // what really crossed the line, headers included
  const t0 = Date.now();
  await page.goto(URL, { waitUntil: 'commit' });
  await page.getByRole('heading', { level: 1, name: /Creek/ }).waitFor({ timeout: 60_000 });
  const firstPaint = Date.now() - t0;
  await page.getByRole('button', { name: 'See rooms and prices' }).waitFor();
  const ready = Date.now() - t0;
  check(`slow 3G: the branch and its search show in ${(ready / 1000).toFixed(1)} s (under 15 s)`, ready < 15_000);
  check('the welcome and the benefit for booking here show', await page.getByText('A quiet guest house by the sea').isVisible() && await page.getByText(/Booking here: Free late check-out/).isVisible());
  check('the hotel’s times, rules and contacts are on the page', await page.getByText('Check-in', { exact: true }).isVisible() && await page.getByRole('heading', { name: 'About the hotel' }).isVisible());
  await audit(page, 'English · the branch');
  const { book } = await toDetails(page, { arrival: addDays(first, 10) });
  const pic = page.locator('.bp-room img').first(); await pic.scrollIntoViewIfNeeded();
  // decode() settles once the picture has arrived and is good (naturalWidth will not do: with srcset widths it is scaled, and the 1-pixel test picture rounds to 0)
  const shown = await pic.evaluate((i) => Promise.race([i.decode().then(() => true, () => false), new Promise((ok) => setTimeout(() => ok(false), 30_000))]));
  check('each room shows its photo, described for people who cannot see it', /^Photo of /.test(await pic.getAttribute('alt') ?? '') && shown);
  check('each room shows a total for the stay with tax, and its ways to pay', await page.getByText(/Total for 2 nights, tax included/).first().isVisible() && await page.getByText('Bank transfer').first().isVisible());
  await page.getByText('Cancellation and payment').first().click();
  check('the cancellation rule is shown in words', /cancel/i.test(await page.locator('.bp-offer .bp-policy li').first().textContent()) && await page.locator('.bp-offer .bp-policy li').first().isVisible());
  await page.screenshot({ path: `${shots}/booking-page-1-rooms.png`, fullPage: false });
  await audit(page, 'English · rooms and prices');
  await book();
  const timer = await page.locator('.bp-holdbar strong').textContent();
  check(`the hold shows its time left (${timer})`, /^1[45]:\d\d$/.test(timer ?? ''));
  check('the hold took the room off sale', latest() === 'ACTIVE');
  await audit(page, 'English · details');
  await page.getByRole('button', { name: 'Continue' }).click();
  check('missing details are named at the field, nothing is sent', await page.getByText('Fill this in').first().isVisible() && (await page.locator('[aria-invalid="true"]').count()) >= 3);
  await page.getByLabel(/^Full name/).fill('Ayesha Siddiqui');
  await page.getByLabel(/^Mobile number/).fill('+12 345');
  await page.getByLabel(/^Email/).fill('ayesha.web@example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  check('a mobile number that cannot be right is caught before it is sent', await page.getByText(/Check the mobile number/).isVisible());
  await page.getByLabel(/^Mobile number/).fill('0321 5550147');
  await page.getByLabel(/^Requests/).fill('A quiet room, please.');
  check('the offers box starts unticked', !(await page.getByRole('checkbox', { name: /Send me offers/ }).isChecked()));
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: 'Check and confirm' }).waitFor({ timeout: 60_000 });
  check('the review shows before tax, tax and the total', await page.getByText('Before tax').first().isVisible() && await page.locator('.bp-total').first().isVisible());
  await page.getByRole('radio', { name: /^Bank transfer/ }).check();
  await audit(page, 'English · check and confirm');
  await page.screenshot({ path: `${shots}/booking-page-2-review.png` });
  const total = (await page.locator('.bp-sum .bp-total dd').textContent())?.trim();
  await page.getByRole('button', { name: /^Confirm booking/ }).click();
  await page.getByRole('heading', { name: /Your booking is confirmed|Booked: waiting for your transfer/ }).waitFor({ timeout: 60_000 });
  const took = Date.now() - t0;
  check(`slow 3G: a whole booking took ${(took / 1000).toFixed(0)} s, ${Math.round(bytes / 1024)} kB downloaded (under 90 s)`, took < 90_000, `${took} ms`);
  const no = (await page.locator('.bp-number strong').textContent())?.trim();
  const r = psql(`SELECT status || '|' || source || '|' || (SELECT full_name FROM guest g WHERE g.id = reservation.guest_id) || '|' || coalesce(special_requests, '') FROM reservation WHERE confirmation_no = '${no}'`).split('|');
  check(`booked ${no} for ${total}: from the website, in the guest's name, with the request`, r[1] === 'WEBSITE' && r[2] === 'Ayesha Siddiqui' && r[3] === 'A quiet room, please.', r.join('|'));
  const waiting = r[0] === 'OPTION';
  check(`bank transfer: ${waiting ? 'waits for the transfer (OPTION)' : 'no advance asked, so confirmed at once'}`, waiting ? await page.getByText(/waiting for your transfer/).isVisible() : r[0] === 'CONFIRMED');
  if (waiting) {
    check('the account is shown in full with the number to quote', await page.getByText('PK71 MEZN 0001 0101 0234 5678').isVisible() && await page.getByText('0101-0102345678').isVisible() && await page.getByText(new RegExp(`Write the booking number ${no}`)).isVisible());
  }
  check('the hold is closed as booked', latest() === 'CONVERTED');
  await audit(page, 'English · booked');
  await page.screenshot({ path: `${shots}/booking-page-3-booked.png`, fullPage: true });
  // a reload shows the same booking, not a new search
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.reload(); await page.getByRole('heading', { name: /Your booking is confirmed|Booked: waiting/ }).waitFor();
  check('after a reload the booking is still shown', (await page.locator('.bp-number strong').textContent())?.trim() === no);
  // on to the guest's own booking page, which now shows the account in full too
  await page.getByRole('link', { name: /Open your booking page/ }).click();
  await page.locator('.bk').waitFor({ timeout: 60_000 }); await page.waitForTimeout(800);
  check('the guest’s own booking page opens with the same booking', (await page.locator('#gb-ref').textContent())?.trim() === no);
  check('…and shows the account for the transfer in full', await page.getByRole('heading', { name: 'Pay by bank transfer' }).isVisible() && await page.getByText('PK71 MEZN 0001 0101 0234 5678').isVisible());
  await page.getByRole('heading', { name: 'Pay by bank transfer' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/booking-page-4-guest-page.png` });
  await audit(page, 'English · the guest’s own page with the transfer account');
  await ctx.close();
}

// ── 2. in Urdu, right to left, dark, paying at the hotel; a reload keeps the hold ──
{
  const ctx = await browser.newContext({ ...devices['Pixel 5'], colorScheme: 'dark' }); const page = await ctx.newPage(); watch(page);
  await page.goto(URL); await page.getByRole('heading', { level: 1 }).waitFor();
  await audit(page, 'English dark · the branch');
  await page.getByRole('button', { name: 'Switch to Urdu' }).click();
  check('Urdu turns the page right to left', await page.evaluate(() => document.documentElement.dir === 'rtl' && document.documentElement.lang === 'ur'));
  check('Urdu words, and the hotel’s own welcome in Urdu', await page.getByRole('button', { name: 'کمرے اور قیمتیں دیکھیں' }).isVisible() && await page.getByText('سمندر کے قریب').isVisible());
  await audit(page, 'Urdu dark · the branch');
  const { book } = await toDetails(page, { arrival: addDays(first, 20), lang: 'ur' });
  await audit(page, 'Urdu dark · rooms and prices');
  await book();
  await page.getByLabel(/^پورا نام/).fill('بلال احمد');
  await page.reload(); await page.getByRole('heading', { name: 'آپ کی تفصیلات' }).waitFor();
  check('a reload keeps the room held, in Urdu', latest() === 'ACTIVE' && await page.locator('.bp-holdbar').isVisible());
  await page.getByLabel(/^پورا نام/).fill('Bilal Ahmed');
  await page.getByLabel(/^موبائل نمبر/).fill('03005550148');
  await page.getByLabel(/^ای میل/).fill('bilal.web@example.com');
  await page.locator('.bp-offers input[type="checkbox"]').check();                                  // yes to offers: the emails must then show the way out
  await audit(page, 'Urdu dark · details');
  await page.getByRole('button', { name: 'آگے' }).click();
  await page.getByRole('heading', { name: 'دیکھیں اور تصدیق کریں' }).waitFor({ timeout: 30_000 });
  await page.getByRole('radio', { name: /^ہوٹل پر ادائیگی/ }).check();
  await audit(page, 'Urdu dark · check and confirm');
  await page.screenshot({ path: `${shots}/booking-page-5-urdu-review.png` });
  await page.getByRole('button', { name: /^بُکنگ کی تصدیق کریں/ }).click();
  await page.getByRole('heading', { name: /آپ کی بُکنگ کی تصدیق ہو گئی|بُک ہو گیا/ }).waitFor({ timeout: 30_000 });
  const no = (await page.locator('.bp-number strong').textContent())?.trim();
  check(`paying at the hotel books ${no} confirmed`, psql(`SELECT status FROM reservation WHERE confirmation_no = '${no}'`) === 'CONFIRMED');
  await audit(page, 'Urdu dark · booked');
  await page.screenshot({ path: `${shots}/booking-page-6-urdu-booked.png`, fullPage: true });
  await ctx.close();
}

// ── 3. giving the room back, a hold that runs out, and an address with no page ──
{
  const ctx = await browser.newContext({ ...devices['Pixel 5'] }); const page = await ctx.newPage(); watch(page);
  await page.route('**/*', (r) => (r.request().resourceType() === 'image' ? r.abort() : r.continue()));          // a phone with pictures turned off
  await page.goto(`${URL}?lang=en`); await page.getByRole('heading', { level: 1 }).waitFor();
  let { book } = await toDetails(page, { arrival: addDays(first, 30) });
  check('with pictures off, every room still has its name, price and button', (await page.locator('.bp-room h3').count()) > 0 && (await page.locator('.bp-room h3').count()) === (await page.locator('.bp-room').filter({ has: page.getByRole('button', { name: 'Book this' }) }).count()) && await page.locator('.bp-offer .bp-price strong').first().isVisible());
  await book();
  await page.getByRole('button', { name: 'Choose another room' }).click();
  await page.getByRole('heading', { name: /^Rooms for/ }).waitFor();
  check('choosing another room gives the room back at once', latest() === 'RELEASED');
  ({ book } = await toDetails(page, { arrival: addDays(first, 40) }));
  await book();
  psql("UPDATE booking_hold SET expires_at = now() - interval '1 second' WHERE id = (SELECT id FROM booking_hold ORDER BY created_at DESC LIMIT 1)");
  await page.getByLabel(/^Full name/).fill('Late Guest'); await page.getByLabel(/^Mobile number/).fill('03005550149'); await page.getByLabel(/^Email/).fill('late@example.com');
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('heading', { name: /Your hold has ended/ }).waitFor({ timeout: 20_000 });
  check('a hold that ran out says so, and nothing is booked', psql("SELECT count(*) FROM reservation r JOIN guest g ON g.id = r.guest_id WHERE g.full_name = 'Late Guest'") === '0');
  await audit(page, 'English · hold ended');
  await page.getByRole('button', { name: 'Search again' }).click();
  await page.getByRole('heading', { name: /^Rooms for/ }).waitFor();
  check('one press searches again with the same dates', await page.getByLabel('Check-in date').inputValue() === addDays(first, 40));
  await page.goto(`${BASE}/book/sunset/ramna`); await page.getByText(/There is no booking page at this address/).waitFor();
  check('a branch whose page is OFF looks like no page at all', true);
  await page.goto(`${BASE}/book/nobody/nowhere`); await page.getByText(/There is no booking page at this address/).waitFor();
  check('an unknown address says the same', true);
  await audit(page, 'English · no page');
  await ctx.close();
}

// ── 4. the emails (step 5): read from the API's local mail file, as the test system sends no email ──
if (process.env.MAIL_DEV_OUTBOX) {
  const mails = () => { try { return readFileSync(process.env.MAIL_DEV_OUTBOX, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const waitFor = async (to) => { for (let i = 0; i < 60; i++) { const m = mails().find((x) => x.to === to); if (m) return m; await new Promise((r) => setTimeout(r, 1000)); } return null; };
  const en = await waitFor('ayesha.web@example.com'); const ur = await waitFor('bilal.web@example.com');
  check('the English guest got the booking email', !!en, 'nothing in the mail file after 60 s');
  check('the Urdu guest got theirs in Urdu', !!ur && /بُکنگ|بُک ہو گیا/.test(ur.subject) && ur.html?.includes('dir="rtl"'), ur?.subject);
  if (en) check('…with the account in full and the booking number as the reference', !/waiting for your transfer/.test(en.subject) || (en.text.includes('Account number: 0101-0102345678') && en.text.includes('IBAN: PK71 MEZN 0001 0101 0234 5678')), en.text.slice(0, 400));
  if (en) check('…and, with no yes to offers, says none will come', /You did not ask for offers/.test(en.text));
  const ctx = await browser.newContext({ ...devices['Pixel 5'] }); const page = await ctx.newPage(); watch(page);
  for (const [m, name] of [[en, 'email-en'], [ur, 'email-ur']]) {
    if (!m?.html) continue;
    await page.setContent(m.html); await page.screenshot({ path: `${shots}/booking-page-${name}.png`, fullPage: true });
    await audit(page, `the ${name === 'email-en' ? 'English' : 'Urdu'} email`);
  }
  const link = ur && /(https?:\/\/\S+\/book\/stop-offers\?t=\S+)/.exec(ur.text)?.[1];
  check('the Urdu guest, who said yes to offers, has a link to stop them', !!link, ur?.text.slice(-400));
  if (link) {
    const u = new globalThis.URL(link);
    await page.goto(`${BASE}${u.pathname}${u.search}`); await page.getByRole('heading', { name: 'Stop offers' }).waitFor({ timeout: 30_000 });
    const yes = () => psql("SELECT count(*) FROM guest_consent c JOIN guest g ON g.id = c.guest_id WHERE g.email = 'bilal.web@example.com' AND c.kind = 'OFFERS' AND c.withdrawn_at IS NULL");
    check('opening the link stops nothing by itself (a mail program may open links)', yes() === '1');
    await audit(page, 'English · stop offers');
    await page.getByRole('button', { name: 'Stop offers' }).click();
    await page.getByText(/will not send you offers any more/).waitFor({ timeout: 30_000 });
    check('one press stops the offers', yes() === '0');
    await audit(page, 'English · offers stopped');
    await page.screenshot({ path: `${shots}/booking-page-7-offers-stopped.png` });
  }
  await ctx.close();
} else console.log('SKIP the emails: start the API with MAIL_DEV_OUTBOX, MAIL_FROM and PUBLIC_BASE_URL to check them');

// ── 5. at the hotel (step 6): the manager's screen with the address, the QR card and what selling online needs; the page previewed inside the staff app
//    on a phone and a computer under the real security headers; the test booking that keeps nothing; the new web bookings in the inbox; the Setup check ──
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); const page = await ctx.newPage(); watch(page);
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click(); await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor({ timeout: 30_000 });
  await page.evaluate((id) => { localStorage.setItem('hos.property', id); localStorage.setItem('hos.locale', 'en'); window.location.hash = '/admin?tab=bookingpage'; }, pid); await page.reload();
  await page.getByRole('heading', { name: 'Booking page', level: 2 }).waitFor({ timeout: 30_000 });
  check('the manager sees the page’s address in full', (await page.getByRole('link', { name: `${BASE}/book/sunset/creek` }).count()) === 1);
  const qr = page.getByRole('img', { name: /^QR code for/ }); await qr.waitFor({ timeout: 15_000 });
  check('…and its QR code, drawn', ((await qr.locator('path').getAttribute('d')) ?? '').length > 500);
  check('what selling online needs is listed, with the state of each', (await page.getByText('A picture of every room type').count()) === 1 && (await page.getByText('A tax rate in force, so prices show their tax').count()) === 1);
  check('with every email sent, there is no list of emails guests did not get', (await page.getByRole('heading', { name: 'Emails guests did not get' }).count()) === 0);
  // an email a guest did not get: the screen lists it, so someone can tell them another way (taken away again below)
  const NO_ADDRESS = 'The guest gave no usable email address.';
  psql(`INSERT INTO booking_email (tenant_id, property_id, reservation_id, kind, language, status, reason) SELECT tenant_id, property_id, id, 'REMINDER', 'en', 'SKIPPED', '${NO_ADDRESS}' FROM reservation WHERE property_id = '${pid}' AND source = 'WEBSITE' ORDER BY created_at DESC LIMIT 1`);
  const missed = psql(`SELECT confirmation_no FROM reservation WHERE property_id = '${pid}' AND source = 'WEBSITE' ORDER BY created_at DESC LIMIT 1`);
  await page.reload(); await page.getByRole('heading', { name: 'Emails guests did not get' }).waitFor({ timeout: 30_000 });
  const unsent = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Emails guests did not get' }) });
  check('an email a guest did not get is listed, with the booking, which email and why', (await unsent.getByRole('link', { name: missed }).count()) === 1 && (await unsent.getByText('transfer reminder').count()) === 1 && (await unsent.getByText(NO_ADDRESS).count()) === 1, await unsent.innerText());
  await audit(page, 'English · the manager’s booking page screen');
  await page.screenshot({ path: `${shots}/booking-page-8-manager.png`, fullPage: true });
  psql(`DELETE FROM booking_email WHERE property_id = '${pid}' AND kind = 'REMINDER' AND reason = '${NO_ADDRESS}'`);

  // the preview: the page itself inside the staff app, which only works if the server lets this site, and only this site, frame it
  const frame = page.frameLocator('iframe[title^="Preview of the booking page"]');
  await frame.getByText(/^Preview: guests see the page like this/).waitFor({ timeout: 60_000 });
  check('the phone preview shows the page, marked as a preview', (await frame.getByRole('heading', { level: 1 }).count()) === 1);
  await frame.getByLabel('Check-in date').fill(addDays(first, 12)); await frame.getByLabel('Check-out date').fill(addDays(first, 14));
  await frame.getByRole('button', { name: 'See rooms and prices' }).click();
  await frame.getByRole('heading', { name: /^Rooms for/ }).waitFor({ timeout: 60_000 });
  const holdsBefore = psql('SELECT count(*) FROM booking_hold');
  await frame.getByRole('button', { name: 'Book this' }).first().click();
  await frame.getByText(/This is a preview, so nothing can be booked here/).waitFor({ timeout: 15_000 });
  check('in the preview a search works, and choosing a room holds nothing', psql('SELECT count(*) FROM booking_hold') === holdsBefore);
  await page.getByRole('button', { name: 'Computer' }).click();
  const pc = page.locator('iframe[title="Preview of the booking page on a Computer"]'); await pc.waitFor({ timeout: 15_000 });
  await page.frameLocator('iframe[title="Preview of the booking page on a Computer"]').getByRole('heading', { level: 1 }).waitFor({ timeout: 60_000 });
  check('the computer preview is the page at a computer’s width, scaled to fit', (await pc.getAttribute('width')) === '1280' && (await pc.boundingBox()).width < 1280);
  await page.locator('.bp-frame-box').screenshot({ path: `${shots}/booking-page-9-preview-computer.png` });
  const outside = await fetch(`${BASE}/book/sunset/creek`); const inside = await fetch(`${BASE}/today`);
  check('the server lets only this site frame the booking page, and nothing frame the staff app',
    outside.headers.get('x-frame-options') === 'SAMEORIGIN' && /frame-ancestors 'self'/.test(outside.headers.get('content-security-policy') ?? '') && inside.headers.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(inside.headers.get('content-security-policy') ?? ''),
    `${outside.headers.get('x-frame-options')} / ${inside.headers.get('x-frame-options')}`);

  // the test booking: every step, then nothing kept
  const traces = () => psql("SELECT (SELECT count(*) FROM reservation) || '/' || (SELECT count(*) FROM booking_hold) || '/' || (SELECT count(*) FROM outbox_event) || '/' || (SELECT count(*) FROM guest) || '/' || (SELECT count(*) FROM audit_log)");
  const before = traces();
  await page.getByRole('button', { name: 'Make a test booking' }).click();
  await page.getByText('Everything worked, and it has all been undone.').waitFor({ timeout: 60_000 });
  for (const step of ['The page opens', 'A search finds a room', 'The room is held', 'The guest’s details are accepted', 'The booking is made']) check(`the test booking: ${step}`, (await page.getByText(step, { exact: true }).count()) === 1);
  check('…and it kept nothing: no booking, hold, guest, event or audit entry', traces() === before, `${before} → ${traces()}`);
  await audit(page, 'English · the test booking done');
  await page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Test booking' }) }).screenshot({ path: `${shots}/booking-page-10-test-booking.png` });

  // the card for reception, as it prints: the card alone
  await page.evaluate(() => document.body.classList.add('printing-card')); await page.emulateMedia({ media: 'print' });
  check('printing shows the reception card, and nothing else', await page.locator('.qr-print .qr-card').isVisible() && !(await page.locator('#root').isVisible()));
  const pdf = await page.pdf({ path: `${shots}/booking-page-reception-card.pdf`, format: 'A5' });
  const pages = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  check('…on one page', pages === 1, `${pages} pages`);
  await page.emulateMedia({ media: 'screen' }); await page.evaluate(() => document.body.classList.remove('printing-card'));
  check('on screen the print copy stays out of sight', !(await page.locator('.qr-print').isVisible()));
  await page.locator('.qr-card').first().screenshot({ path: `${shots}/booking-page-11-reception-card.png` });

  // the desk's inbox: the web bookings made above wait there until someone has seen them
  await page.evaluate(() => { window.location.hash = '/inbox'; }); await page.getByRole('heading', { name: 'Inbox', level: 1 }).waitFor({ timeout: 30_000 });
  const web = page.locator('li').filter({ hasText: /^New booking from the website/ });
  await web.first().waitFor({ timeout: 30_000 }); const n = await web.count();
  check('each new web booking is in the inbox', n >= 2, `${n} found`);
  await audit(page, 'English · the inbox with web bookings');
  await page.screenshot({ path: `${shots}/booking-page-12-inbox.png` });
  await web.first().getByRole('button', { name: 'Seen' }).click(); await page.waitForTimeout(1500);
  check('…and leaves it once someone has seen it', (await web.count()) === n - 1);

  // the Setup check
  await page.evaluate(() => { window.location.hash = '/admin?tab=readiness'; }); await page.getByRole('heading', { name: 'Setup check' }).waitFor({ timeout: 30_000 });
  await page.getByRole('heading', { name: 'Selling online' }).first().waitFor({ timeout: 30_000 });
  check('the Setup check has Selling online, with the page on', (await page.getByText('Booking page is on').count()) >= 1);
  await audit(page, 'English · Setup check with Selling online');
  await page.locator('.stack').filter({ has: page.getByRole('heading', { name: 'Sunset BnB Creek', level: 3 }) }).last().screenshot({ path: `${shots}/booking-page-13-setup-check.png` });

  // the same screen in Urdu, dark
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => { localStorage.setItem('hos.locale', 'ur'); window.location.hash = '/admin?tab=bookingpage'; }); await page.reload();
  await page.getByRole('heading', { name: 'بکنگ پیج', level: 2 }).waitFor({ timeout: 30_000 });
  await page.getByRole('img', { name: /QR کوڈ/ }).waitFor({ timeout: 15_000 });
  await audit(page, 'Urdu · dark · the manager’s booking page screen');
  await page.screenshot({ path: `${shots}/booking-page-14-manager-ur.png`, fullPage: true });
  await page.evaluate(() => localStorage.setItem('hos.locale', 'en'));
  await ctx.close();
}

for (const url of photos) await owner.del(url);
check('the page broke no Content-Security-Policy rule', !refused.length, refused.join(' | '));
await browser.close();
console.log(fail.length ? `\n${fail.length} failed:\n- ${fail.join('\n- ')}` : '\nall passed');
process.exit(fail.length ? 1 : 0);
