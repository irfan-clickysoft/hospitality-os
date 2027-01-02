// Phone check: every screen and tab at an iPhone Pro Max size (440 × 956), signed in as the owner (who sees every screen).
// For each screen it reports what makes the page scroll sideways, what sticks out past the screen edge, fields whose text is
// under 16px (iPhone Safari zooms the page in when such a field is tapped) and controls too small to tap. Screenshots go to SHOTS.
// Usage: node e2e/phone-audit.mjs [width] [height]   (STRICT=1 makes any page-level sideways scroll a failure)
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { BASE, PASSWORD, session } from './lib.mjs';

const W = Number(process.argv[2]) || 440, H = Number(process.argv[3]) || 956;      // e2e-browser.sh passes its screenshot folder here
const SHOTS = process.env.SHOTS ?? '/tmp/phone-audit'; mkdirSync(SHOTS, { recursive: true });
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const DARK = process.env.DARK === '1'; const UR = process.env.UR === '1';
const owner = await session('owner@sunset.local');
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const inHouse = (await owner.get(`/v1/properties/${pid}/reservations?view=in-house&limit=1`)).items[0];
const arriving = (await owner.get(`/v1/properties/${pid}/reservations?view=arrivals&limit=20`)).items.find((x) => x.status === 'CONFIRMED');

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: W, height: H }, deviceScaleFactor: Number(process.env.DSF ?? 1), isMobile: true, hasTouch: true, colorScheme: DARK ? 'dark' : 'light',
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1',
});
const page = await ctx.newPage();
// an iPhone without a home button keeps 34px at the bottom for the home bar (and, added to the home screen, the top for the clock and the Dynamic Island)
const cdp = await ctx.newCDPSession(page);
await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: Number(process.env.SAFE_TOP ?? 0), bottom: 34, left: 0, right: 0 } }).catch(() => console.log('(this browser cannot emulate the iPhone safe areas)'));
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD);
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption(pid).catch(() => {});   // on a phone the branch list shows short names
if (UR) { await page.getByRole('button', { name: /Your profile/ }).click(); await page.getByRole('button', { name: 'اردو' }).click(); }

const settle = async () => { await page.waitForTimeout(500); for (let i = 0; i < 20 && await page.locator('.skeleton, [aria-busy="true"]').count(); i++) await page.waitForTimeout(250); await page.waitForTimeout(250); };
const go = async (hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await settle(); };

/** What is wrong with the page as it is now. */
const inspect = () => page.evaluate(() => {
  const vw = document.documentElement.clientWidth;   // not innerWidth: a phone browser widens its viewport to fit a page that is too wide
  const name = (el) => { let s = el.tagName.toLowerCase(); if (el.id) s += `#${el.id}`; const c = [...el.classList].slice(0, 3).join('.'); if (c) s += `.${c}`; const txt = (el.getAttribute('aria-label') || el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40); return txt ? `${s} “${txt}”` : s; };
  const visible = (el) => { const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const clipped = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll' || o === 'hidden' || o === 'clip') { const r = p.getBoundingClientRect(); if (r.right <= vw + 1 && r.left >= -1) return true; } } return false; };
  const root = document.querySelector('.app') ?? document.body;
  const out = []; const all = root.querySelectorAll('*');
  for (const el of all) {
    if (!visible(el)) continue; const r = el.getBoundingClientRect();
    if ((r.right > vw + 1 || r.left < -1) && !clipped(el)) {
      const p = el.parentElement; const pr = p?.getBoundingClientRect();
      if (p && pr && (pr.right > vw + 1 || pr.left < -1) && !clipped(p)) continue; // report the outermost only
      out.push(`${name(el)} [${Math.round(r.left)}..${Math.round(r.right)}]`);
    }
  }
  // content cut off by a box that hides what does not fit (and does not scroll): the person cannot reach it at all
  const cut = [];
  const clipper = (el) => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') return { p, o }; } return null; };
  for (const el of all) {
    if (!visible(el) || el.closest('.sr-only, .sr-narrow')) continue; const c = clipper(el); if (!c || c.o === 'auto' || c.o === 'scroll') continue;
    const r = el.getBoundingClientRect(), pr = c.p.getBoundingClientRect();
    if (r.right > pr.right + 2 || r.left < pr.left - 2) {
      const par = el.parentElement; if (par && par !== c.p) { const q = par.getBoundingClientRect(); if (q.right > pr.right + 2 || q.left < pr.left - 2) continue; }
      if (getComputedStyle(el).position === 'absolute' && r.width <= 2) continue;
      cut.push(`${name(el)} in ${name(c.p).split(' ')[0]} [${Math.round(r.left)}..${Math.round(r.right)} of ${Math.round(pr.left)}..${Math.round(pr.right)}]`);
    }
  }
  const fields = [...root.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=hidden]), select, textarea')].filter(visible);
  const tinyText = fields.filter((f) => parseFloat(getComputedStyle(f).fontSize) < 16).map(name);
  const taps = [...root.querySelectorAll('button, a[href], [role=tab], select, input[type=checkbox], input[type=radio], summary')].filter(visible);
  const small = taps.filter((e) => { const r = e.getBoundingClientRect(); return r.height < 32 || r.width < 24; }).map((e) => { const r = e.getBoundingClientRect(); return `${name(e)} ${Math.round(r.width)}×${Math.round(r.height)}`; });
  const tables = [...root.querySelectorAll('table')].filter(visible).filter((t) => t.getBoundingClientRect().width > vw).length;
  // bars pinned to the screen that cover each other (an action bar half under the bottom navigation, say)
  const pinned = [...root.querySelectorAll('*')].filter((e) => visible(e) && getComputedStyle(e).position === 'fixed' && !e.closest('[role=dialog]'));
  const covered = [];
  for (const a of pinned) for (const b of pinned) {
    if (a === b || a.contains(b) || b.contains(a) || Number(getComputedStyle(b).zIndex || 0) < Number(getComputedStyle(a).zIndex || 0)) continue;
    const x = a.getBoundingClientRect(), y = b.getBoundingClientRect(); const h = Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top), w = Math.min(x.right, y.right) - Math.max(x.left, y.left);
    if (h > 2 && w > 40 && Number(getComputedStyle(b).zIndex || 0) > Number(getComputedStyle(a).zIndex || 0)) covered.push(`${name(a).split(' ')[0]} under ${name(b).split(' ')[0]} by ${Math.round(h)}px`);
  }
  return { sideways: Math.max(0, document.documentElement.scrollWidth - vw - 1) /* 1px is rounding (right-to-left text) */, out: out.slice(0, 8), outCount: out.length, cut: cut.slice(0, 6), cutCount: cut.length, tinyText: tinyText.length, tinyTextEx: tinyText.slice(0, 3), small: small.length, smallEx: small.slice(0, 5), wideTables: tables, covered, height: document.documentElement.scrollHeight };
});

const results = [];
const check = async (label, hash) => {
  if (ONLY && !ONLY.test(label)) return;
  if (hash) await go(hash);
  const r = await inspect();
  await page.screenshot({ path: `${SHOTS}/${label.replace(/[^a-z0-9]+/gi, '_')}.png`, fullPage: false });
  results.push({ label, ...r });
  const flag = r.sideways > 0 ? 'SIDEWAYS' : r.outCount ? 'OUT' : r.covered.length ? 'COVERED' : r.cutCount ? 'CUT' : 'ok';
  for (const o of r.covered) console.log(`           covered: ${o}`);
  console.log(`${flag.padEnd(8)} ${label.padEnd(34)} sideways=${r.sideways} out=${r.outCount} cut=${r.cutCount} tinyText=${r.tinyText} smallTaps=${r.small} wideTables=${r.wideTables}`);
  for (const o of r.out.slice(0, 4)) console.log(`           out: ${o}`);
  for (const o of r.cut.slice(0, process.env.VERBOSE ? 6 : 3)) console.log(`           cut: ${o}`);
  if (process.env.VERBOSE) { for (const o of r.smallEx) console.log(`           small: ${o}`); for (const o of r.tinyTextEx) console.log(`           tiny: ${o}`); }
};

// the screens with no tabs, then every tab of every section the owner can open
for (const [label, hash] of [['today', '/today'], ['inbox', '/inbox'], ['guests', '/guests?q=a'], ['rooms', '/rooms'], ['help', '/help'], ['feedback', '/feedback']]) await check(label, hash);
if (inHouse) { await check('reservation', `/reservations/${inHouse.reservationId}`); await check('check-out', `/reservations/${inHouse.reservationId}/check-out`); }
if (arriving) await check('check-in', `/reservations/${arriving.reservationId}/check-in`);
for (const section of ['reservations', 'calendar', 'housekeeping', 'tasks', 'reports', 'finance', 'admin']) {
  await go(`/${section}`);
  // a section's screens are tabs, or on a phone, when there are many, one list to pick from
  const tabs = [...await page.locator('[role=tab]').evaluateAll((els) => els.map((e) => e.id.replace(/^tab-/, ''))), ...await page.locator('.tabpick option').evaluateAll((els) => els.map((e) => e.value))];
  if (!tabs.length) { await check(section); continue; }
  for (const tab of tabs) await check(`${section}/${tab}`, `/${section}?tab=${tab}`);
}
// the shell's own menus
if (!ONLY || ONLY.test('more-menu')) { await go('/today'); const more = page.locator('.bottomnav button'); if (await more.count()) { await more.click(); await page.waitForTimeout(300); await check('more-menu'); await more.click(); } }
if (!ONLY || ONLY.test('profile-menu')) { await page.getByRole('button', { name: /Your profile|آپ کا پروفائل/ }).click(); await page.waitForTimeout(300); await check('profile-menu'); await page.keyboard.press('Escape'); }

const bad = results.filter((r) => r.sideways > 0 || r.covered.length);
// the forms that open over a screen: nothing sideways, no zooming fields, and the last button clear of the home bar when scrolled to the end
const sheetIssues = [];
const sheet = async (label, open) => {
  if (ONLY && !ONLY.test(`sheet:${label}`)) return;
  try { await open(); } catch (e) { console.log(`skip     sheet:${label} (${e.message.split('\n')[0]})`); return; }
  await page.locator('[role=dialog]').last().waitFor({ timeout: 8000 }).catch(() => {}); await page.waitForTimeout(700);
  const r = await page.evaluate(() => {
    const d = [...document.querySelectorAll('[role=dialog]')].pop(); if (!d) return null;
    const box = d.querySelector('.sheet, .panel-body, .cp') ?? d; box.scrollTop = box.scrollHeight;
    const vh = window.innerHeight, vw = document.documentElement.clientWidth, home = 34;
    const shown = (e) => { const b = e.getBoundingClientRect(); return b.width && b.height && getComputedStyle(e).visibility !== 'hidden'; };
    const btns = [...d.querySelectorAll('button, a.button')].filter(shown); const last = btns[btns.length - 1]?.getBoundingClientRect();
    const tiny = [...d.querySelectorAll('input:not([type=checkbox]):not([type=radio]), select, textarea')].filter(shown).filter((f) => parseFloat(getComputedStyle(f).fontSize) < 16).length;
    const wide = [...d.querySelectorAll('*')].filter(shown).filter((e) => { const b = e.getBoundingClientRect(); return b.right > vw + 1 || b.left < -1; }).length;
    return { sideways: box.scrollWidth - box.clientWidth, wide, tiny, lastBottom: last ? Math.round(last.bottom) : null, limit: vh - home };
  });
  await page.screenshot({ path: `${SHOTS}/sheet_${label.replace(/[^a-z0-9]+/gi, '_')}.png` });
  const problems = !r ? ['did not open'] : [r.sideways > 1 && `scrolls sideways by ${r.sideways}px`, r.wide && `${r.wide} things past the screen edge`, r.tiny && `${r.tiny} fields under 16px`, r.lastBottom > r.limit && `last button under the home bar (${r.lastBottom} > ${r.limit})`].filter(Boolean);
  console.log(`${problems.length ? 'SHEET' : 'ok'.padEnd(8)}${problems.length ? '   ' : ''} sheet:${label.padEnd(28)} ${problems.join('; ') || ''}`);
  if (problems.length) sheetIssues.push(label);
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  if (await page.locator('[role=dialog]').count()) { await page.getByRole('button', { name: /^(Close|بند کریں)$/ }).last().click().catch(() => {}); await page.waitForTimeout(300); }
};
const inMain = (re) => page.locator('main button, main a').filter({ hasText: re }).first();
await go('/today');
await sheet('new booking', () => inMain(/^(New booking|نئی بکنگ)$/).click({ timeout: 5000 }));
await sheet('walk-in', () => inMain(/^(Walk-in|واک اِن)$/).click({ timeout: 5000 }));
await sheet('search', () => page.locator('.searchbtn').click());
if (inHouse) {
  const res = `/reservations/${inHouse.reservationId}`;
  for (const [label, re] of [['move room', /Move to another room/], ['extend', /Extend stay/], ['price change', /Change the price/]]) { await go(res); await sheet(label, () => inMain(re).click({ timeout: 5000 })); }
  await go(res); await sheet('payment', async () => { await page.getByRole('tab', { name: /^Bill$/ }).click({ timeout: 5000 }); await page.waitForTimeout(800); await inMain(/^(Take payment|Take a payment|Add payment|Record a payment|Payment)/).click({ timeout: 5000 }); });
}
if (sheetIssues.length) bad.push(...sheetIssues.map((label) => ({ label })));

console.log(`\n${results.length} screens: ${bad.length} scroll sideways, ${results.filter((r) => r.outCount).length} have something past the edge, ${results.filter((r) => r.cutCount).length} cut something off,${results.filter((r) => r.tinyText).length} have fields under 16px, ${results.filter((r) => r.small).length} have small tap targets`);
if (errors.length) console.log('page errors:', [...new Set(errors)].slice(0, 5));
if (UR) await owner.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
await browser.close();
if (process.env.STRICT === '1' && (bad.length || errors.length)) process.exit(1);
