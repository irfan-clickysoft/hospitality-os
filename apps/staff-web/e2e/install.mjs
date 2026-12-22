// Browser test: Stay360 as an app on a phone. Needs a production build (the service worker and the new-version check only run there):
//   pnpm --filter @hos/staff-web build && pnpm --filter @hos/staff-web preview   (then, from apps/staff-web)  node e2e/install.mjs [shots-dir]
// Checks: Chrome finds the app installable (manifest, icons); a guest's booking page and "all your stays" install the guest's own page under the
// hotel's name, never the staff sign-in; "Install the app" shows the iPhone steps on an iPhone, uses Chrome's own install
// question on Android, and is gone once installed or when opened from the home screen; full screen with the notch and home bar; Urdu; a new
// version on the server offers a reload.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium, devices } from 'playwright';
import { BASE, PASSWORD, session, addDays } from './lib.mjs';

const require = createRequire(import.meta.url);
const AXE = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2]; if (shots) mkdirSync(shots, { recursive: true });
const DIST = new URL('../dist/index.html', import.meta.url);
const fail = []; const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) fail.push(m); };
const browser = await chromium.launch();

async function login(ctx, email = 'hira@sunset.local') {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => fail.push(`pageerror ${e.message}`));
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset');
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
  return page;
}
const profile = (page) => page.getByRole('button', { name: /Your profile|آپ کا پروفائل/ });
const installItem = (page) => page.getByRole('button', { name: /^(Install the app|ایپ انسٹال کریں)$/ });
const sheet = (page) => page.getByRole('dialog', { name: /Install Stay360 as an app|Stay360 کو ایپ کے طور پر انسٹال کریں/ });
const noSideways = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
const axe = async (page, sel) => { await page.addScriptTag({ content: AXE }); const r = await page.evaluate((s) => window.axe.run(s, { runOnly: ['wcag2a', 'wcag2aa', 'wcag22aa'] }), sel); return r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id); };

// 1. Installable: Chrome's own check of the manifest, icons and service worker.
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const page = await ctx.newPage(); await page.goto(BASE);
  await page.evaluate(() => navigator.serviceWorker.ready);
  const cdp = await ctx.newCDPSession(page);
  const m = await cdp.send('Page.getAppManifest');
  ok(m.errors.length === 0, `manifest has no errors ${JSON.stringify(m.errors)}`);
  const man = JSON.parse(m.data);
  ok(['192x192', '512x512'].every((s) => man.icons.some((i) => i.sizes === s && i.type === 'image/png')) && man.icons.some((i) => i.purpose === 'maskable'), 'manifest has 192 and 512 PNG icons and a maskable one');
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  const errs = installabilityErrors.map((e) => e.errorId).filter((e) => e !== 'in-incognito');
  ok(errs.length === 0, `Chrome finds the app installable ${JSON.stringify(errs)}`);
  for (const f of ['/apple-touch-icon.png', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']) {
    const r = await page.request.get(BASE + f); ok(r.ok() && r.headers()['content-type'] === 'image/png', `${f} is served as a PNG`);
  }
  ok(await page.locator('link[rel="apple-touch-icon"]').count() === 1, 'the page names the iPhone home-screen icon');
  await ctx.close();
}

// 2. iPhone: no install question from the browser, so the menu shows the steps (iPhone first, the others folded).
{
  const ctx = await browser.newContext({ ...devices['iPhone 15 Pro Max'] });
  const page = await login(ctx);
  await profile(page).click();
  ok(await installItem(page).isVisible(), 'iPhone: "Install the app" is in the profile menu');
  await installItem(page).click();
  await sheet(page).waitFor();
  ok(await sheet(page).getByRole('heading', { name: 'iPhone or iPad' }).isVisible(), 'iPhone: the iPhone steps come first');
  ok(await sheet(page).locator('section ol li').count() === 4 && (await sheet(page).innerText()).includes('Add to Home Screen'), 'iPhone: four steps, with "Add to Home Screen"');
  ok(await sheet(page).locator('details').count() === 2, 'iPhone: Android and computer steps are folded away');
  ok(await noSideways(page), 'iPhone: the steps fit the screen');
  const a = await axe(page, '[role=dialog]'); ok(a.length === 0, `iPhone: no serious accessibility problems in the steps ${JSON.stringify(a)}`);
  if (shots) await page.screenshot({ path: `${shots}/install-iphone.png` });
  // in Urdu
  await sheet(page).getByRole('button', { name: 'Close' }).last().click();
  await profile(page).click(); await page.getByRole('button', { name: 'اردو' }).click();
  await profile(page).click(); await installItem(page).click(); await sheet(page).waitFor();
  ok(await sheet(page).getByRole('heading', { name: 'آئی فون یا آئی پیڈ' }).isVisible() && await page.evaluate(() => document.documentElement.dir === 'rtl'), 'Urdu: the steps are in Urdu, right to left');
  ok(await noSideways(page), 'Urdu: the steps fit the screen');
  if (shots) await page.screenshot({ path: `${shots}/install-iphone-ur.png` });
  await page.keyboard.press('Escape');
  await profile(page).click(); await page.getByRole('button', { name: 'English' }).click();
  await ctx.close();
}

// 3. Android: Chrome's install question is held back (no pop-up on guests' booking pages) and asked from the menu instead.
{
  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const page = await login(ctx);
  const prevented = await page.evaluate(() => {
    const e = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(e, { prompt: () => { window.__asked = (window.__asked ?? 0) + 1; return Promise.resolve(); }, userChoice: Promise.resolve({ outcome: 'accepted' }) });
    window.dispatchEvent(e); return e.defaultPrevented;
  });
  ok(prevented, "Android: Chrome's own install pop-up is held back");
  await profile(page).click(); await installItem(page).click();
  await page.waitForTimeout(300);
  ok(await page.evaluate(() => window.__asked) === 1, "Android: the menu asks Chrome's install question");
  ok(await sheet(page).count() === 0, 'Android: no steps needed when Chrome can install it');
  await page.evaluate(() => window.dispatchEvent(new Event('appinstalled')));
  await profile(page).click();
  ok(await installItem(page).count() === 0, 'Android: once installed, the menu no longer offers it');
  await page.keyboard.press('Escape');
  // a phone whose Chrome made no offer still gets the steps, Android first
  const p2 = await ctx.newPage(); await p2.goto(`${BASE}/#/today`); await p2.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
  await profile(p2).click(); await installItem(p2).click(); await sheet(p2).waitFor();
  ok(await sheet(p2).getByRole('heading', { name: 'Android' }).isVisible(), 'Android without an offer: the Android steps come first');
  if (shots) await p2.screenshot({ path: `${shots}/install-android.png` });
  await ctx.close();
}

// 4. Opened from the home screen: full screen under the status bar and above the home bar, and nothing to install. Headless Chrome cannot
// open a page as an installed app, so each phone's own signal is set: an iPhone says navigator.standalone, Android the display-mode media query.
for (const [name, device, init] of [
  ['iPhone', 'iPhone 15 Pro Max', () => Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true })],
  ['Android', 'Pixel 7', () => { const mm = window.matchMedia.bind(window); window.matchMedia = (q) => (/display-mode:\s*standalone/.test(q) ? { matches: true, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false } : mm(q)); }],
]) {
  const ctx = await browser.newContext({ ...devices[device] });
  await ctx.addInitScript(init);
  const app = await login(ctx);
  const cdp = await ctx.newCDPSession(app);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  await app.waitForTimeout(300);
  const top = await app.evaluate(() => { const b = document.querySelector('.topbar'); const brand = document.querySelector('.brandlink').getBoundingClientRect(); return { pad: parseFloat(getComputedStyle(b).paddingTop), brandTop: brand.top }; });
  ok(top.pad >= 59 && top.brandTop >= 59, `${name} home screen: the top bar starts below the status bar (${JSON.stringify(top)})`);
  const nav = await app.evaluate(() => { const n = document.querySelector('.bottomnav .navitem').getBoundingClientRect(); return { bottom: n.bottom, vh: innerHeight }; });
  ok(nav.bottom <= nav.vh - 34, `${name} home screen: the bottom buttons sit above the home bar (${JSON.stringify(nav)})`);
  await profile(app).click();
  ok(await installItem(app).count() === 0, `${name} home screen: the menu does not offer to install again`);
  await app.keyboard.press('Escape');
  if (shots && name === 'iPhone') await app.screenshot({ path: `${shots}/standalone-today.png` });
  await ctx.close();
}

// 5. A new version on the server: the open app offers a reload (it never reloads by itself).
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  const pre = await ctx.newPage(); await pre.clock.install(); await pre.close();
  const page = await login(ctx);
  await page.clock.install();
  const original = readFileSync(DIST, 'utf8');
  const src = original.match(/src="\/assets\/index-([^".]+)\.js"/)[1];
  try {
    writeFileSync(DIST, original.replace(`index-${src}.js`, `index-${'x'.repeat(src.length)}.js`));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(500);
    ok(await page.getByText('A new version of Stay360 is ready.').count() === 0, 'new version: not checked again within a minute');
    await page.clock.fastForward('01:30');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByText('A new version of Stay360 is ready.').waitFor({ timeout: 5000 }).catch(() => undefined);
    ok(await page.getByText('A new version of Stay360 is ready.').isVisible(), 'new version: the app offers a reload');
  } finally { writeFileSync(DIST, original); }
  await page.getByRole('button', { name: 'Reload' }).click();
  await page.getByRole('navigation', { name: 'Main navigation' }).first().waitFor();
  ok(await page.getByText('A new version of Stay360 is ready.').count() === 0, 'new version: after the reload the app is current');
  await ctx.close();
}

// 6. Guests: their booking page and "all your stays" are on this same site, but installing one gives the guest's own page, under the hotel's name.
{
  const owner = await session('owner@sunset.local');
  const blvd = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard'));
  const stamp = Date.now().toString().slice(-6);
  const g = await owner.post('/v1/guests', { fullName: `Install Guest ${stamp}`, phone: `0302${stamp}4`, nationality: 'PK' });
  const bd = (await owner.get(`/v1/properties/${blvd.id}/today`)).businessDate;
  const q = await owner.post(`/v1/properties/${blvd.id}/quotes`, { arrival: addDays(bd, 9), departure: addDays(bd, 10), adults: 1, children: 0, residency: 'RESIDENT' });
  const r = await owner.post(`/v1/properties/${blvd.id}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, { 'idempotency-key': `inst-${stamp}` });
  const { token } = await owner.get(`/v1/properties/${blvd.id}/reservations/${r.id}/guest-link`);
  const business = (await owner.get(`/v1/guest/booking/${token}`)).account.business;

  const ctx = await browser.newContext({ ...devices['Pixel 7'] });
  const page = await ctx.newPage(); page.on('pageerror', (e) => fail.push(`pageerror ${e.message}`));
  await page.goto(`${BASE}/#/b/${token}`);
  await page.getByText(r.confirmationNo).first().waitFor();
  await page.evaluate(() => navigator.serviceWorker.ready);
  const cdp = await ctx.newCDPSession(page);
  const appManifest = async () => { const m = await cdp.send('Page.getAppManifest'); return { url: m.url, errors: m.errors, man: m.data ? JSON.parse(m.data) : null }; };
  let m = await appManifest();
  ok(m.url.endsWith(`/v1/guest/booking/${token}/manifest.webmanifest`) && m.errors.length === 0, `booking page: Chrome reads the booking's own manifest (${m.url.replace(token, '<link>')})`);
  ok(m.man?.start_url === `/#/b/${token}` && m.man?.id === `/b/${token}`, 'booking page: the installed icon opens this booking, not the staff sign-in');
  ok(m.man?.name === blvd.name && m.man?.short_name === business, `booking page: installed under the hotel's name (${m.man?.short_name} · ${m.man?.name})`);
  let errs = (await cdp.send('Page.getInstallabilityErrors')).installabilityErrors.map((e) => e.errorId).filter((e) => e !== 'in-incognito');
  ok(errs.length === 0, `booking page: Chrome can install it ${JSON.stringify(errs)}`);
  ok(await page.locator('meta[name="apple-mobile-web-app-title"]').getAttribute('content') === business && await page.title() === business, 'booking page: an iPhone suggests the hotel\'s name for the icon');

  // from the booking to "all your stays": the page installs that page instead
  await page.getByRole('link', { name: /all your stays|تمام قیام/i }).click();
  await page.waitForFunction(() => document.querySelector('link[rel="manifest"]').getAttribute('href').startsWith('/v1/guest-app/'));
  m = await appManifest();
  ok(/\/v1\/guest-app\/b\/sunset\/manifest\.webmanifest$/.test(m.url) && m.errors.length === 0 && m.man?.start_url === '/#/my/sunset' && m.man?.id === '/my/sunset', `"all your stays": installing opens that page (${m.man?.start_url})`);
  errs = (await cdp.send('Page.getInstallabilityErrors')).installabilityErrors.map((e) => e.errorId).filter((e) => e !== 'in-incognito');
  ok(errs.length === 0, `"all your stays": Chrome can install it ${JSON.stringify(errs)}`);

  // the staff app's own pages still install the staff app
  await page.goto(`${BASE}/`); await page.getByLabel(/Company code/).waitFor();
  m = await appManifest();
  ok(m.url.endsWith('/manifest.webmanifest') && !m.url.includes('/v1/') && m.man?.start_url === '/' && await page.title() === 'Stay360', 'the staff sign-in page still installs the staff app');
  await ctx.close();

  // an iPhone: "Add to Home Screen" takes the page's manifest and suggested name
  const ictx = await browser.newContext({ ...devices['iPhone 15 Pro Max'] });
  const ip = await ictx.newPage(); await ip.goto(`${BASE}/#/b/${token}`); await ip.getByText(r.confirmationNo).first().waitFor();
  ok(await ip.locator('link[rel="manifest"]').getAttribute('href') === `/v1/guest/booking/${token}/manifest.webmanifest` && await ip.locator('meta[name="apple-mobile-web-app-title"]').getAttribute('content') === business, 'iPhone: the booking page names its own manifest and the hotel\'s name');
  if (shots) await ip.screenshot({ path: `${shots}/guest-install-iphone.png` });
  await ictx.close();
}

await browser.close();
console.log(fail.length ? `\n${fail.length} FAILED:\n- ${fail.join('\n- ')}` : '\nall install checks pass');
process.exit(fail.length ? 1 : 0);
