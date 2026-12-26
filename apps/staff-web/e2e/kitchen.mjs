// Browser test: someone who works in the kitchen has three places (Orders, Menu, Recipes & stock) and nothing else. They accept an order, say it is ready and hand it over (only then is it on the bill), see every order,
// ask to sell something that is not on the menu or to charge for it (the head chef or a manager approves or refuses; until then it is not cooked, not on the bill, and the guest cannot be checked out), follow a guest who changes room, mark a dish sold out or say how many are left, and tell maintenance that something is broken. They cannot change a dish or its price; the head chef can. A helper has the orders only; a manager keeps the kitchen where it was. Also in Urdu, on a phone, and accessibility.
// Run after scripts/reset-dev.sh. Needs DATABASE_URL_ADMIN: it adds a cook, a head chef and a helper for the run.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { book, cnic, mainNav, session, setLang, BASE, PASSWORD } from './lib.mjs';
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const psql = (q) => execFileSync('psql', [process.env.DATABASE_URL_ADMIN, '-Atc', q], { encoding: 'utf8' }).trim();
const fail = []; const check = (name, cond, more = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond || !more ? '' : `  [${more}]`)); if (!cond) fail.push(name); };
const seen = (l, ms = 10000) => l.first().waitFor({ timeout: ms }).then(() => true, () => false);
const gone = (l, ms = 10000) => l.first().waitFor({ state: 'detached', timeout: ms }).then(() => true, () => false);
const holds = async (l, value, ms = 10000) => { for (const end = Date.now() + ms; ; await new Promise((ok) => setTimeout(ok, 100))) { if ((await l.first().inputValue({ timeout: 1000 }).catch(() => null)) === value) return true; if (Date.now() > end) return false; } };
const stamp = String(Date.now()).slice(-6); const hira = await session('hira@sunset.local'); const mgr = await session('manager@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`; const bd = (await hira.get(`${P}/today`)).businessDate;
const person = (key, email, name) => psql(`WITH a AS (SELECT * FROM staff_user WHERE email = 'hira@sunset.local' LIMIT 1), u AS (INSERT INTO staff_user (tenant_id, email, full_name, password_hash, status, preferred_locale) SELECT tenant_id, '${email}', '${name}', password_hash, 'ACTIVE', 'en' FROM a RETURNING id, tenant_id)
  INSERT INTO role_assignment (tenant_id, user_id, role_id, scope_type, scope_id) SELECT u.tenant_id, u.id, r.id, 'PROPERTY', '${pid}' FROM u JOIN role r ON r.tenant_id = u.tenant_id AND r.key = '${key}'`);
const COOK = `cook${stamp}@sunset.local`, HELPER = `helper${stamp}@sunset.local`, CHEF = `chef${stamp}@sunset.local`; person('kitchen_cook', COOK, 'Rashid Mehmood'); person('head_chef', CHEF, 'Nadia Aslam'); person('kitchen_support', HELPER, 'Imran Ali');

const [KHICHDI, FRUIT, BALLOONS, WRONG] = ['Plain khichdi', 'Extra plate of fruit', 'Birthday balloons', 'Wrong room'].map((x) => `${x} ${stamp}`);   // of this run, so that it can be repeated
// a menu, a guest in the house, and an order that the desk took
const outlet = (await mgr.post(`${P}/outlets`, { name: `Kitchen ${stamp}`, kind: 'ROOM_SERVICE' })).id; const menuId = (await mgr.post(`${P}/outlets/${outlet}/menus`, { name: 'All day' })).id; const cat = (await mgr.post(`${P}/menus/${menuId}/categories`, { name: 'Mains' })).id;
const dish = (await mgr.post(`${P}/menu-items`, { categoryId: cat, name: `Chicken Karahi ${stamp}`, price: '1800' })).id; await mgr.post(`${P}/menu-items`, { categoryId: cat, name: `Naan ${stamp}`, price: '100' });
const board = (await mgr.get(`${P}/rooms`)).items; const guest = `Dinner Guest ${stamp}`; const b = await book(hira, pid, { name: guest, phone: `0300${stamp}3`, arrival: bd, nights: 1 });
let room; for (const r of board) { try { await sana.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined); await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: r.id, occupants: [{ fullName: guest, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp)), nationality: 'PK' }] }); room = r; break; } catch { /* the next room */ } }
check('a guest is in the house', !!room, 'no free room: reset the local demo');
const owes = async () => Number((await mgr.get(`${P}/reservations/${b.id}/folio`)).folio?.balance.amount ?? 0);
const stay = (await hira.get(`${P}/fnb/in-house`)).items.find((x) => x.reservationId === b.id).reservationRoomId;
const first = await hira.post(`${P}/fnb/orders`, { reservationRoomId: stay, note: 'No chillies', lines: [{ menuItemId: dish, quantity: 1 }] });

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const open = async (email, viewport = { width: 1280, height: 800 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage(); page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  page.refused = []; page.on('response', (r) => { if (r.status() === 403) page.refused.push(new URL(r.url()).pathname); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 }); return page;
};
const go = async (page, hash) => { await page.evaluate((h) => { window.location.hash = h; }, hash); await page.waitForTimeout(700); };
const at = (page) => page.evaluate(() => window.location.hash.slice(1));
const shot = (page, n) => (process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/kitchen-${n}.png` }) : null);
// a sheet rises and fades in: until it has stopped, its text is part-transparent and axe would measure the colours of a moment, not of the sheet (looping animations are left to run)
const still = (page) => page.evaluate(() => Promise.race([Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))), new Promise((ok) => setTimeout(ok, 3000))]));
const axe = async (page, n) => { await still(page); await page.evaluate(AXE); const v = await page.evaluate(() => window.axe.run(document, { runOnly: ['wcag2a', 'wcag2aa'] }).then((r) => r.violations.map((x) => `${x.id}: ${x.nodes[0].html.slice(0, 120)}`))); check(`accessible: ${n}`, v.length === 0, v.join(' | ')); };
const menu = async (page) => (await mainNav(page).getByRole('link').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').replace(/ \d+$/, '').trim());

try {
  const cook = await open(COOK); const ticket = (n) => cook.locator('li.card', { hasText: n });
  const later = cook.getByRole('button', { name: /Later|Not now/i }); if (await later.count()) await later.first().click();
  const m = await menu(cook); console.log(`  cook: ${m.join(' · ')}`);
  check('a cook has the orders, the menu and the recipes, and nothing else', m.join('|') === 'Orders|Menu|Recipes & stock', m.join(', '));
  check('the first screen is the orders', (await at(cook)) === '/orders' && await seen(cook.getByRole('heading', { name: 'Orders', level: 1 })), await at(cook));
  check('the order the desk took waits to be accepted, and is counted', await seen(cook.getByRole('region', { name: 'To accept' }).getByText(first.number)) && await seen(mainNav(cook).getByRole('link', { name: /Orders/ }).locator('.count')));
  await shot(cook, 'orders'); await axe(cook, 'the orders');
  for (const [from, to] of [['/today', '/orders'], ['/tasks?tab=maintenance', '/orders'], ['/tasks?tab=kitchen', '/orders'], ['/admin?tab=menus', '/menu'], ['/admin?tab=recipes', '/recipes'], ['/admin?tab=staff', '/orders']]) { await go(cook, from); check(`${from} opens ${to}`, (await at(cook)) === to, await at(cook)); }
  for (const h of ['/reservations', '/reports/center', '/finance', '/guests', '/housekeeping']) { await go(cook, h); check(`nothing at ${h}`, await seen(cook.getByText('Your role does not include this area.'))); }

  // the order, step by step
  await go(cook, '/orders'); const buttons = async () => (await ticket(first.number).getByRole('button').allInnerTexts()).map((x) => x.trim());
  const b1 = await buttons(); check('a new order offers "Accept", and not yet "Ready" or "Delivered"', b1.includes('Accept') && !b1.includes('Ready') && !b1.includes('Delivered to guest'), b1.join(', '));
  await ticket(first.number).getByRole('button', { name: 'Accept' }).click(); check('accepted, it is cooking', await seen(cook.getByRole('region', { name: 'Cooking' }).getByText(first.number)));
  await ticket(first.number).getByRole('button', { name: 'Ready', exact: true }).click(); check('then ready to take up', await seen(cook.getByRole('region', { name: 'Ready to take up' }).getByText(first.number)));
  check('nothing is on the bill before it is delivered', (await owes()) === 0, String(await owes()));
  await ticket(first.number).getByRole('button', { name: 'Delivered to guest' }).click(); check('delivered, it leaves the board', await gone(ticket(first.number)));
  const food = await owes(); check('and is on the bill', food >= 1800, String(food));

  // something that is not on the menu, in an order
  await cook.getByRole('button', { name: 'New order' }).click(); const sheet = cook.getByRole('dialog').last(); await sheet.locator('label', { hasText: /^Room/ }).locator('select').selectOption(stay); await sheet.getByText('Something that is not on the menu').click();
  await sheet.getByLabel('What is it?').fill(KHICHDI); await sheet.getByLabel('Price of one, before tax').fill('350'); await sheet.getByLabel('How many').fill('2'); await sheet.getByRole('button', { name: 'Add to order' }).last().click();
  check('it joins the order with its price', await seen(sheet.getByText(`2 × ${KHICHDI}`)) && await seen(sheet.getByText(/PKR\s?700/))); check('and the cook is told that it is approved first', await seen(sheet.getByText('approves it and its price before the kitchen starts', { exact: false }))); await axe(cook, 'a new order'); await shot(cook, 'ask-order');
  await sheet.getByRole('button', { name: 'Send for approval' }).click(); const waits = cook.getByRole('region', { name: 'Waiting for approval' });
  check('the order waits for approval, marked as not on the menu with its price', await seen(waits.locator('li.card', { hasText: KHICHDI }).getByText(/not on the menu · PKR\s?350.* each/))); const wb = (await ticket(KHICHDI).getByRole('button').allInnerTexts()).map((x) => x.trim());
  check('a cook can neither start it nor approve it, only take it back', wb.join('|') === 'Cancel', wb.join(', ')); check('and it is not on the bill', (await owes()) === food);

  // a charge
  const askCharge = async (what, price, qty) => { await cook.getByRole('button', { name: 'Add a charge' }).click(); const d = cook.getByRole('dialog').last(); await d.locator('label', { hasText: /^Room/ }).locator('select').selectOption(stay); await d.getByLabel('What is it for?').fill(what); await d.getByLabel('Price of one, before tax').fill(price); await d.getByLabel('How many').fill(qty); return d; };
  const ch = await askCharge(FRUIT, '450', '2'); const add = ch.getByRole('button', { name: new RegExp(`Ask to add PKR\\s?900.* to the bill of room ${room.number}`) }); check('the button asks, and says how much for which bill', await seen(add)); await shot(cook, 'charge'); await axe(cook, 'add a charge'); await add.click();
  check('the cook is told that it was sent for approval', await seen(cook.getByRole('status').filter({ hasText: 'Sent for approval' }))); check('and it is not on the bill', (await owes()) === food); await axe(cook, 'waiting for approval'); await shot(cook, 'waiting');

  // the guest cannot leave while it waits
  const desk = await open('hira@sunset.local'); await go(desk, `/reservations/${b.id}/check-out?line=${b.line}`); check('the check-out says that food waits for approval, and how much', await seen(desk.getByText('Food from the kitchen waits for approval')) && await seen(desk.getByText(`2 × ${FRUIT}`)) && await seen(desk.getByText('food from the kitchen must be approved or refused first'))); await shot(desk, 'checkout'); await axe(desk, 'check-out with food to approve');
  const outs = await desk.locator('.actionbar').getByRole('button').evaluateAll((l) => l.map((e) => e.disabled || e.getAttribute('aria-disabled') === 'true')); check('and nobody can be checked out or pay the wrong amount', outs.length > 0 && outs.every(Boolean), String(outs));

  // the head chef says yes to the order, the manager yes to the charge and no to a third
  const nadia = await open(CHEF); const theirsWait = nadia.getByRole('region', { name: 'Waiting for approval' }); check('the head chef sees both, and who asks', await seen(theirsWait.locator('li.card', { hasText: KHICHDI }).getByText('Asked by Rashid Mehmood', { exact: false })) && await seen(theirsWait.locator('li.card', { hasText: FRUIT }))); check('and they are counted on Orders', await seen(mainNav(nadia).getByRole('link', { name: /Orders/ }).locator('.count')));
  await nadia.getByRole('button', { name: /Alerts/ }).first().click(); check('the bell says what it is', await seen(nadia.getByText(`Not on the menu, to approve: 2 × ${KHICHDI} for room ${room.number}`))); await nadia.keyboard.press('Escape'); await shot(nadia, 'approve'); await axe(nadia, 'the head chef approves');
  await theirsWait.locator('li.card', { hasText: KHICHDI }).getByRole('button', { name: 'Approve', exact: true }).click(); check('approved, the order goes to the kitchen', await seen(cook.getByRole('region', { name: 'To accept' }).getByText(KHICHDI), 15000) && await seen(ticket(KHICHDI).getByText('Approved by Nadia Aslam')) && await seen(ticket(KHICHDI).getByRole('button', { name: 'Accept' }))); check('still not on the bill before it is delivered', (await owes()) === food);
  const maria = await open('manager@sunset.local'); await go(maria, '/inbox'); await maria.getByRole('link', { name: new RegExp(`Not on the menu, to approve: 2 × ${FRUIT}`) }).click(); check('a manager’s inbox leads to it', (await at(maria)) === '/tasks?tab=kitchen', await at(maria));
  await maria.locator('li.card', { hasText: FRUIT }).getByRole('button', { name: 'Approve and add to the bill' }).click(); check('approved, the manager is told that it is on the bill', await seen(maria.getByRole('status').filter({ hasText: `on the bill of room ${room.number}` }))); const now = await owes(); check('and it is', now - food >= 900, `${food} → ${now}`);
  check('the check-out opens again by itself', await gone(desk.getByText('Food from the kitchen waits for approval'), 25000)); check('nothing was refused to the desk', desk.refused.length === 0, [...new Set(desk.refused)].join(', ')); await desk.context().close();
  const third = await askCharge(BALLOONS, '2500', '1'); await third.getByRole('button', { name: /Ask to add/ }).click(); const t3 = maria.locator('li.card', { hasText: BALLOONS }); await seen(t3, 15000); maria.once('dialog', (d) => void d.accept('Not food: the desk charges it')); await t3.getByRole('button', { name: 'Refuse' }).click();
  check('refused, the cook sees who said no and why', await seen(ticket(BALLOONS).getByText(/Refused by .+: Not food: the desk charges it/), 15000) && (await ticket(BALLOONS).getByRole('button').count()) === 0 && await seen(cook.getByRole('region', { name: 'Refused' }).getByText(BALLOONS))); check('and it is not on the bill', (await owes()) === now); await shot(cook, 'refused'); await axe(cook, 'something was refused');
  await askCharge(WRONG, '100', '1').then((d) => d.getByRole('button', { name: /Ask to add/ }).click()); await seen(ticket(WRONG)); cook.once('dialog', (d) => void d.accept('Typed the wrong room')); await ticket(WRONG).getByRole('button', { name: 'Cancel' }).click(); check('a cook takes back what they asked for', await gone(ticket(WRONG))); await maria.context().close(); await nadia.context().close();

  // every order
  await cook.getByRole('button', { name: 'All orders' }).click(); check('all orders shows the delivered one, the charge and the one still to do', await seen(ticket(first.number)) && await seen(ticket(FRUIT)) && await seen(ticket(KHICHDI)));
  await cook.waitForTimeout(300); const pressed = await cook.getByRole('button', { name: 'All orders' }).evaluate((e) => { const probe = document.createElement('i'); probe.style.color = 'var(--brand)'; e.append(probe); const brand = getComputedStyle(probe).color; probe.remove(); return getComputedStyle(e).backgroundColor === brand; }); check('the pressed button can be read with the mouse still on it', pressed); await shot(cook, 'all');

  // the guest changes room while their order is still to be cooked
  let next; for (const r of board) { if (r.id === room.id || r.roomType?.id !== room.roomType?.id) continue; try { await sana.put(`${P}/housekeeping/rooms/${r.id}/status`, { status: 'CLEAN' }).catch(() => undefined); await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/move`, { roomId: r.id, reason: 'The AC does not work' }); next = r; break; } catch { /* the next room */ } }
  check('the order goes to the new room, and says which room it was ordered for', !!next && await seen(ticket(KHICHDI).getByText(`The guest changed room: take it to ${next.number}, not ${room.number}.`), 20000) && await seen(ticket(KHICHDI).getByText(`Room ${next.number} · ${guest}`))); check('what was delivered stays where it was', await seen(ticket(first.number).getByText(`Room ${room.number} · ${guest}`)));
  await shot(cook, 'moved'); await axe(cook, 'an order that changed room');

  // something is broken
  await cook.getByRole('button', { name: 'Report something broken' }).click(); const rep = cook.getByRole('dialog').last(); await rep.getByLabel('What is wrong').fill(`Freezer not cooling ${stamp}`); await rep.getByLabel('Urgent').check(); await rep.getByRole('button', { name: 'Send request' }).click();
  check('maintenance is told', await seen(cook.getByText('Maintenance has been told.')) && (await mgr.get(`${P}/work-orders?status=REQUESTED`)).items.some((x) => x.title === `Freezer not cooling ${stamp}` && x.priority === 1 && x.area === 'Kitchen'));

  // the menu: sold out, and back
  await mainNav(cook).getByRole('link', { name: 'Menu' }).click(); await cook.getByRole('button', { name: `Kitchen ${stamp}` }).click(); const naan = cook.locator('.card', { hasText: `Naan ${stamp}` }).last();
  await naan.getByRole('button', { name: 'Mark sold out' }).click(); check('a dish is marked sold out in one press', await seen(naan.getByText('Sold out', { exact: true })) && await seen(naan.getByRole('button', { name: 'Available again' }))); await shot(cook, 'menu');
  await naan.getByRole('button', { name: 'Available again' }).click(); check('and is back in one more', await seen(naan.getByRole('button', { name: 'Mark sold out' })));
  await naan.getByRole('button', { name: 'How many are left' }).click(); const left = cook.getByRole('dialog').last(); await left.getByLabel('How many are left').fill('4'); await axe(cook, 'how many are left'); await left.getByRole('button', { name: 'Save' }).click();
  check('a cook says how many are left', await gone(cook.getByRole('dialog')) && await seen(naan.getByText('4 left'))); await naan.getByRole('button', { name: 'How many are left' }).click(); await cook.getByRole('dialog').last().getByRole('button', { name: 'No limit' }).click(); check('and takes the count off again', await gone(naan.getByText('4 left')));
  const onMenu = await cook.locator('main').getByRole('button').allInnerTexts(); check('a cook cannot change a dish, its price, the menus or the outlet', !onMenu.some((x) => /\b(Edit|Add|Turn|Close|Open|options?|extras?)\b/i.test(x)) && (await cook.locator('main').getByRole('checkbox').count()) === 0 && (await cook.locator('main').getByRole('textbox').count()) === 0, onMenu.join(', '));
  check('and is told who can', await seen(cook.getByText('The Head Chef or a manager changes the dishes and prices.', { exact: false }))); await axe(cook, 'the menu of a cook');
  await mainNav(cook).getByRole('link', { name: /Recipes/ }).click(); check('the recipes open', await seen(cook.getByRole('heading', { name: 'Recipes & stock', level: 1 })));
  await go(cook, '/help'); check('the help is about the kitchen', await seen(cook.getByText('Accept the new orders')) && (await cook.getByText(/Look at Today|Take a payment|^Repairs$|^Today$|^Bell and Inbox$|cannot be checked in|mistake in a booking/).count()) === 0);
  await cook.keyboard.press('Control+k'); const box = cook.getByRole('dialog').last(); await box.waitFor(); const hits = await box.getByRole('option').allInnerTexts(); check('the search offers only the kitchen’s screens', !hits.some((x) => /Tasks|Administration|Inbox|Today|Maintenance|Reservations|Reports/.test(x)), hits.join(', ')); await cook.keyboard.press('Escape');
  check('no screen asked for something they may not have', cook.refused.length === 0, [...new Set(cook.refused)].join(', '));

  // on a phone, in both languages
  await cook.setViewportSize({ width: 390, height: 844 }); await go(cook, '/orders'); const bar = cook.locator('nav.bottomnav'); check('on a phone the three places are along the bottom, with no empty "More"', (await bar.getByRole('link').count()) === 3 && (await bar.getByRole('button').count()) === 0); const badge = await bar.locator('.count').first().boundingBox(); check('with a small round number on the orders', !!badge && badge.width < 32, String(badge?.width));
  check('the orders fit a phone', await cook.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)); await shot(cook, 'phone'); await setLang(cook, 'ur'); await go(cook, '/orders'); check('and in Urdu', await cook.evaluate(() => document.documentElement.dir === 'rtl' && document.documentElement.scrollWidth <= window.innerWidth)); await shot(cook, 'phone-ur'); await axe(cook, 'Urdu on a phone');
  await cook.context().close();

  // the head chef: the same three places, and the prices
  const chef = await open(CHEF); const cm = await menu(chef); check('the head chef has the same three places', cm.join('|') === 'Orders|Menu|Recipes & stock', cm.join(', ')); await go(chef, '/menu'); await chef.getByRole('button', { name: `Kitchen ${stamp}` }).click();
  const theirs = chef.locator('.card', { hasText: `Naan ${stamp}` }).last(); await theirs.getByRole('button', { name: 'Edit' }).click(); const ed = chef.getByRole('dialog').last(); const newPrice = ed.getByLabel('Price', { exact: false }).first();
  // typing goes in once the dish is there: before that the sheet says it is loading, so what is typed can never be replaced by the dish arriving late
  check('the dish opens with its own name and price before anything is typed', await holds(ed.getByLabel('Name', { exact: true }), `Naan ${stamp}`) && await holds(newPrice, '100.00'), await newPrice.inputValue().catch(() => 'no price field'));
  await newPrice.fill('120'); await ed.getByRole('button', { name: 'Save', exact: true }).first().click();
  let price; for (let i = 0; i < 20 && price !== '120.00'; i++) { await chef.waitForTimeout(300); price = (await mgr.get(`${P}/fnb/menu`)).items.find((x) => x.name === `Naan ${stamp}`)?.price.amount; } check('the head chef changes a price', price === '120.00', price); check('nothing was refused to the head chef', chef.refused.length === 0, [...new Set(chef.refused)].join(', ')); await chef.context().close();

  // a helper: carries the food, does not accept, price or change the menu
  const second = await hira.post(`${P}/fnb/orders`, { reservationRoomId: stay, lines: [{ menuItemId: dish, quantity: 1 }] });
  const helper = await open(HELPER); const hm = await menu(helper); check('a helper has the orders only', hm.join('|') === 'Orders', hm.join(', ')); const t2 = helper.locator('li.card', { hasText: second.number }); await seen(t2);
  check('a helper cannot accept an order, add a charge or price a dish', (await t2.getByRole('button', { name: 'Accept' }).count()) === 0 && (await helper.getByRole('button', { name: 'Add a charge' }).count()) === 0 && await seen(t2.getByText('Waiting for the kitchen to accept it')));
  await mgr.post(`${P}/fnb/orders/${second.id}/prepare`); await mgr.post(`${P}/fnb/orders/${second.id}/ready`); check('but hands it over when it is ready', await seen(t2.getByRole('button', { name: 'Delivered to guest' }), 15000)); check('nothing was refused to the helper', helper.refused.length === 0, [...new Set(helper.refused)].join(', ')); await helper.context().close();

  // everyone else keeps the kitchen where it was
  const boss = await open('manager@sunset.local'); const bm = await menu(boss); check('a manager’s menu has not changed', bm.includes('Today') && bm.includes('Inbox') && bm.includes('Administration') && !bm.includes('Orders'), bm.join(', ')); await go(boss, '/tasks?tab=kitchen'); check('the kitchen is still under Tasks for a manager', await seen(boss.getByRole('button', { name: 'New order' }))); await go(boss, '/admin?tab=menus'); check('and the menu under Administration', await seen(boss.getByRole('heading', { name: 'Menu & outlets' })));
} finally {
  await browser.close(); psql(`UPDATE staff_user SET status = 'DISABLED' WHERE email IN ('${COOK}', '${CHEF}', '${HELPER}')`);
  await mgr.patch(`${P}/outlets/${outlet}`, { status: 'INACTIVE' }).catch(() => undefined);
}
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
