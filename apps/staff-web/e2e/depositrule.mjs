// Browser test: deposits asked for by itself. The manager's rule for a branch (not there before online payment works; booking sites stay off until somebody has read their terms), a guest with an email
// address who is written to, another who waits in the inbox until the desk sends the message on WhatsApp, the reminder, and the wording under Messages. Also a phone, Urdu, dark, and accessibility.
// Run it against the server in apps/api/test/serve-fake-gateway.ts, started with MAIL_FROM=desk@hotel.test and MAIL_DEV_OUTBOX=<a file>, and `pnpm build && pnpm preview`.
// Needs DATABASE_URL_ADMIN: it stands in for the second factor, and for the minutes and hours that pass.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { session, book, setLang, addDays, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2] ?? process.env.SHOTS ?? '.'; const stamp = Date.now().toString().slice(-6);
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const audit = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessible: ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => `${n.target.join(' ')} ${n.failureSummary?.split('\n')[1] ?? ''}`).join(' | ')}`).join('; '));
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`no sideways scrolling: ${name}`, wide <= 1, `${wide}px`);
};
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 })).newPage();
  page.setDefaultTimeout(10_000); page.on('pageerror', (e) => check(`no crash (${email})`, false, e.message));
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor(); return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(500); };
const shot = (page, name) => page.screenshot({ path: `${shots}/${name}.png` });
/** The background job, now. */
const round = async () => { const r = await fetch(`${BASE}/v1/test/online-payments-round`, { method: 'POST' }); if (!r.ok) throw new Error(`the round: ${r.status}. Is this the server from serve-fake-gateway.ts?`); return r.json(); };

// ---- a clean start: no gateway account, no rule
const acc = await session('accountant@sunset.local'), owner = await session('owner@sunset.local'), hira = await session('hira@sunset.local');
const factor = () => psql("UPDATE user_session s SET mfa_verified_at = now() FROM staff_user u WHERE u.id = s.user_id AND u.email = 'accountant@sunset.local' AND s.revoked_at IS NULL");
const closeAll = async () => { factor(); for (const a of (await acc.get('/v1/payment-accounts')).items.filter((x) => x.kind === 'GATEWAY' && x.status === 'ACTIVE')) await acc.post(`/v1/payment-accounts/${a.id}/close`, { version: a.version, reason: 'Browser test' }); };
await closeAll(); const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`; const bd = (await hira.get(`${P}/today`)).businessDate;
psql(`DELETE FROM online_deposit_rule WHERE property_id = '${pid}'`);
const page = await signIn('owner@sunset.local'); const here = `/admin?tab=properties&p=${pid}`; const card = page.getByRole('group', { name: 'Ask for deposits automatically' });
await go(page, here); await page.getByRole('group', { name: 'Early check-in and late checkout fees' }).waitFor(); await page.waitForTimeout(600); check('no such rule where guests cannot pay online', await card.count() === 0);

// ---- the manager's rule
factor(); const gw = (await acc.post('/v1/payment-accounts', { kind: 'GATEWAY', name: `PayFast ${stamp}` })).id; await acc.put(`/v1/payment-accounts/${gw}/gateway`, { environment: 'SANDBOX', merchantId: 'M-1001', securedKey: `key-${stamp}` });
await page.reload(); await card.waitFor(); await card.scrollIntoViewIfNeeded(); const box = (name) => card.getByRole('checkbox', { name }); const saveRule = card.getByRole('button', { name: 'Save the deposit rule' });
check('it is off to begin with', !(await box('Ask guests for an unpaid deposit automatically').isChecked()) && await card.getByText('Which bookings').count() === 0); await shot(page, 'rule-1-off');
await box('Ask guests for an unpaid deposit automatically').check(); check('bookings by phone, WhatsApp and the website are ticked', await box('Phone').isChecked() && await box('WhatsApp').isChecked() && await box('Website').isChecked());
check('booking sites are not', !(await box('Booking.com').isChecked()) && !(await box('Airbnb').isChecked())); await card.scrollIntoViewIfNeeded(); await shot(page, 'rule-2-on'); await audit(page, 'the rule');
await box('Booking.com').check(); check('a booking site needs its terms read first', await saveRule.isDisabled()); await box(/I have read this site/).scrollIntoViewIfNeeded(); await shot(page, 'rule-3-ota'); await box(/I have read this site/).check(); check('then it can be saved', await saveRule.isEnabled()); await box('Booking.com').uncheck();
await card.getByLabel('Remind the guest').selectOption({ label: '4 hours before the time is up' }); await saveRule.click(); await card.getByText('Saved').first().waitFor();
const rule = (await owner.get(`${P}/online-payments/rule`)).rule; check('saved as chosen', rule.active && rule.remindHours === 4 && rule.email && [...rule.sources].sort().join() === 'PHONE,WEBSITE,WHATSAPP', JSON.stringify(rule));
await page.reload(); await card.waitFor(); check('and it stays', await box('Ask guests for an unpaid deposit automatically').isChecked() && (await card.getByLabel('Remind the guest').inputValue()) === '4');
await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(500); await card.getByLabel('Remind the guest').evaluate((e) => e.scrollIntoView({ block: 'center' }));   // always the same place: what is half under a fixed bar counts as too small to tap
await shot(page, 'rule-4-phone'); await audit(page, 'the rule on a phone'); await page.setViewportSize({ width: 1280, height: 1000 });
await setLang(page, 'ur'); const urCard = page.getByRole('group', { name: 'ایڈوانس خود مانگیں' }); await urCard.waitFor(); await urCard.scrollIntoViewIfNeeded(); await shot(page, 'rule-5-ur'); await audit(page, 'the rule in Urdu'); await setLang(page, 'en');

// ---- two bookings come in without their deposit: one guest has an email address, the other only a phone
let nth = 0; const from = addDays(bd, 3 + (Number(stamp) % 80));
const make = async (name, email) => { nth += 1; let why = ''; for (const type of ['EXE', 'DLX', 'STD']) { const b = await book(hira, pid, { name: `${name} ${stamp}`, phone: `031${nth}${stamp}${'EDS'.indexOf(type[0]) + 1}`, arrival: from, nights: 2, type }).catch((e) => { why ||= e.message; return null; }); if (b) { psql(`UPDATE reservation SET deposit_required_minor = 1600000 WHERE id = '${b.id}'`); if (email) psql(`UPDATE guest SET email = '${email}' WHERE id = '${b.guestId}'`); return { ...b, name: `${name} ${stamp}` }; } } throw new Error(`no booking could be made: ${why}`); };
const mail = await make('Sana Khan', `sana${stamp}@guest.test`), wa = await make('Omar Farooq'); const both = `('${mail.id}','${wa.id}')`;
const desk = await signIn('hira@sunset.local'); await go(desk, `/reservations/${wa.id}`); await desk.getByText('Stay360 will ask the guest automatically in a few minutes.').first().waitFor(); check('the desk is told that it need not ask', true); await shot(desk, 'rule-6-soon'); await audit(desk, 'a booking about to be asked');
psql(`UPDATE online_deposit_rule SET sources = (SELECT jsonb_object_agg(key, now() - interval '1 hour') FROM jsonb_each(sources)) WHERE property_id = '${pid}'`); psql(`UPDATE reservation SET created_at = created_at - interval '15 minutes' WHERE id IN ${both}`);
const did = await round(); check('the job says what it did', did.asked >= 2 && did.emailed >= 1, JSON.stringify(did)); const reqOf = async (b) => (await hira.get(`${P}/reservations/${b.id}/online-payments`)).items[0];
check('the guest with an address was written to', (await reqOf(mail)).toldHow === 'EMAIL', JSON.stringify(await reqOf(mail))); const row = desk.locator('.op-row').first();
await go(desk, `/reservations/${mail.id}?tab=bill`); await desk.reload(); await row.waitFor(); check('and the bill says so', await row.getByText('Asked automatically by Stay360').isVisible() && await row.getByText('Emailed to the guest').isVisible() && await row.getByText('Reminder due').isVisible()); await row.scrollIntoViewIfNeeded(); await shot(desk, 'rule-7-emailed'); await audit(desk, 'a guest who was emailed');

// ---- the other one waits for the desk
const line = (what) => desk.getByRole('link', { name: new RegExp(`${what} ${wa.name}`) }).first(); const dialog = desk.getByRole('dialog'); const text = () => dialog.getByRole('textbox', { name: /^Message/ }).inputValue();
await go(desk, '/inbox'); await desk.reload(); await line('Send').waitFor(); await shot(desk, 'rule-8-inbox'); await audit(desk, 'the inbox'); check('nobody is asked to write to the guest who was emailed', await desk.getByText(mail.name).count() === 0);
await line('Send').click(); await row.waitFor(); check('the inbox leads to the bill', desk.url().includes(wa.id) && desk.url().includes('tab=bill'), desk.url()); check('which says the guest does not know yet', await row.getByText('Not sent to the guest yet').isVisible()); await row.scrollIntoViewIfNeeded(); await shot(desk, 'rule-9-not-sent'); await audit(desk, 'a guest who does not know yet');
await desk.context().route(/wa\.me|whatsapp\.com/, (r) => r.fulfill({ contentType: 'text/html', body: 'WhatsApp' })); await row.getByRole('button', { name: /Send the guest the link/ }).click(); await dialog.getByRole('link', { name: /WhatsApp/ }).waitFor(); const { token } = await hira.get(`${P}/reservations/${wa.id}/guest-link`);
check('the message has the amount and the link', (await text()).includes('PKR 16,000') && (await text()).includes(`/#/b/${token}`), await text());
const [tab] = await Promise.all([desk.context().waitForEvent('page'), dialog.getByRole('link', { name: /WhatsApp/ }).click()]); await tab.close(); await dialog.getByText('Noted as sent').waitFor(); check('sending it on WhatsApp is noted', (await reqOf(wa)).toldHow === 'WHATSAPP'); check('the panel stays the message it was', (await text()).includes('PKR 16,000') && !(await text()).includes('has not reached us')); await shot(desk, 'rule-10-sent'); await audit(desk, 'the message, sent');
await dialog.getByRole('button', { name: 'Close', exact: true }).last().click(); await row.getByText(/Sent on WhatsApp by/).waitFor(); await go(desk, '/inbox'); await desk.reload(); await desk.getByRole('heading', { level: 1 }).waitFor(); await desk.waitForTimeout(800); check('it leaves the inbox', await desk.getByText(wa.name).count() === 0);

// ---- hours later: the reminder
psql(`UPDATE online_payment_request SET remind_at = now() - interval '1 minute', told_at = told_at - interval '20 hours', email_tried_at = email_tried_at - interval '20 hours' WHERE reservation_id IN ${both}`); await round(); check('the guest with an address is reminded', (await reqOf(mail)).remindedHow === 'EMAIL');
await desk.reload(); await line('Remind').click(); await row.getByText('Time to remind the guest').waitFor(); await row.scrollIntoViewIfNeeded(); await shot(desk, 'rule-11-remind'); await row.getByRole('button', { name: /Send a reminder/ }).click(); await dialog.getByRole('link', { name: /WhatsApp/ }).waitFor();
check('it reads as a reminder', (await text()).includes('has not reached us yet') && (await text()).includes(`/#/b/${token}`), await text()); await shot(desk, 'rule-12-reminder'); await audit(desk, 'the reminder'); await dialog.getByRole('button', { name: 'I sent it another way' }).click(); await dialog.getByText('Noted as sent').waitFor(); await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
await row.getByText(/Reminded by/).waitFor(); check('and is noted', (await reqOf(wa)).remindedHow === 'OTHER');
await desk.setViewportSize({ width: 390, height: 844 }); await desk.waitForTimeout(400); await row.scrollIntoViewIfNeeded(); await shot(desk, 'rule-13-phone'); await audit(desk, 'the bill on a phone'); await desk.setViewportSize({ width: 1280, height: 1000 });
await desk.emulateMedia({ colorScheme: 'dark' }); await desk.waitForTimeout(400); await row.scrollIntoViewIfNeeded(); await shot(desk, 'rule-14-dark'); await audit(desk, 'the bill in the dark'); await desk.emulateMedia({ colorScheme: 'light' });
await setLang(desk, 'ur'); await go(desk, `/reservations/${wa.id}?tab=bill`); await row.waitFor(); await row.scrollIntoViewIfNeeded(); await shot(desk, 'rule-15-ur'); await audit(desk, 'the bill in Urdu'); await setLang(desk, 'en');

// ---- the booking is cancelled: its request goes too
await hira.post(`${P}/reservations/${wa.id}/cancel`, { reason: 'Changed plans' }); await round(); check('a cancelled booking is no longer asked for', (await reqOf(wa)).status === 'CANCELLED');

// ---- online payment stops working: nobody is asked, and the rule can still be switched off
await closeAll(); await page.reload(); await card.waitFor(); check('the manager is told', await card.getByText('Guests cannot pay online at this branch now').isVisible()); await box('Ask guests for an unpaid deposit automatically').uncheck(); await saveRule.click(); await card.waitFor({ state: 'detached' }); check('switched off, it is gone', true);
await hira.post(`${P}/reservations/${mail.id}/cancel`, { reason: 'Browser test' });

await browser.close(); console.log(fail.length ? `\n${fail.length} failed: ${fail.join('; ')}` : '\nall passed'); process.exit(fail.length ? 1 : 0);
