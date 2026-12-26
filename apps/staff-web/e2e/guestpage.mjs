// Browser test: the guest's booking page on a phone, a tablet and a computer, in both languages and in dark: nothing runs off the side, it passes the accessibility checks, and photos open large.
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { session, book, addDays, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// a booking of two rooms, one of them with two photos
const mgr = await session('manager@sunset.local');
const pid = (await mgr.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await mgr.get(`${P}/today`)).businessDate;
const b = await book(mgr, pid, { name: `Page Look ${stamp}`, phone: `0300${stamp}9`, arrival: addDays(bd, 20 + (Number(stamp) % 200)), nights: 2, type: 'DLX' });
const { token } = await mgr.get(`${P}/reservations/${b.id}/guest-link`);
const type = (await mgr.get(`${P}/room-types`)).items.find((x) => x.code === 'DLX');
let tidy = async () => {};
{
  const login = await fetch(`${BASE}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ tenant: 'sunset', email: 'owner@sunset.local', password: PASSWORD }) });
  const csrf = (await login.json()).csrfToken; const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const ids = [];
  for (const n of ['bed', 'bath']) { const fd = new FormData(); fd.append('file', new Blob([PNG], { type: 'image/png' }), `${n}.png`); const up = await fetch(`${BASE}${P}/room-types/${type.id}/media`, { method: 'POST', headers: { cookie, 'x-csrf-token': csrf, origin: BASE }, body: fd }); if (up.status !== 201) check(`photo upload (${up.status} ${await up.text()})`, false); else ids.push((await up.json()).id); }
  tidy = async () => { for (const id of ids) await fetch(`${BASE}${P}/room-types/${type.id}/media/${id}`, { method: 'DELETE', headers: { cookie, 'x-csrf-token': csrf, origin: BASE } }); };        // the photos were only for this test
}

const open = async (w, h, { dark = false, urdu = false } = {}) => {
  const page = await (await browser.newContext({ viewport: { width: w, height: h }, colorScheme: dark ? 'dark' : 'light' })).newPage(); page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(`${BASE}/#/b/${token}`); await page.locator('.bk-ticket').waitFor();
  if (urdu) { await page.getByRole('button', { name: 'اردو' }).click(); await page.waitForFunction(() => document.documentElement.dir === 'rtl'); }
  return page;
};
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const audit = async (page, name) => {
  await page.waitForTimeout(350); await page.addScriptTag({ content: AXE });
  // the map itself is Google's page
  const r = await page.evaluate(() => window.axe.run({ include: [document], exclude: [['iframe']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  for (const v of bad) { console.log(`   ${v.id}: ${v.help}`); for (const n of v.nodes.slice(0, 4)) console.log(`     ${n.target.join(' ')} — ${n.failureSummary?.split('\n')[1] ?? ''}`); }
  check(`${name}: passes the accessibility checks`, bad.length === 0);
};

for (const [w, h, name, o] of [[320, 640, 'smallest phone', {}], [360, 740, 'small phone', {}], [844, 390, 'phone held sideways', {}], [390, 844, 'phone in Urdu', { urdu: true }], [820, 1180, 'tablet, dark', { dark: true }], [1440, 900, 'computer', {}], [1440, 900, 'computer in Urdu, dark', { urdu: true, dark: true }]]) {
  const page = await open(w, h, o);
  check(`${name}: nothing runs off the side`, await fits(page)); await audit(page, name); await page.context().close();
}

const page = await open(390, 844);
check('the section bar goes to the section', await page.getByRole('navigation', { name: 'On this page' }).getByRole('button', { name: /terms$/i }).click().then(() => page.waitForFunction(() => { const r = (document.getElementById('bk-rules') ?? document.getElementById('bk-terms')).getBoundingClientRect(); return r.top >= 0 && r.top < window.innerHeight; })).then(() => true).catch(() => false));
const small = await page.evaluate(() => [...document.querySelectorAll('.bk button, .bk a')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height < 40; }).map((e) => e.className || e.textContent));
check(`everything to press is big enough for a thumb${small.length ? `: ${small.join(', ')}` : ''}`, small.length === 0);
const order = await page.evaluate(() => ['bk-pre', 'bk-pay', 'bk-rooms', 'bk-find', 'bk-terms'].map((id) => document.getElementById(id)?.getBoundingClientRect().top).filter((x) => x !== undefined));
check('what the guest does comes before what the guest reads', order.length === 5 && order.every((y, i) => i === 0 || y > order[i - 1]));
check('and the page stays on this booking', page.url().endsWith(token));
await page.locator('.bk-shot').first().click(); const dialog = page.locator('dialog[open]');
check('a photo opens large', await dialog.locator('img').first().waitFor().then(() => true).catch(() => false));
const at = await dialog.innerText(); await page.keyboard.press('ArrowRight'); await page.waitForTimeout(150);
check('the next one follows', (await dialog.innerText()) !== at); await audit(page, 'photo viewer');
await page.keyboard.press('Escape'); check('Escape closes it', (await dialog.count()) === 0);
for (const k of ['CHANGE_DATES', 'ADD_ROOM', 'CANCEL_BOOKING']) { await page.locator(`[data-change=${k}]`).click(); await dialog.waitFor(); await audit(page, k); check(`${k}: nothing runs off the side`, await fits(page) && await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth)); await page.keyboard.press('Escape'); }
await browser.close(); await tidy();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); }
console.log('\nALL PASSED');
