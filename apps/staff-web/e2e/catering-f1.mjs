// Browser test, Phase 2 F1 slice 2: catering menus priced per head (21.11), the food and drink an event needs (21.12), and events sold as
// packages at a price per person (21.10). The owner sets up two menus and a wedding package (the hall, the dinner menu, welcome drinks) in Menus
// and packages. A wedding is sold on the package for 200 guests: its dinner goes on the food list as part of the package, and it cannot be
// charged before its first day. A function is added inside the package: the hall charges nothing of its own. Hi-tea for 150 is added on the
// second day with a note for the kitchen, and a cake by the piece; the hi-tea is raised to 180, the cake taken off, and the package's dinner
// moved into the function. The estimate adds it up. In Urdu on a phone the food and the package read in Urdu and fit. Nothing is charged, so
// the demo is put back whole: the event, its function, food, package lines and bill, the menus, the package and the hall go.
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

const OWNER = 'owner@sunset.local';
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
const pid = (await own.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await own.get(`${P}/night-audit/status`)).businessDate;
const HALL = `Lawn ${stamp}`; const NAME = `Khan wedding ${stamp}`; const DINNER = `Wedding dinner ${stamp}`; const TEA = `Hi-tea ${stamp}`; const GOLD = `Gold wedding ${stamp}`;
const first = addDays(bd, 10), last = addDays(bd, 11);
const hall = await own.post(`${P}/spaces`, { name: HALL, halfDay: '150000', fullDay: '250000' });
await own.put(`${P}/spaces/${hall.id}/setups`, { setups: [{ style: 'BANQUET', capacity: 300 }] });
const event = await own.post(`${P}/events`, { name: NAME, kind: 'WEDDING', contactName: 'Mr Khan', contactPhone: '03001234567', firstDate: first, lastDate: last, expectedGuests: 200 });
process.on('exit', () => {                                                                      // whatever happens, the demo is put back
  psql(`DELETE FROM event_fnb WHERE event_id = '${event.id}'; DELETE FROM event_package_line WHERE event_id = '${event.id}'; DELETE FROM event_agenda_item WHERE event_id = '${event.id}';
    DELETE FROM space_booking WHERE event_id = '${event.id}' OR space_id = '${hall.id}'; DELETE FROM event WHERE id = '${event.id}';
    DELETE FROM folio WHERE id = '${event.bill.folioId}' AND NOT EXISTS (SELECT 1 FROM folio_posting p WHERE p.folio_id = folio.id) AND NOT EXISTS (SELECT 1 FROM payment p WHERE p.folio_id = folio.id);
    DELETE FROM space WHERE id = '${hall.id}';
    DELETE FROM event_package WHERE property_id = '${pid}' AND name LIKE '% ${stamp}'; DELETE FROM catering_menu WHERE property_id = '${pid}' AND name LIKE '% ${stamp}';
    DELETE FROM property_counter WHERE property_id = '${pid}' AND name = 'event' AND NOT EXISTS (SELECT 1 FROM event WHERE property_id = '${pid}')`);
});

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

  // 1. Menus priced per head
  await go(page, '/reservations?tab=events');
  await page.getByRole('button', { name: 'Menus and packages' }).click();
  const cat = page.getByRole('dialog', { name: 'Menus and packages' });
  check('menus and packages are explained', await seen(cat.getByText(/priced per head, and the event packages sold at a price per person/)));
  await cat.getByRole('button', { name: 'New menu' }).click();
  await cat.getByLabel('Menu name').fill(DINNER); await cat.getByRole('combobox', { name: /^Meal/ }).selectOption('DINNER');
  await cat.getByLabel('Price per head').fill('2500'); await cat.getByLabel('What is served').fill('Chicken karahi\nMutton biryani\nKheer');
  await cat.getByLabel(/smallest number/).fill('100');
  await audit(page, 'new menu');
  await cat.getByRole('button', { name: 'Save' }).click();
  const dm = cat.locator('li', { hasText: DINNER });
  check('the menu shows its price per head, meal, smallest number and dishes', await seen(dm.getByText('PKR 2,500 per head')) && await seen(dm.getByText('Dinner · from 100 covers')) && await seen(dm.getByText('Chicken karahi · Mutton biryani · Kheer')));
  await cat.getByRole('button', { name: 'New menu' }).click();
  await cat.getByLabel('Menu name').fill(TEA); await cat.getByRole('combobox', { name: /^Meal/ }).selectOption('HI_TEA'); await cat.getByLabel('Price per head').fill('800');
  await cat.getByRole('button', { name: 'Save' }).click();
  check('a second menu is listed', await seen(cat.locator('li', { hasText: TEA }).getByText('PKR 800 per head')));

  // 2. A package at a price per person
  await cat.getByRole('button', { name: 'New package' }).click();
  await cat.getByLabel('Package name').fill(GOLD); await cat.getByLabel(/Sold for at least/).fill('150');
  const part = (n) => cat.getByRole('group', { name: `Part ${n}` });
  await part(1).getByLabel('Name').fill('Hall and decor'); await part(1).getByLabel('Per person').fill('1000');
  await cat.getByRole('button', { name: 'Add a part' }).click();
  await part(2).getByRole('combobox', { name: /^Part/ }).selectOption('MENU');
  const dinnerId = (await own.get(`${P}/catering-menus`)).items.find((m) => m.name === DINNER).id;
  await part(2).getByRole('combobox', { name: /^Menu/ }).selectOption(dinnerId); await part(2).getByLabel('Per person').fill('2500');
  await cat.getByRole('button', { name: 'Add a part' }).click();
  await part(3).getByLabel('Name').fill('Welcome drinks'); await part(3).getByLabel('Per person').fill('200');
  check('each part says what revenue it is charged as, and the price per person adds up', await seen(part(3).getByRole('combobox', { name: /^Charged as/ })) && await seen(cat.getByText('PKR 3,700 per person')));
  await audit(page, 'new package');
  await page.screenshot({ path: `${shots}/f1c-package.png`, fullPage: true });
  await cat.getByRole('button', { name: 'Save' }).click();
  const gp = cat.locator('li', { hasText: GOLD });
  check('the package is listed with its parts and their revenue', await seen(gp.getByText('PKR 3,700 per person')) && await seen(gp.getByText('from 150 guests', { exact: false }))
    && await seen(gp.getByText(/Hall and decor/)) && await seen(gp.locator('li', { hasText: DINNER }).getByText(/food and drink/)));
  await cat.locator('.sheet-head button.icon').first().click();

  // 3. The wedding sold on the package
  await page.reload(); await page.waitForTimeout(800);
  await go(page, '/reservations?tab=events');
  await page.getByRole('button', { name: NAME }).click();
  const ev = page.getByRole('dialog', { name: new RegExp(`^${NAME} · `) });
  check('the wedding is not on a package yet', await seen(ev.getByText(/Not sold on a package/)));
  await ev.getByRole('button', { name: 'Sell on a package' }).click();
  const goldId = (await own.get(`${P}/event-packages`)).items.find((x) => x.name === GOLD).id;
  await ev.getByRole('combobox', { name: /^Package/ }).selectOption(goldId);
  check('the guests expected are offered, and the total shown', await ev.getByLabel('Guests guaranteed').inputValue() === '200' && await seen(ev.getByText('Package total: PKR 740,000')));
  await ev.locator('.actions').getByRole('button', { name: 'Sell on a package' }).click();
  check('the package is on the wedding for 200, the hall included', await seen(ev.getByText(/200 × PKR 3,700 = PKR 740,000/)) && await seen(ev.getByText('200 guests guaranteed · the hall is included')));
  check('the package’s dinner is on the food list, as part of it', await seen(ev.locator('li', { hasText: DINNER }).getByText(/200 covers · in the package/)));
  check('the package cannot be charged before the first day', await ev.getByRole('button', { name: 'Charge the package' }).isDisabled());

  // 4. A function inside the package
  await ev.getByRole('button', { name: 'Add function' }).click();
  await ev.getByLabel('Function', { exact: true }).fill('Baraat');
  await ev.getByRole('combobox', { name: /^Setup/ }).selectOption('BANQUET');
  await ev.getByRole('radio', { name: new RegExp(HALL) }).check();
  const box = ev.getByLabel(`The ${GOLD} package pays for this hall`);
  check('the function is in the package unless unticked', await box.isChecked() && await seen(ev.getByText('The hall charges nothing of its own: the package pays for it.')));
  await ev.locator('.actions').getByRole('button', { name: 'Add function' }).click();
  check('the function is booked in the package', await seen(ev.locator('li', { hasText: 'Baraat' }).getByText(/· in the package/)));

  // 5. Food and drink
  await ev.getByRole('button', { name: 'Add food or drink' }).click();
  const teaId = (await own.get(`${P}/catering-menus`)).items.find((m) => m.name === TEA).id;
  await ev.getByRole('combobox', { name: /^Menu/ }).selectOption(teaId);
  await ev.getByLabel('Date').last().fill(last); await ev.getByRole('textbox', { name: 'Covers' }).fill('150'); await ev.getByLabel('Served at').fill('17:00'); await ev.getByLabel('For the kitchen').fill('20 vegetarian');
  check('what it comes to is shown', await seen(ev.getByText('Comes to PKR 120,000')));
  await audit(page, 'add food');
  await ev.locator('.actions').getByRole('button', { name: 'Add food or drink' }).click();
  const tea = ev.locator('li', { hasText: TEA });
  check('the hi-tea is on the second day with its time and note', await seen(tea.getByText('150 × PKR 800 = PKR 120,000', { exact: false })) && await seen(tea.getByText('20 vegetarian')) && await seen(ev.getByText(last, { exact: true })));
  await ev.getByRole('button', { name: 'Add food or drink' }).click();
  await ev.getByRole('button', { name: 'Something else' }).click();
  await ev.getByRole('textbox', { name: 'What', exact: true }).fill('Wedding cake'); await ev.getByLabel('Price each').fill('15000'); await ev.getByLabel('How many').fill('1');
  await ev.locator('.actions').getByRole('button', { name: 'Add food or drink' }).click();
  check('a cake by the piece is added', await seen(ev.locator('li', { hasText: 'Wedding cake' }).getByText('1 × PKR 15,000 = PKR 15,000', { exact: false })));

  // 6. Plans change
  await tea.getByRole('button', { name: 'Change' }).click();
  await tea.getByRole('textbox', { name: 'Covers' }).fill('180'); await tea.getByRole('button', { name: 'Save' }).click();
  check('the hi-tea is raised to 180', await seen(ev.locator('li', { hasText: TEA }).getByText('180 × PKR 800 = PKR 144,000', { exact: false })));
  await ev.getByRole('button', { name: 'Remove Wedding cake' }).click();
  check('the cake is taken off', await ev.locator('li', { hasText: 'Wedding cake' }).waitFor({ state: 'detached', timeout: 10000 }).then(() => true).catch(() => false));
  const din = ev.locator('li', { hasText: DINNER });
  await din.getByRole('button', { name: 'Change' }).click();
  check('the package’s covers follow its guests', await din.getByRole('textbox', { name: 'Covers' }).isDisabled());
  await din.getByRole('combobox', { name: /^During/ }).selectOption({ label: 'Baraat' }); await din.getByLabel('Served at').fill('21:30');
  await din.getByRole('button', { name: 'Save' }).click();
  check('the dinner is served at the baraat, with it', await seen(ev.locator('li', { hasText: DINNER }).getByText('· Baraat')) && await seen(ev.locator('li', { hasText: DINNER }).getByText('Served and charged when its function is completed.')));
  check('the estimate adds up the halls, the food and the package', await seen(ev.getByText('So far: halls PKR 0 · food and drink PKR 144,000 · package PKR 740,000 · in all PKR 884,000, before tax')));
  await audit(page, 'event with catering');
  await page.screenshot({ path: `${shots}/f1c-event.png`, fullPage: true });
  await ev.locator('.sheet-head button.icon').first().click();

  // 7. In Urdu on a phone
  const phone = await signIn({ width: 390, height: 844 });
  await setLang(phone, 'ur');
  await go(phone, '/reservations?tab=events');
  await phone.getByRole('button', { name: NAME }).click();
  const evUr = phone.getByRole('dialog', { name: new RegExp(`^${NAME}`) });
  check('the food and the package read in Urdu', await seen(evUr.getByRole('heading', { name: 'کھانا پینا' })) && await seen(evUr.getByRole('heading', { name: 'پیکج' }))
    && await seen(evUr.getByText(/200 افراد · پیکج میں/)) && await seen(evUr.getByText('20 vegetarian')));
  await audit(phone, 'catering in Urdu on a phone');
  await phone.screenshot({ path: `${shots}/f1c-event-ur.png`, fullPage: true });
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
