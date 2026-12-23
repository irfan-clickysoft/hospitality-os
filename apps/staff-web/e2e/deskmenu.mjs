// Browser test: the front desk and the cashier have no Reports and no Companies: not in the menu, not in the search, not at the address, not in the help. The desk still bills a stay to the company
// its booking already has, by name only; a manager still has all of it. Also in Urdu, on a phone, and accessibility. Run after scripts/reset-dev.sh. Needs DATABASE_URL_ADMIN: it adds a cashier for the run.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { addDays, book, cnic, mainNav, session, setLang, BASE, PASSWORD } from './lib.mjs';
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || !more ? '' : `  [${more}]`)); if (!cond) fail.push(name); };
const seen = (l, ms = 10000) => l.first().waitFor({ timeout: ms }).then(() => true, () => false);
const stamp = String(Date.now()).slice(-6); const hira = await session('hira@sunset.local'); const mgr = await session('manager@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`; const bd = (await hira.get(`${P}/today`)).businessDate;
const CASHIER = `cashier${stamp}@sunset.local`;
psql(`WITH a AS (SELECT * FROM staff_user WHERE email = 'hira@sunset.local' LIMIT 1), u AS (INSERT INTO staff_user (tenant_id, email, full_name, password_hash, status, preferred_locale) SELECT tenant_id, '${CASHIER}', 'Omar Farooq (cashier)', password_hash, 'ACTIVE', 'en' FROM a RETURNING id, tenant_id)
  INSERT INTO role_assignment (tenant_id, user_id, role_id, scope_type, scope_id) SELECT u.tenant_id, u.id, r.id, 'PROPERTY', '${pid}' FROM u JOIN role r ON r.tenant_id = u.tenant_id AND r.key = 'cashier'`);

// a guest in the house whose booking is for a company, with something owing
const COMPANY = `Karavan Textiles ${stamp}`; const co = await mgr.post('/v1/companies', { name: COMPANY, contactName: 'Private Contact' });
const g = await mgr.post('/v1/guests', { fullName: `Corporate Traveller ${stamp}`, phone: `0300${stamp}4`, nationality: 'PK' });
const q = await mgr.post(`${P}/quotes`, { arrival: bd, departure: addDays(bd, 1), adults: 1, children: 0, residency: 'RESIDENT', channel: 'CORPORATE', companyId: co.id });
const made = await mgr.post(`${P}/reservations`, { guestId: g.id, source: 'CORPORATE', lines: [{ quoteToken: q.options.at(-1).quoteToken }] }, { 'idempotency-key': `dm-${stamp}` });
const type = made.lines[0].roomTypeId ?? made.lines[0].roomType?.id; const rooms = (await mgr.get(`${P}/rooms`)).items; const board = rooms.filter((r) => !type || r.roomTypeId === type || r.roomType?.id === type);
const sana = await session('sana@sunset.local');   // a fresh demo has no clean rooms yet
let room; for (const r of board) { try { await sana.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined); await mgr.post(`${P}/reservations/${made.id}/rooms/${made.lines[0].id}/check-in`, { roomId: r.id, occupants: [{ fullName: `Corporate Traveller ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp)), nationality: 'PK' }] }); room = r; break; } catch (e) { if (!['ROOM_NOT_READY', 'ROOM_OCCUPIED', 'ROOM_NOT_AVAILABLE', 'ROOM_TYPE_MISMATCH', 'ROOM_UNAVAILABLE'].includes(e.code)) console.log('  room', r.number, e.code); } }
check('a company guest is in the house', !!room);
const plain = await book(hira, pid, { name: `Private Guest ${stamp}`, phone: `0300${stamp}5`, arrival: addDays(bd, 30), nights: 1 });
const fol = (await mgr.get(`${P}/reservations/${made.id}/folio`)).folio; await mgr.post(`${P}/folios/${fol.id}/charges`, { txnCode: 'LAUNDRY', amount: '900', description: 'Laundry' }).catch((e) => console.log('  charge', e.message));

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const open = async (email, viewport = { width: 1280, height: 800 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage(); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  page.refused = []; page.on('response', (r) => { if (r.status() === 403) page.refused.push(new URL(r.url()).pathname); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 }); return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(700); };
const shot = (page, n) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/deskmenu-${n}.png` }) : null);
const axe = async (page, n) => { await page.evaluate(AXE); const v = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] }).then((r) => r.violations.map((x) => `${x.id}: ${x.nodes[0].html.slice(0, 120)}`))); check(`accessible: ${n}`, v.length === 0, v.join(' | ')); };
const menu = async (page) => (await mainNav(page).getByRole('link').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').replace(/ \d+$/, '').trim());
const tabs = async (page) => (await page.locator('main [role=tab], main .tabs a, main .tabs button').allInnerTexts()).map((x) => x.trim()).filter(Boolean);

try {
  for (const [who, email] of [['front desk', 'hira@sunset.local'], ['cashier', CASHIER]]) {
    const page = await open(email); const m = await menu(page); console.log(`  ${who}: ${m.join(' · ')}`);
    check(`${who}: no Reports in the menu`, m.length > 1 && !m.some((x) => /report/i.test(x)), m.join(', '));
    await go(page, '/reservations'); const tt = await tabs(page); console.log(`  ${who}, Reservations: ${tt.join(' · ')}`); check(`${who}: no Companies and no rate proposals`, tt.length > 0 && !tt.some((x) => /compan|proposal/i.test(x)), tt.join(', '));
    await shot(page, who.replace(' ', '-'));
    for (const h of ['/reports/center', '/reports?tab=downloads', '/reservations?tab=companies']) { await go(page, h); check(`${who}: nothing at ${h}`, (await page.getByText(/Reporting Center|Download|Karavan|Credit limit/).count()) === 0); }
    await page.keyboard.press('Control+k'); const box = page.getByRole('dialog').last(); await box.waitFor(); const input = box.locator('input').first();
    for (const word of ['Compan', 'Report']) { await input.fill(word); await page.waitForTimeout(500); const hits = (await box.getByRole('option').allInnerTexts()).filter((x) => /^(compan|report|rate proposal)/i.test(x.trim())); check(`${who}: the search offers no "${word}…" screen`, hits.length === 0, hits.join(', ')); }
    await page.keyboard.press('Escape'); await go(page, '/help'); await seen(page.getByRole('heading', { level: 1 })); check(`${who}: the help does not send them to the reports`, (await page.getByRole('heading', { name: /^(Reports|Open the reports)$/ }).count()) === 0);
    check(`${who}: no screen asked for something they may not have`, page.refused.length === 0, [...new Set(page.refused)].join(', ')); await page.context().close();
  }

  const desk = await open('hira@sunset.local');
  await go(desk, '/reservations?tab=bookings&new=1'); await seen(desk.getByLabel(/Arrival/)); check('a new booking offers no list of companies', (await desk.getByLabel(/^Company/).count()) === 0 && (await desk.getByText(COMPANY).count()) === 0);
  await go(desk, `/reservations/${made.id}?tab=bill`); const bill = desk.getByRole('button', { name: 'Bill to company' }); check('a stay booked for a company can be billed to it', await seen(bill)); await bill.first().click();
  const sheet = desk.getByRole('dialog').last(); check('the company is named, with nothing to choose from and nothing about its credit', await seen(sheet.getByText(COMPANY)) && (await sheet.locator('select').count()) === 0 && (await sheet.getByText(/credit|Private Contact/i).count()) === 0);
  await shot(desk, 'bill'); await axe(desk, 'bill to company at the desk');
  await sheet.getByRole('button', { name: 'Bill to company' }).click(); check('a company without credit needs a manager', await seen(sheet.getByText('A manager must approve billing this company')));
  await go(desk, `/reservations/${plain.id}?tab=bill`); await desk.waitForTimeout(800); check('a private guest’s stay has no company button', (await desk.getByRole('button', { name: 'Bill to company' }).count()) === 0);
  await desk.setViewportSize({ width: 390, height: 844 }); await go(desk, `/reservations/${made.id}?tab=bill`); await setLang(desk, 'ur'); await go(desk, '/reservations'); check('Urdu on a phone fits', await desk.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)); await axe(desk, 'Urdu on a phone'); await setLang(desk, 'en');

  const boss = await open('manager@sunset.local'); const bm = await menu(boss); check('the manager still has the Reports', bm.includes('Reports'), bm.join(', '));
  await go(boss, '/reports/center'); check('and the reporting centre opens', await seen(boss.getByText('Collection and cashier'))); await boss.getByRole('link', { name: 'Collection and cashier' }).first().click(); check('and a report opens by its name', await seen(boss.getByRole('heading', { name: 'Collection and cashier' })) && await seen(boss.getByRole('link', { name: 'Download CSV' })));
  await boss.getByRole('tab', { name: 'Day review' }).click(); check('and the first tab can still be picked from there', await seen(boss.getByRole('heading', { name: 'Day review' }))); await go(boss, '/reservations?tab=companies'); check('and the companies', await seen(boss.getByText(COMPANY)));
} finally {
  await browser.close(); psql(`UPDATE staff_user SET status = 'DISABLED' WHERE email = '${CASHIER}'`);
  await hira.post(`${P}/reservations/${plain.id}/cancel`, { reason: 'Browser test' }).catch(() => undefined);
}
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
