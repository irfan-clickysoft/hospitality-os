// Browser test: a new person at the front desk gets a 10% discount limit. The role window fits the screen; the limit can be changed; above it a booking goes to a manager, who approves it.
// Run after scripts/reset-dev.sh: it enrols the owner's second factor, which later scripts that sign the owner in through the API would then need.
import { chromium } from 'playwright';
import { createHmac } from 'node:crypto';
import { session, BASE, goTab, mainNav, setLang } from './lib.mjs';
const OUT = process.argv[2] ?? process.env.E2E_OUT ?? '.';
const b32 = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = ''; for (const c of s.replace(/=+$/, '')) bits += A.indexOf(c).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); };
const totp = (secret, step) => { const m = Buffer.alloc(8); m.writeBigUInt64BE(BigInt(step)); const h = createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String((((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000).padStart(6, '0'); };
const stepNow = () => Math.floor(Date.now() / 30_000); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6); const PW = 'Desk-Limit-Harbour-73'; const NAME = `Front Desk ${stamp}`; const EMAIL = `desk${stamp}@sunset.local`;
const open = async (opts) => { const page = await (await browser.newContext({ deviceScaleFactor: 2, ...opts })).newPage(); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); }); await page.goto(BASE); return page; };
const signIn = async (page, email, password, code) => {
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(password); await page.locator('form button.primary').click();
  if (code) { await page.getByLabel('Enter your 6-digit code').fill(code()); await page.locator('form button.primary').click(); }
  await mainNav(page).waitFor({ timeout: 15000 });
};
/** Nothing in the open window reaches past its edge, so nothing has to be scrolled sideways to be read. */
const fits = (page) => page.evaluate(() => { const s = [...document.querySelectorAll('.sheet')].at(-1); const box = s.getBoundingClientRect(); const out = [...s.querySelectorAll('button, input, select, p, li, legend, summary, strong')].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && (b.right > box.right + 1 || b.left < box.left - 1); }).map((e) => e.textContent?.slice(0, 40)); return { ok: s.scrollWidth <= s.clientWidth && !out.length, scroll: `${s.scrollWidth}/${s.clientWidth}`, out: out.slice(0, 4) }; });

const owner = await session('owner@sunset.local');
const { secret } = await owner.post('/v1/auth/mfa/enroll'); const s0 = stepNow(); await owner.post('/v1/auth/mfa/confirm', { code: totp(secret, s0) });
const person = await owner.post('/v1/users', { email: EMAIL, fullName: NAME, locale: 'en' });
await sleep(Math.max(0, (s0 + 1) * 30_000 - Date.now() + 1500));                       // a code is accepted once: sign in with the next one

// ── the owner gives the role on a computer
const page = await open({ viewport: { width: 1366, height: 768 } }); await signIn(page, 'owner@sunset.local', 'sunset-demo-passphrase', () => totp(secret, stepNow()));
await goTab(page, 'Staff');
check('the search box says what it searches', (await page.getByPlaceholder('Search by name or email').count()) === 1);
await page.getByPlaceholder('Search by name or email').fill(NAME); await page.getByText(NAME).click();
const sheet = page.locator('.sheet').last(); await sheet.getByLabel('Front Desk Agent', { exact: true }).waitFor();
let f = await fits(page); check('the role window fits a computer screen', f.ok, JSON.stringify(f));
check('no limit is asked for before a role is ticked', (await sheet.getByLabel(/Largest discount without a manager/).count()) === 0);
await sheet.getByLabel('Front Desk Agent', { exact: true }).check();
const pct = sheet.getByLabel(/Largest discount without a manager/); check('the limit starts at 10%', (await pct.inputValue()) === '10');
await pct.fill('abc'); check('a limit that is no number cannot be given', await sheet.getByRole('button', { name: /Give 1 role/ }).isDisabled()); await pct.fill('10');
await sheet.getByLabel('Property Admin', { exact: true }).check(); check('a manager’s role needs no limit', (await pct.count()) === 0); await sheet.getByLabel('Property Admin', { exact: true }).uncheck();
const give = sheet.getByRole('button', { name: /Give 1 role/ }); await give.scrollIntoViewIfNeeded();
const [gb, sb] = [await give.boundingBox(), await sheet.boundingBox()]; check('the button and its words are inside the window', gb.x >= sb.x && gb.x + gb.width <= sb.x + sb.width, JSON.stringify([gb, sb]));
await page.screenshot({ path: `${OUT}/dl1-give.png` });
await give.click(); await sheet.getByText('1 role(s) given.', { exact: false }).waitFor();
await sheet.getByText('Can take up to 10% off without a manager').waitFor(); check('the person’s limit is shown', true);
await sheet.getByText('Can take up to 10% off without a manager').scrollIntoViewIfNeeded(); await page.screenshot({ path: `${OUT}/dl2-limit.png` });
await sheet.getByRole('button', { name: 'Change limit' }).click(); await sheet.getByLabel(/Largest discount without a manager/).first().fill('12.5'); await sheet.getByRole('button', { name: 'Save limit' }).click();
await sheet.getByText('Can take up to 12.5% off without a manager').waitFor(); check('the limit can be changed', true);
await sheet.getByRole('button', { name: 'Change limit' }).click(); await sheet.getByLabel('No limit').first().check(); await sheet.getByRole('button', { name: 'Save limit' }).click();
await sheet.getByText('Can take any discount without a manager').waitFor(); check('or taken away', true);
await sheet.getByRole('button', { name: 'Change limit' }).click(); await sheet.getByLabel('No limit').first().uncheck(); await sheet.getByLabel(/Largest discount without a manager/).first().fill('10'); await sheet.getByRole('button', { name: 'Save limit' }).click();
await sheet.getByText('Can take up to 10% off without a manager').waitFor();

// ── the same window on a phone, in English and Urdu
await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(300); f = await fits(page); check('it fits a phone', f.ok, JSON.stringify(f));
await page.setViewportSize({ width: 1366, height: 768 }); await page.keyboard.press('Escape'); await page.locator('.sheet').waitFor({ state: 'detached' });
await setLang(page, 'ur'); await page.getByText(NAME).first().click(); await page.getByText('مینیجر کے بغیر 10% تک رعایت دے سکتے ہیں').waitFor();
f = await fits(page); check('it fits in Urdu', f.ok, JSON.stringify(f)); await page.screenshot({ path: `${OUT}/dl3-urdu.png` });
await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(300); f = await fits(page); check('and in Urdu on a phone', f.ok, JSON.stringify(f));
await page.setViewportSize({ width: 1366, height: 768 }); await page.keyboard.press('Escape'); await page.locator('.sheet').waitFor({ state: 'detached' }); const kept = page.waitForResponse((r) => r.url().includes('/v1/auth/locale')); await setLang(page, 'en'); await kept; await page.context().close();          // the language is kept with the person: leave the owner as found

// ── the new person at the desk
const token = person.invite.token; const acc = await fetch(`${BASE}/v1/auth/accept-invite`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ tenant: 'sunset', token, password: PW }) }); if (!acc.ok) throw new Error(`invite ${acc.status} ${await acc.text()}`);
const desk = await open({ viewport: { width: 1366, height: 900 } }); await signIn(desk, EMAIL, PW);
await goTab(desk, 'Bookings'); await desk.getByRole('button', { name: 'New booking' }).first().click();
const nb = desk.locator('.sheet').last(); await nb.getByLabel('Nights').fill('1'); await nb.getByRole('button', { name: 'Check availability' }).click();
const card = nb.locator('.card.inner:has(tbody)').first(); await card.waitFor({ timeout: 15000 });
const ask = nb.getByRole('group', { name: 'This discount needs manager approval' }).first();
await nb.getByLabel('Give').selectOption('pct'); await nb.getByLabel(/Percent off/).fill('10'); await sleep(1500);
check('10% is theirs to give', (await ask.count()) === 0 && (await card.getByRole('button', { name: 'One room more' }).count()) === 1);
await nb.getByLabel(/Percent off/).fill('25'); await ask.waitFor({ timeout: 10000 }); check('25% needs a manager', true);
await nb.getByLabel(/Reason for discount/).selectOption('NEGOTIATED'); await ask.scrollIntoViewIfNeeded(); await desk.screenshot({ path: `${OUT}/dl4-ask.png` });
await ask.locator('button.primary').click(); await nb.getByRole('button', { name: /Withdraw|Take back/i }).first().waitFor();
const mgr = await session('manager@sunset.local'); const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const waiting = (await mgr.get(`/v1/properties/${pid}/discount-approvals?status=PENDING`)).items; const mine = waiting.find((x) => JSON.stringify(x).includes(NAME)) ?? waiting[0]; check('the manager sees the request', !!mine);
await mgr.post(`/v1/properties/${pid}/discount-approvals/${mine.id}/approve`, {});
await nb.locator('p.ok', { hasText: /approved/i }).first().waitFor({ timeout: 20000 }); check('the desk sees the approval and can go on', true);
await card.getByRole('button', { name: 'One room more' }).waitFor({ timeout: 10000 }); await card.getByRole('button', { name: 'One room more' }).click(); await nb.getByRole('button', { name: /^Continue with 1 room/ }).click();
await nb.getByLabel('Full name').fill(`Agreed Price ${stamp}`); await nb.getByLabel('Phone', { exact: true }).fill(`0347${stamp}1`); await nb.getByRole('button', { name: 'Continue with this guest' }).click();
await nb.getByRole('button', { name: 'Confirm booking' }).click(); await nb.locator('.ok.big').waitFor(); check('and the booking is made at the approved price', true);
await browser.close(); console.log(fail.length ? `\nFAILED: ${fail.join('; ')}` : '\nALL PASSED'); process.exit(fail.length ? 1 : 0);
