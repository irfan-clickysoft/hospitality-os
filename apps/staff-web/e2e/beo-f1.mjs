// Browser test, Phase 2 F1 slice 3: the banquet event order (21.16). A wedding has its mehndi in a hall, a dinner for 150 at it with a note for
// the kitchen, and an agenda line. On the event its BEO is not issued yet; opened, it lists the function, the agenda and the food. The kitchen
// and the AV team are given their instructions, and revision 1 is issued and saved as a PDF on A4 under the branch's letterhead: with prices
// for the client, and without them for the kitchen. The AV instruction changes: the BEO says what changed since revision 1, and revision 2 is
// issued; revision 1 can still be read as it was issued. The client's signature on revision 2 is recorded, and the event says so. In Urdu on a
// phone the BEO reads in Urdu and fits. Nothing is charged, so the demo is put back whole: the event and all of it, the menu and the hall go.
import { chromium } from 'playwright';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { session, addDays, setLang, BASE, PASSWORD } from './lib.mjs';

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const shots = process.env.SHOTS ?? '.'; const stamp = Date.now().toString().slice(-6);
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${more}`)); if (!cond) fail.push(name); };
const seen = (loc, ms = 10000) => loc.first().waitFor({ timeout: ms }).then(() => true).catch(() => false);
const audit = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const r = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'] } }));
  const bad = r.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  check(`accessible: ${name}`, !bad.length, bad.map((v) => `${v.id}: ${v.nodes.slice(0, 2).map((n) => n.target.join(' ')).join(' | ')}`).join('; '));
  const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth); check(`no sideways scrolling: ${name}`, wide <= 1, `${wide}px`);
};
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const pdfInfo = (f) => { const s = execFileSync('pdfinfo', [f]).toString(); return { pages: Number(/Pages:\s+(\d+)/.exec(s)[1]), size: /Page size:\s+([\d.]+) x ([\d.]+)/.exec(s).slice(1).map(Number) }; };
const pdfText = (f) => execFileSync('pdftotext', ['-layout', f, '-']).toString().replace(/\s+/g, ' ');

const OWNER = 'owner@sunset.local';
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
const prop = (await own.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')); const pid = prop.id; const P = `/v1/properties/${pid}`;
const bd = (await own.get(`${P}/night-audit/status`)).businessDate;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: prop.timezone ?? 'Asia/Karachi', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const HALL = `Lawn ${stamp}`; const NAME = `Khan wedding ${stamp}`; const DINNER = `Wedding dinner ${stamp}`;
const first = addDays(bd, 10), last = addDays(bd, 11);
const hall = await own.post(`${P}/spaces`, { name: HALL, halfDay: '150000', fullDay: '250000' });
await own.put(`${P}/spaces/${hall.id}/setups`, { setups: [{ style: 'BANQUET', capacity: 300 }] });
const menu = await own.post(`${P}/catering-menus`, { name: DINNER, nameUr: 'شادی کا کھانا', meal: 'DINNER', courses: ['Chicken karahi', 'Mutton biryani', 'Kheer'], pricePerHead: '2500' });
const event = await own.post(`${P}/events`, { name: NAME, kind: 'WEDDING', contactName: 'Mr Khan', contactPhone: '03001234567', firstDate: first, lastDate: last, expectedGuests: 200 });
process.on('exit', () => {                                                                      // whatever happens, the demo is put back
  psql(`DELETE FROM event_beo WHERE event_id = '${event.id}'; DELETE FROM event_instruction WHERE event_id = '${event.id}';
    DELETE FROM event_fnb WHERE event_id = '${event.id}'; DELETE FROM event_package_line WHERE event_id = '${event.id}'; DELETE FROM event_agenda_item WHERE event_id = '${event.id}';
    DELETE FROM space_booking WHERE event_id = '${event.id}' OR space_id = '${hall.id}'; DELETE FROM event WHERE id = '${event.id}';
    DELETE FROM folio WHERE id = '${event.bill.folioId}' AND NOT EXISTS (SELECT 1 FROM folio_posting p WHERE p.folio_id = folio.id) AND NOT EXISTS (SELECT 1 FROM payment p WHERE p.folio_id = folio.id);
    DELETE FROM space WHERE id = '${hall.id}'; DELETE FROM catering_menu WHERE id = '${menu.id}';
    DELETE FROM property_counter WHERE property_id = '${pid}' AND name = 'event' AND NOT EXISTS (SELECT 1 FROM event WHERE property_id = '${pid}')`);
});
const mehndi = await own.post(`${P}/events/${event.id}/functions`, { spaceId: hall.id, title: 'Mehndi', date: first, startTime: '19:00', endTime: '23:00', pricing: 'HALF_DAY', setupStyle: 'BANQUET', attendees: 200 });
await own.post(`${P}/events/${event.id}/fnb`, { date: first, serveAt: '21:00', menuId: menu.id, quantity: 150, functionId: mehndi.id, note: '20 vegetarian' });
await own.post(`${P}/events/${event.id}/agenda`, { date: first, startTime: '19:30', title: 'Arrival of the bride', functionId: mehndi.id });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const go = async (page, h) => { await page.evaluate((x) => { window.location.hash = x; }, h); await page.waitForTimeout(700); };
try {
  const signIn = async (viewport = { width: 1366, height: 1000 }) => {
    const page = await (await browser.newContext({ viewport })).newPage();
    page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
    await page.goto(BASE);
    await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(OWNER); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
    await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
    const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
    return page;
  };
  const page = await signIn();

  // 1. The BEO before it is issued: made from the event
  await go(page, '/reservations?tab=events');
  await page.getByRole('button', { name: NAME }).click();
  const ev = page.getByRole('dialog', { name: new RegExp(`^${NAME}`) });
  check('the event says its BEO is not issued yet', await seen(ev.getByText('Not issued yet', { exact: true })));
  await ev.getByRole('button', { name: 'Banquet event order (BEO)' }).click();
  const beo = page.getByRole('dialog', { name: `Banquet event order · ${event.number}` });
  check('the BEO is a draft, not issued', await seen(beo.getByText(`${event.number} · Draft, not issued`)));
  const fnRow = beo.locator('tr', { hasText: 'Mehndi' }).first();
  check('the function is on it with its hall, setup, people and price', await seen(fnRow.getByText(HALL)) && await seen(fnRow.getByText('Banquet')) && await seen(fnRow.getByText('200', { exact: true })) && await seen(fnRow.getByText('PKR 150,000')));
  check('the agenda is on it', await seen(beo.locator('tr', { hasText: 'Arrival of the bride' }).getByText('19:30')));
  const dRow = beo.locator('tr', { hasText: DINNER });
  check('the dinner is on it with its dishes, covers and the kitchen’s note', await seen(dRow.getByText('Chicken karahi · Mutton biryani · Kheer')) && await seen(dRow.getByText('150', { exact: true }))
    && await seen(dRow.getByText('For the kitchen: 20 vegetarian')) && await seen(dRow.getByText('PKR 375,000')));
  check('what it all comes to', await seen(beo.locator('tr', { hasText: 'In all, before tax' }).getByText('PKR 525,000')));

  // 2. What each department is asked to do
  await beo.getByRole('button', { name: 'Add an instruction' }).click();
  await beo.getByRole('combobox', { name: 'Department' }).selectOption('KITCHEN');
  await beo.getByRole('combobox', { name: 'For' }).selectOption({ label: `${first} · Mehndi` });
  await beo.getByRole('textbox', { name: 'Instruction' }).fill('Live BBQ station by the lawn door');
  await audit(page, 'adding an instruction');
  await beo.getByRole('button', { name: 'Save', exact: true }).click();
  check('the kitchen’s instruction is on the BEO under Kitchen, for the mehndi', await seen(beo.locator('dd', { hasText: 'Live BBQ station by the lawn door' }).getByText('Mehndi:')) && await seen(beo.locator('dt', { hasText: 'Kitchen' })));
  await beo.getByRole('button', { name: 'Add an instruction' }).click();
  await beo.getByRole('combobox', { name: 'Department' }).selectOption('AV');
  await beo.getByRole('textbox', { name: 'Instruction' }).fill('Two cordless microphones and the DJ console');
  await beo.getByRole('button', { name: 'Save', exact: true }).click();
  check('the AV instruction is for the whole event', await seen(beo.locator('dt', { hasText: 'Sound, lights and screens' })) && await seen(beo.locator('li', { hasText: 'Two cordless microphones and the DJ console' })));

  // 3. Revision 1
  await beo.getByRole('button', { name: 'Issue revision 1' }).click();
  await beo.getByLabel('What changed (optional)').fill('First issue to the kitchen');
  await beo.getByRole('button', { name: 'Issue revision 1' }).click();
  check('revision 1 is issued and the BEO is up to date with it', await seen(beo.getByText('Up to date with revision 1.')) && await seen(beo.getByText(`${event.number} · Revision 1`)));
  check('the BEO says who issued it', await seen(beo.locator('.beo-doc').getByText(/Revision 1, issued .+ by .+“First issue to the kitchen”/)));
  await audit(page, 'the BEO, revision 1');
  await page.screenshot({ path: `${shots}/f1b-beo.png`, fullPage: true });
  const withPrices = `${shots}/f1b-beo-prices.pdf`;
  await page.pdf({ path: withPrices, preferCSSPageSize: true });
  const info = pdfInfo(withPrices); const txt = pdfText(withPrices);
  check('the PDF is on A4', Math.abs(info.size[0] - 595) < 3 && Math.abs(info.size[1] - 842) < 3, info.size.join(' x '));
  check('the PDF has the branch’s letterhead and the BEO’s revision', txt.includes('Sunset BnB Boulevard') && txt.includes('Banquet event order') && txt.includes(`${event.number} · Revision 1`), txt.slice(0, 300));
  check('the PDF has the function, the food, the instructions and the prices', ['Mehndi', HALL, DINNER, 'For the kitchen: 20 vegetarian', 'Live BBQ station by the lawn door', 'Sound, lights and screens', 'PKR 525,000'].every((s) => txt.includes(s)),
    ['Mehndi', HALL, DINNER, 'For the kitchen: 20 vegetarian', 'Live BBQ station by the lawn door', 'Sound, lights and screens', 'PKR 525,000'].filter((s) => !txt.includes(s)).join(', '));
  check('the PDF has lines for the client and the hotel to sign', txt.includes('Agreed for the client') && txt.includes('For the hotel'));
  check('the PDF has none of the screen’s controls', !txt.includes('Issue revision') && !txt.includes('Prices on the copy') && !txt.includes('Add an instruction'));
  await beo.getByLabel('Prices on the copy').uncheck();
  const kitchen = `${shots}/f1b-beo-kitchen.pdf`;
  await page.pdf({ path: kitchen, preferCSSPageSize: true });
  const kt = pdfText(kitchen);
  check('the kitchen’s copy has no prices', !kt.includes('PKR') && !kt.includes('In all, before tax') && kt.includes(DINNER) && kt.includes('Live BBQ station by the lawn door'), kt.slice(0, 200));
  await beo.getByLabel('Prices on the copy').check();

  // 4. A change, and revision 2
  await beo.getByRole('button', { name: 'Change Two cordless microphones and the DJ console' }).click();
  await beo.getByRole('textbox', { name: 'Instruction' }).fill('Three cordless microphones and the DJ console');
  await beo.getByRole('button', { name: 'Save', exact: true }).click();
  check('the BEO says what changed since revision 1', await seen(beo.getByText('Changed since revision 1: Instructions for each department')));
  check('the changed section is marked', await seen(beo.getByRole('heading', { name: /Instructions for each department\s*Changed/ })));
  await beo.getByRole('button', { name: 'Issue revision 2' }).click();
  await beo.getByLabel('What changed (optional)').fill('Three microphones');
  await beo.getByRole('button', { name: 'Issue revision 2' }).click();
  check('revision 2 is issued', await seen(beo.getByText('Up to date with revision 2.')));
  await beo.getByRole('combobox', { name: 'Show' }).selectOption({ label: 'Revision 1 as issued' });
  check('revision 1 can be read as it was issued', await seen(beo.getByText(`${event.number} · Revision 1`)) && await seen(beo.locator('li', { hasText: 'Two cordless microphones and the DJ console' })));
  await beo.getByRole('combobox', { name: 'Show' }).selectOption({ label: 'Revision 2 as issued' });
  check('revision 2 names what changed', await seen(beo.locator('.beo-doc').getByText(/Revision 2, issued .+ changed since the revision before: Instructions for each department/)));
  await beo.getByRole('combobox', { name: 'Show' }).selectOption({ label: 'As it stands now' });

  // 5. The client signs revision 2
  await beo.getByRole('button', { name: 'Record the client’s signature on revision 2' }).click();
  check('the signature form has the contact and today', (await beo.getByLabel('Signed by').inputValue()) === 'Mr Khan' && (await beo.getByLabel('On', { exact: true }).inputValue()) === today);
  await beo.getByRole('button', { name: 'Record the client’s signature on revision 2' }).click();
  check('the BEO shows who signed it and when', await seen(beo.locator('.beo-sign').getByText(`Signed by Mr Khan on ${today}`)));
  await beo.locator('.sheet-head button.icon').first().click();
  check('the event says revision 2 is signed', await seen(ev.getByText('Revision 2, signed by Mr Khan')));
  await ev.locator('.sheet-head button.icon').first().click();

  // 6. In Urdu on a phone
  const phone = await signIn({ width: 390, height: 844 });
  await setLang(phone, 'ur');
  await go(phone, '/reservations?tab=events');
  await phone.getByRole('button', { name: NAME }).click();
  const evUr = phone.getByRole('dialog', { name: new RegExp(`^${NAME}`) });
  await evUr.getByRole('button', { name: 'بینکوئٹ ایونٹ آرڈر (BEO)' }).click();
  const beoUr = phone.getByRole('dialog', { name: `بینکوئٹ ایونٹ آرڈر · ${event.number}` });
  check('the BEO reads in Urdu', await seen(beoUr.getByRole('heading', { name: 'کھانا اور مشروبات' })) && await seen(beoUr.getByRole('heading', { name: 'ہر شعبے کے لیے ہدایات' }))
    && await seen(beoUr.locator('dt', { hasText: 'کچن' })) && await seen(beoUr.getByText('شادی کا کھانا')) && await seen(beoUr.getByText(`${event.number} · ترمیم 2`)));
  await audit(phone, 'the BEO in Urdu on a phone');
  await phone.screenshot({ path: `${shots}/f1b-beo-ur.png`, fullPage: true });
  const ur = `${shots}/f1b-beo-ur.pdf`;
  await phone.pdf({ path: ur, preferCSSPageSize: true });
  check('the Urdu BEO saves as a PDF on A4', Math.abs(pdfInfo(ur).size[0] - 595) < 3);
  await beoUr.locator('.sheet-head button.icon').first().click();
  await evUr.locator('.sheet-head button.icon').first().click();
  await setLang(phone, 'en');
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
}
const posted = psql(`SELECT count(*) FROM folio_posting WHERE folio_id = '${event.bill.folioId}'`);
check('nothing was charged on the demo', posted === '0', posted);
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
