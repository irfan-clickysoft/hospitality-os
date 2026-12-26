// Browser test: a branch's fifteen house rules pasted as a list, its terms and its designed sheet, written by staff and read by the guest. It puts back what was there.
// Run against the running stack:  node e2e/houserules.mjs [shots-dir]   (from apps/staff-web; owner@sunset.local)
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { session, book, addDays, mainNav, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2]; const fail = []; const check = (name, cond, more = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` ${more}`}`); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const NOT = ['No smoking in the rooms', 'No pets', 'Alcohol and drugs are strictly prohibited', 'No weapons or fireworks', 'No parties or loud music'];
const KEEP = ['Identification: Every adult shows an original CNIC, NICOP or passport at check-in.', `Check-in and check-out: ${'Check-in is from 2 PM and check-out is by 12 noon. '.repeat(8)}The last word is ${stamp}.`, 'Visitors: Welcome in the lobby until 10 PM.', 'Quiet hours: From 11 PM to 7 AM.', 'Payment: The full stay is paid at check-in.', 'Damage: Charged at the cost of repair.', 'Valuables: Please use the safe in your room.', 'Children are the responsibility of their parents', 'Electricity: Switch off the AC when you leave the room.', 'Cameras: The entrance and lobby are recorded.'];
const FIFTEEN = [...NOT, ...KEEP].map((r, i) => `${i + 1}. ${r}`).join('\n'); const TERMS = `1. Identity\nEvery adult shows a CNIC ${stamp}.\n2. Damage\nCharged to the guest.\n- Key card: PKR 1,000`;

const own = await session('owner@sunset.local'); const branch = (await own.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Ramna')); const P = `/v1/properties/${branch.id}`;
const was = await own.get(`${P}/guest-info`); const keepOf = ({ wifi, whatsapp, mealTimes, parking, goodToKnow }) => ({ wifi, whatsapp, mealTimes, parking, goodToKnow });
if (was.houseRulesFile) await own.call('DELETE', `${P}/guest-info/house-rules`);
await own.put(`${P}/guest-info`, { ...keepOf(was), rules: [] });
const day = (await own.get(`${P}/today`)).businessDate; const types = (await own.get(`${P}/room-types`)).items ?? [];
let stay; for (const n of [40, 47, 54, 61]) { for (const t of types) { stay ??= await book(own, branch.id, { name: `Rules Guest ${stamp}`, phone: `0301${stamp}1`, arrival: addDays(day, n), type: t.code, nights: 1 }).catch(() => undefined); } if (stay) break; }
const { token } = await own.get(`${P}/reservations/${stay.id}/guest-link`);

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const open = async (o = {}) => { const p = await (await browser.newContext({ viewport: { width: 390, height: 844 }, ...o })).newPage(); p.setDefaultTimeout(8000); p.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); }); return p; };
const audit = async (p, name) => { await p.evaluate(AXE); const bad = await p.evaluate(async () => (await window.axe.run(document, { resultTypes: ['violations'] })).violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => `${v.id}: ${v.nodes[0].html.slice(0, 120)}`)); check(`${name}: no serious accessibility problem`, bad.length === 0, bad.join(' | ')); check(`${name}: nothing runs off the side`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); };
const guestPage = async (o) => { const g = await open(o); await g.goto(`${BASE}/#/b/${token}`); await g.locator('#bk-rules').waitFor(); return g; };
const page = await open({ viewport: { width: 1280, height: 900 } });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await mainNav(page).waitFor();
await page.locator('.topbar select').selectOption(branch.id); await page.goto(`${BASE}/#/admin?tab=guestinfo`); await page.getByRole('heading', { name: `Guest information · ${branch.name}` }).waitFor();
const save = async () => { await page.getByRole('button', { name: 'Save guest information' }).click(); await page.getByText('Saved. Guests see it straight away.').waitFor(); };

try {
  // 1. fifteen rules at once, and the terms, with one Save
  const missing = page.getByRole('region', { name: 'Still missing on the guest’s page' }); await missing.getByRole('button', { name: 'House rules' }).click(); check('the list of what is missing leads to the house rules', await page.locator('#gi-rules').evaluate((e) => e.getBoundingClientRect().top < innerHeight));
  await page.getByRole('button', { name: 'Paste a list' }).click(); await page.getByLabel('Your rules').fill(FIFTEEN); check('all fifteen are found in the pasted list', await page.getByText('15 rules found.').isVisible());
  await page.getByRole('button', { name: 'Add these rules' }).click(); check('and become fifteen lines, five of them with the red sign', await page.locator('.rule-list > li').count() === 15 && await page.locator('.rule-list .sign-no').count() === 5, `${await page.locator('.rule-list > li').count()} / ${await page.locator('.rule-list .sign-no').count()}`);
  check('it says they are not saved yet', await page.getByText('Not saved yet').isVisible()); await page.getByLabel(`Terms and conditions of ${branch.name}`).fill(TERMS); await save(); check('and after Save it no longer does', await page.getByText('Not saved yet').count() === 0);
  const kept = await own.get(`${P}/guest-info`); check('fifteen rules and the terms are stored for this branch', kept.rules.length === 15 && kept.terms === TERMS); check('House rules is off the missing list', await missing.count() === 0 || await missing.getByRole('button', { name: 'House rules' }).count() === 0);
  // 2. one rule changed by hand
  await page.locator('.rule-name', { hasText: 'Visitors' }).click(); const edit = page.locator('.rule-edit'); await edit.getByRole('radio', { name: 'Phone' }).click(); check('another sign can be picked', await edit.getByRole('radio', { name: 'Phone' }).getAttribute('aria-checked') === 'true');
  await edit.getByLabel('This is not allowed (red sign)').check(); await edit.getByRole('button', { name: 'Move up' }).click(); check('the open rule moves with its form', await edit.getByLabel('Rule', { exact: true }).inputValue() === 'Visitors'); await edit.getByRole('button', { name: 'Done' }).click();
  await page.getByRole('button', { name: 'See it as guests do' }).click(); check('the preview shows six signs', await page.locator('.rule-look .hr-board li').count() === 6); await page.getByRole('button', { name: 'Back to the list' }).click(); await save(); await audit(page, 'Guest information');
  const v = (await own.get(`${P}/guest-info`)).rules.findIndex((r) => r.title === 'Visitors'); check('the change is stored in its new place', v === 6, String(v));
  // 3. the guest reads them
  const g = await guestPage(); const rules = g.locator('#bk-rules'); check('the guest sees fifteen rules, six on the red board', await rules.locator('.hr-board li').count() === 6 && await rules.locator('li').count() === 15, `${await rules.locator('.hr-board li').count()} / ${await rules.locator('li').count()}`);
  const last = rules.getByText(new RegExp(`The last word is ${stamp}`)); const cut = () => last.evaluate((e) => e.scrollHeight > e.clientHeight + 2); check('a long rule is folded', await cut()); await rules.getByRole('button', { name: 'Read more' }).click(); check('and opens in full', !(await cut()));
  await g.getByRole('navigation', { name: 'On this page' }).getByRole('button', { name: 'Rules and terms' }).click(); check('the section bar has the rules', await g.waitForFunction(() => { const r = document.getElementById('bk-rules').getBoundingClientRect(); return r.top >= 0 && r.top < innerHeight / 2; }).then(() => true, () => false));
  const terms = g.locator('#bk-terms'); check('the terms are on the page', await terms.getByText(`Every adult shows a CNIC ${stamp}.`).isVisible() && await terms.getByText('Key card: PKR 1,000').isVisible()); check('the terms follow the rules, under the one name in the section bar', await g.evaluate(() => document.getElementById('bk-rules').closest('.bk-slot').nextElementSibling?.querySelector('#bk-terms') != null) && await g.getByRole('navigation', { name: 'On this page' }).getByRole('button', { name: /terms|rules/i }).count() === 1);
  await g.emulateMedia({ media: 'print' }); check('on paper no rule is cut short', await rules.evaluate((e) => [...e.querySelectorAll('.hr-text')].every((x) => x.scrollHeight <= x.clientHeight + 2))); await g.emulateMedia({ media: null });
  await audit(g, 'guest page'); if (shots) await g.screenshot({ path: `${shots}/houserules-guest.png`, fullPage: true }); const dark = await guestPage({ colorScheme: 'dark' }); await audit(dark, 'guest page, dark');
  await own.patch(P, { terms: Array.from({ length: 20 }, (_, i) => `${i + 1}. Point ${i + 1}\nThe guest and the hotel agree on this part of the terms, said in one plain sentence.`).join('\n'), version: (await own.get(`${P}/guest-info`)).version });
  const gl = await guestPage(); const parts = gl.locator('#bk-terms details'); const said = gl.getByText('The guest and the hotel agree on this part of the terms'); const seen = () => said.evaluateAll((xs) => xs.filter((e) => e.checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true }) && e.getBoundingClientRect().height > 0).length);
  check('long terms show their titles, each closed', await parts.count() === 20 && await seen() === 0); await gl.emulateMedia({ media: 'print' }); check('but are whole on paper', await seen() === 20); await gl.emulateMedia({ media: null });
  await gl.getByText('Point 20', { exact: true }).click(); check('and a title opens with one press', await seen() === 1); await own.patch(P, { terms: TERMS, version: (await own.get(`${P}/guest-info`)).version });
  // 4. a designed sheet, then a PDF
  const art = await open({ viewport: { width: 600, height: 800 } }); await art.setContent('<body style="background:#0f5e6b;color:#fff;font:600 40px sans-serif">House Rules</body>'); const pdf = await art.pdf(); const file = page.locator('#gi-rules input[type=file]');
  await file.setInputFiles({ name: 'rules.png', mimeType: 'image/png', buffer: await art.screenshot() }); await page.locator('.rule-sheet').waitFor(); const g2 = await guestPage(); await g2.locator('#bk-rules').scrollIntoViewIfNeeded(); await g2.waitForFunction(() => (document.querySelector('.hr-poster img')?.naturalWidth ?? 0) > 0).catch(() => {});
  check('the designed picture shows on the guest’s page itself', await g2.locator('.hr-poster img').evaluate((e) => e.naturalWidth === 600 && e.clientWidth > 250)); const words = g2.getByText('Read the 15 rules as text'); await words.click(); check('with the written rules one press away', await g2.locator('#bk-rules').getByText('No pets').isVisible());
  await file.setInputFiles({ name: 'rules.pdf', mimeType: 'application/pdf', buffer: pdf }); await page.locator('.rule-sheet').waitFor({ state: 'detached' }); const g3 = await guestPage(); const card = g3.locator('#bk-rules a[href$="house-rules"]'); check('a PDF is offered as a link, above the signs', await card.isVisible() && await g3.locator('.hr-board li').count() === 6); const got = await g3.request.get(`${BASE}${await card.getAttribute('href')}`); check('and opens as a PDF', got.ok() && /pdf/.test(got.headers()['content-type']));
  // 5. leaving something typed asks first, by the branch picker and by the menu
  let asked = 0; let answer = false; page.on('dialog', (d) => { asked++; void (answer ? d.accept() : d.dismiss()); }); const top = page.locator('.topbar select'); const other = await top.locator('option').evaluateAll((o, me) => o.map((x) => x.value).find((x) => x && x !== me), branch.id); const terms1 = page.getByLabel(`Terms and conditions of ${branch.name}`);
  await terms1.fill('Half written'); await top.selectOption(other); await page.waitForTimeout(300); check('changing the branch asks first, and No keeps what was typed', asked === 1 && await terms1.inputValue() === 'Half written' && await top.inputValue() === branch.id);
  await mainNav(page).getByText('Rooms', { exact: true }).click(); await page.waitForTimeout(300); check('so does the menu', asked === 2 && await terms1.isVisible());
  answer = true; await top.selectOption(other); await page.waitForFunction((n) => !document.querySelector('main h2')?.textContent.includes(n), branch.name); check('Yes turns the same screen to the other branch', asked === 3 && /tab=guestinfo/.test(page.url()) && await page.getByText('Not saved yet').count() === 0);
  await top.selectOption(branch.id); await terms1.waitFor(); check('and nothing half written was stored', asked === 3 && await terms1.inputValue() === TERMS);
  // 6. two people at once: the second does not wipe the first one's terms
  const v2 = (await own.get(`${P}/guest-info`)).version; await own.patch(P, { terms: `Written by a colleague ${stamp}`, version: v2 }); await page.getByLabel(`Terms and conditions of ${branch.name}`).fill('Mine'); await page.getByRole('button', { name: 'Save guest information' }).click(); await page.getByText('Someone else changed this.', { exact: false }).waitFor().catch(() => {});
  check('terms changed by a colleague meanwhile are not overwritten', (await own.get(`${P}/guest-info`)).terms === `Written by a colleague ${stamp}` && await page.getByText('Not saved yet').isVisible());
} finally {
  const now = await own.get(`${P}/guest-info`); if (now.houseRulesFile) await own.call('DELETE', `${P}/guest-info/house-rules`); await own.put(`${P}/guest-info`, { ...keepOf(was), rules: was.rules }); await own.patch(P, { terms: was.terms, version: (await own.get(`${P}/guest-info`)).version });
  await own.post(`${P}/reservations/${stay.id}/cancel`, { reason: 'browser test', reasonCode: 'OTHER' }).catch((e) => console.log('could not cancel the test booking:', e.message)); await browser.close();
}
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
