// Browser test: each branch is its own. The property page always shows the branch picked at the top, however it is reached; the details, common areas and room
// pictures written for one branch are saved on that branch and seen by its guests only. It tidies up after itself.
// Run against the running stack:  node e2e/branches.mjs [shots-dir]   (from apps/staff-web; owner@sunset.local)
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { session, book, addDays, mainNav, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.argv[2]; const fail = []; const check = (name, cond, more = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ` ${more}`}`); if (!cond) fail.push(name); };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'); const pic = (n) => ({ name: `${n}.png`, mimeType: 'image/png', buffer: PNG });
const stamp = Date.now().toString().slice(-6);
const own = await session('owner@sunset.local'); const props = (await own.get('/v1/me/properties')).items; const by = (w) => props.find((p) => p.name.endsWith(w)); const [BLVD, CREEK, RAMNA] = ['Boulevard', 'Creek', 'Ramna'].map(by); const at = (p) => `/v1/properties/${p.id}`;
const AREA = `Study corner ${stamp}`;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage(); page.setDefaultTimeout(8000);
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await mainNav(page).waitFor();
const top = page.locator('.topbar select'); const h2 = page.locator('#h-setup'); const admin = () => mainNav(page).getByText('Administration').click(); const go = (h) => page.evaluate((x) => { window.location.hash = x; }, h);
const both = async (name, p) => { await h2.filter({ hasText: p.name }).waitFor().catch(() => {}); const picked = await top.evaluate((e) => e.value); check(name, (await h2.innerText()) === p.name && picked === p.id, `page: ${await h2.innerText()}, top: ${props.find((x) => x.id === picked)?.name}`); };
const audit = async (name) => { await page.waitForTimeout(300); await page.addScriptTag({ content: AXE }); const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] } })); const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical'); for (const v of bad) console.log(`   ${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`); check(`${name}: passes the accessibility checks`, bad.length === 0); };

// 1. the page and the picker agree, whichever way the branch is changed
await go('/admin?tab=properties'); await page.locator('ul.queue').getByText(BLVD.name).click(); await both('opening Boulevard from the list', BLVD);
await top.selectOption(RAMNA.id); await both('the picker turns the open page to Ramna', RAMNA);
await mainNav(page).getByText('Today').click(); await top.selectOption(CREEK.id); await page.waitForTimeout(300); await admin();
check('changing the branch elsewhere: Administration does not bring back Ramna’s page', await page.locator('ul.queue').first().waitFor().then(() => true, () => false) && await h2.count() === 0);
await page.locator('ul.queue').getByText(BLVD.name).click(); await both('opening Boulevard while Creek is at the top moves the top to Boulevard', BLVD);
await page.locator('.branchrow').getByRole('link', { name: 'Creek' }).click(); await both('the branch row moves to Creek', CREEK);
await page.goBack(); await both('Back returns to Boulevard, top and page', BLVD);
await page.keyboard.press('Control+k'); await page.locator('.cp input').fill('Ramna'); await page.locator('#cp-list').getByRole('option', { name: /Ramna/ }).click(); await both('the command palette turns the page to Ramna', RAMNA);

// 2. what is typed on one branch is saved on that branch
const before = Object.fromEntries(await Promise.all(props.map(async (p) => [p.id, (await own.get(`${at(p)}/setup-status`)).property])));
await top.selectOption(CREEK.id); await both('on Creek', CREEK);
await page.getByLabel('City', { exact: true }).fill(`Creek City ${stamp}`); await page.locator('section[aria-labelledby="h-det"] > .actions').getByRole('button', { name: 'Save details' }).click(); await page.getByText(`Saved for ${CREEK.name}`).waitFor();
const after = Object.fromEntries(await Promise.all(props.map(async (p) => [p.id, (await own.get(`${at(p)}/setup-status`)).property])));
check('a detail typed for Creek is saved on Creek only', after[CREEK.id].city === `Creek City ${stamp}` && after[BLVD.id].city === before[BLVD.id].city && after[BLVD.id].version === before[BLVD.id].version && after[RAMNA.id].version === before[RAMNA.id].version);
await page.goto(`${BASE}/#/admin?tab=guestinfo`); await page.getByRole('heading', { name: `Guest information · ${CREEK.name}` }).waitFor(); await page.getByLabel(`Terms and conditions of ${CREEK.name}`).fill(`1. Identity\nEvery adult shows a CNIC ${stamp}.\n2. Damage\nCharged to the guest.\n- Key card: PKR 1,000`);
await page.getByRole('button', { name: 'Save guest information' }).click(); await page.getByText('Saved. Guests see it straight away.').waitFor(); const written = Object.fromEntries(await Promise.all(props.map(async (p) => [p.id, (await own.get(`${at(p)}/setup-status`)).property.terms])));
check('and so are its terms and conditions', written[CREEK.id].includes(stamp) && written[BLVD.id] === before[BLVD.id].terms && written[RAMNA.id] === before[RAMNA.id].terms);
await top.selectOption(RAMNA.id); await page.getByRole('heading', { name: `Guest information · ${RAMNA.name}` }).waitFor(); check('Guest information turns to Ramna and does not show Creek’s terms', (await page.getByLabel(`Terms and conditions of ${RAMNA.name}`).inputValue()) === (before[RAMNA.id].terms ?? ''));
await top.selectOption(CREEK.id); await page.goto(`${BASE}/#/admin?tab=properties&p=${CREEK.id}`); await both('back on Creek', CREEK);

// 3. a common area with its pictures
await page.getByRole('tab', { name: 'Common areas and photos' }).click(); await page.getByRole('button', { name: 'Add a common area' }).click();
const panel = page.getByRole('dialog'); await panel.getByLabel(/^Name ·/).fill(AREA); await panel.getByLabel('Description').fill('Two desks by the window.'); await panel.getByLabel('How many people').fill('4'); await panel.getByLabel('Open hours').fill('8 AM to 10 PM');
await panel.getByRole('button', { name: 'Save, then add pictures' }).click(); await panel.getByRole('button', { name: 'Add pictures or videos' }).waitFor();
await panel.locator('input[type=file]').setInputFiles([pic('a'), pic('b')]); await panel.locator('.media-tile').nth(1).waitFor(); check('the common area stays open and takes two pictures at once', await panel.locator('.media-tile').count() === 2);
await panel.getByRole('button', { name: 'Remove', exact: true }).last().click(); await page.waitForFunction(() => document.querySelectorAll('.media-tile').length === 1).catch(() => {}); check('a removed picture goes from the screen at once', await panel.locator('.media-tile').count() === 1);
await audit('common area panel'); if (shots) await page.screenshot({ path: `${shots}/area-panel.png` });
await panel.locator('.panel-foot').getByRole('button', { name: 'Close' }).click(); await panel.waitFor({ state: 'hidden' });
const row = page.locator('.feat-row', { hasText: AREA }); check('it is on Creek’s list with its number of pictures', /Up to 4 people/.test(await row.innerText()) && /1 picture/.test(await row.innerText()));
await audit('common areas'); if (shots) await page.screenshot({ path: `${shots}/areas.png`, fullPage: true });
await top.selectOption(BLVD.id); await both('to Boulevard, on the same part', BLVD); await page.locator('#h-feat').waitFor(); await page.waitForTimeout(500);
check('Boulevard’s list does not have Creek’s common area', await page.locator('.feat-row', { hasText: AREA }).count() === 0 && await page.locator('#h-feat').isVisible());
await top.selectOption(CREEK.id); await both('back to Creek', CREEK);

// 4. one room of its own
const rooms = (await own.get(`${at(CREEK)}/rooms`)).items; const types = (await own.get(`${at(CREEK)}/room-types`)).items; const bd = (await own.get(`${at(CREEK)}/today`)).businessDate;
const type = types.find((x) => x.code === 'EXE'); const room = rooms.find((r) => r.roomTypeId === type.id && r.status === 'ACTIVE' && r.pictures === 0); if (!room) throw new Error('needs an Executive room at Creek without pictures of its own');
await page.getByRole('tab', { name: 'Rooms and photos' }).click(); await page.getByRole('button', { name: new RegExp(`^Room ${room.number}\\b`) }).click();
await panel.getByLabel(/^Size/).fill('41'); await panel.getByLabel('About this room').fill('Corner room over the garden.'); await panel.locator('input[type=file]').setInputFiles(pic('room')); await panel.locator('.media-tile').first().waitFor(); await audit('room panel'); if (shots) await page.screenshot({ path: `${shots}/room-panel.png` });
await panel.getByRole('button', { name: 'Save', exact: true }).click(); await panel.waitFor({ state: 'hidden' }); const line = page.getByRole('button', { name: new RegExp(`^Room ${room.number}\\b`) }); await line.filter({ hasText: '41 m²' }).waitFor().catch(() => {});
check('the room shows its own size and picture', /41 m²/.test(await line.innerText()) && /1 picture/.test(await line.innerText())); await audit('rooms'); if (shots) await page.screenshot({ path: `${shots}/rooms.png`, fullPage: true });

// 5. what the guests see: Creek's guest given that room, and a guest of Boulevard
let day = addDays(bd, 40 + (Number(stamp) % 200)), mine; const link = async (p, b) => (await own.get(`${at(p)}/reservations/${b.id}/guest-link`)).token; const done = [];
for (let k = 0; ; k += 1) {                                                                                    // nights on which nobody else has the room
  mine = await book(own, CREEK.id, { name: `Branch Look ${stamp}${k}`, phone: `0300${stamp}${k}`, arrival: day, type: 'EXE' }); done.push([CREEK, mine.id]);
  try { await own.put(`${at(CREEK)}/reservations/${mine.id}/rooms/${mine.line}/assignment`, { roomId: room.id }); break; } catch (e) { if (e.code !== 'ROOM_NOT_FREE' || k > 4) throw e; day = addDays(day, 5); }
}
const other = await book(own, BLVD.id, { name: `Branch Other ${stamp}`, phone: `0301${stamp}7`, arrival: day, type: 'EXE' }); done.push([BLVD, other.id]);
const guest = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(); guest.setDefaultTimeout(8000); guest.on('pageerror', (e) => fail.push(`guest pageerror ${e.message}`));
await guest.goto(`${BASE}/#/b/${await link(CREEK, mine)}`); await guest.locator('#bk-hotel').waitFor(); const hotel = guest.locator('#bk-hotel li', { hasText: AREA }); const text = await hotel.innerText();
check('Creek’s guest sees the common area, for how many and when', text.includes('Up to 4 people') && text.includes('8 AM to 10 PM') && text.includes('Two desks by the window.')); check('with its picture, which opens large', await hotel.locator('.bk-shot').click().then(() => guest.locator('.bk-viewer').waitFor()).then(() => true, () => false)); await guest.keyboard.press('Escape');
const r1 = await guest.locator('#bk-rooms').innerText(); check('and their own room’s size and words', r1.includes('41 m²') && r1.includes('Corner room over the garden.')); check('nothing runs off the side', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
const terms = guest.locator('.gb-terms'); check('Creek’s terms are in titles and points, word for word', (await terms.locator('h4').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ')).join('|') === '1. Identity|2. Damage' && (await terms.innerText()).includes(`Every adult shows a CNIC ${stamp}.`) && await terms.locator('li').count() === 1);
await guest.goto('about:blank'); await guest.goto(`${BASE}/#/b/${await link(BLVD, other)}`); await guest.locator('.bk-ticket').waitFor(); const theirs = await guest.locator('main').innerText(); check('Boulevard’s guest sees none of it', !theirs.includes(AREA) && !theirs.includes(stamp + '.'));

// tidy up: the common area by hand, the rest through the API
await page.getByRole('tab', { name: 'Common areas and photos' }).click(); await page.locator('.feat-row', { hasText: AREA }).locator('.qrow').click(); await panel.getByRole('button', { name: 'Remove from the list' }).click(); await panel.locator('.inlineconfirm').getByRole('button', { name: 'Remove from the list' }).click(); await panel.waitFor({ state: 'hidden' });
await page.waitForFunction((n) => !document.body.innerText.includes(n), AREA).catch(() => {}); check('the common area comes off the list', await page.locator('.feat-row', { hasText: AREA }).count() === 0);
for (const m of (await own.get(`${at(CREEK)}/media/room/${room.id}`)).items) await own.call('DELETE', `${at(CREEK)}/media/room/${room.id}/${m.id}`);
const now = (await own.get(`${at(CREEK)}/rooms`)).items.find((r) => r.id === room.id); await own.patch(`${at(CREEK)}/rooms/${room.id}`, { sizeSqm: room.sizeSqm, description: room.description, version: now.version });
const last = (await own.get(`${at(CREEK)}/setup-status`)).property; await own.patch(at(CREEK), { city: before[CREEK.id].city, terms: before[CREEK.id].terms, version: last.version });

for (const [p, id] of done) await own.post(`${at(p)}/reservations/${id}/cancel`, { reason: 'browser test', reasonCode: 'OTHER' }).catch((e) => console.log(`(left a test booking: ${e.message})`));

await browser.close(); console.log(fail.length ? `\n${fail.length} FAILED:\n- ${fail.join('\n- ')}` : '\nall branch checks pass'); process.exit(fail.length ? 1 : 0);
