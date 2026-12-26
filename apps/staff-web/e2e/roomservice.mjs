// Browser test: room service from the guest's booking link. The manager lets guests order from an outlet; a checked-in guest, on a phone, picks a dish with a size
// and an extra, sends the order, and follows it; the kitchen sees it came from the guest, the inbox tells the desk, and delivery puts it on the bill.
// The guest can take back an order the kitchen has not started. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, cnic, goTab, mainNav } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const seen = (loc, timeout = 10000) => loc.waitFor({ timeout }).then(() => true).catch(() => false);
const stamp = Date.now().toString().slice(-6);
const SHOTS = process.env.SHOTS ?? '/tmp';
const mgr = await session('manager@sunset.local'); const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));

// ── the menu, set up by the manager (the outlet starts closed to guests)
const outletName = `In-room dining ${stamp}`;
const outlet = (await mgr.post(`${P}/outlets`, { name: outletName, kind: 'ROOM_SERVICE' })).id;
const menu = (await mgr.post(`${P}/outlets/${outlet}/menus`, { name: 'All day' })).id;
const cat = (await mgr.post(`${P}/menus/${menu}/categories`, { name: 'Mains' })).id;
const karahi = (await mgr.post(`${P}/menu-items`, { categoryId: cat, name: `Chicken Karahi ${stamp}`, shortDescription: 'Wok-tossed with tomato and green chilli', price: '1800', serves: 2, ingredients: ['chicken', 'ginger'], removableIngredients: ['ginger'] })).id;
await mgr.post(`${P}/menu-items/${karahi}/variants`, { name: 'Half', price: '950' });
await mgr.post(`${P}/menu-items/${karahi}/variants`, { name: 'Full', price: '1700' });
const extras = (await mgr.post(`${P}/modifier-groups`, { name: `Extras ${stamp}`, minSelect: 0, maxSelect: 2 })).id;
await mgr.post(`${P}/modifier-groups/${extras}/options`, { name: 'Raita', priceDelta: '150' });
await mgr.put(`${P}/menu-items/${karahi}/modifier-groups`, { groupIds: [extras] });
await mgr.post(`${P}/menu-items`, { categoryId: cat, name: `Naan ${stamp}`, price: '100' });

// ── the guest is booked and checked in to 104
await sana.put(`${P}/housekeeping/rooms/${rooms['104']}/status`, { status: 'CLEAN' }).catch(() => {});
const b = await book(hira, pid, { name: `Room Guest ${stamp}`, phone: `0300${stamp}7`, arrival: bd, type: 'STD', nights: 1 });
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms['104'], occupants: [{ fullName: `Room Guest ${stamp}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] });
const { token } = await hira.get(`${P}/reservations/${b.id}/guest-link`);
const before = await hira.get(`/v1/guest/booking/${token}`);
check('until the hotel opens an outlet to guests, the booking page offers no room service', !before.roomService || before.roomService.offered === false);

// ── the manager lets guests order from the outlet
const desk = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
desk.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await desk.goto(BASE);
await desk.getByLabel(/Company code/).fill('sunset'); await desk.getByLabel(/^Email/).fill('manager@sunset.local'); await desk.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await desk.locator('form button.primary').click(); await mainNav(desk).waitFor();
await goTab(desk, 'Menus');
await desk.getByRole('button', { name: new RegExp(outletName) }).click();
const allow = desk.getByLabel('Guests can order from here on their booking link');
await allow.waitFor();
check('the switch for guest orders starts off', !(await allow.isChecked()));
await allow.check();
await desk.waitForTimeout(800);
const after = (await mgr.get(`${P}/outlets`)).items.find((o) => o.id === outlet);
check('the outlet now takes orders from guests and keeps its kind', after?.guestOrders === true && after?.kind === 'ROOM_SERVICE');

// ── the guest, on a phone
const guest = await (await browser.newContext({ viewport: { width: 390, height: 860 } })).newPage();
guest.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await guest.goto(`${BASE}/#/b/${token}`);
const rs = guest.locator('section', { has: guest.getByRole('heading', { name: 'Room service', exact: true }) });
check('the booking page offers room service while the guest is checked in', await seen(rs, 15000));
await rs.getByRole('button', { name: 'Order to your room' }).click();
const dish = rs.locator(`[data-dish="Chicken Karahi ${stamp}"]`);
check('the menu shows the dishes with their price', await seen(dish) && (await dish.innerText()).includes('1,800'));
await dish.getByRole('button', { name: /^Add/ }).click();
let sheet = guest.locator('.sheet').last();
await sheet.getByText('Full · ').waitFor();
const add = sheet.getByRole('button', { name: /^Add · / });
check('a size must be chosen first', await add.isDisabled());
await sheet.getByLabel(/Full/).check();
await sheet.getByLabel(/Raita/).check();
await sheet.getByLabel(/no ginger/).check();
await sheet.getByRole('button', { name: '+' }).click();
check('the price follows the size, the extra and the quantity', (await add.innerText()).includes('3,700'));
await add.click();
await rs.locator(`[data-dish="Naan ${stamp}"]`).getByRole('button', { name: /^Add/ }).click();
sheet = guest.locator('.sheet').last();
await sheet.getByRole('button', { name: /^Add · / }).click();
const cart = rs.locator('.card', { has: guest.getByRole('heading', { name: 'Your order' }) });
check('the order shows both dishes and the total', (await cart.innerText()).includes('3,800') && (await cart.innerText()).includes('no ginger'));
await cart.getByLabel('Note for the kitchen').fill('Please bring extra napkins');
check('no sideways scroll on a phone', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await guest.screenshot({ path: `${SHOTS}/roomservice-menu.png`, fullPage: true }).catch(() => {});
await cart.getByRole('button', { name: 'Place order' }).click();
check('the guest is told the order has gone to the kitchen', await seen(rs.getByText(/Your order .* has gone to the kitchen/)));
const mine = (await hira.get(`/v1/guest/booking/${token}/room-service/orders`)).items;
const first = mine[0];
check('the order is listed as received', first?.status === 'NEW' && await seen(rs.locator(`[data-order="${first.number}"]`).getByText('Received')));

// ── the desk and the kitchen
const inbox = (await hira.get(`${P}/inbox`)).items;
check('the inbox tells the desk about the guest’s order', inbox.some((i) => i.kind === 'ROOM_SERVICE_ORDER' && i.title === first.number && i.roomNumber === '104'));
await goTab(desk, 'Kitchen');
const ticket = desk.locator('li.card', { hasText: first.number });
check('the kitchen sees the order came from the guest', await seen(ticket) && (await ticket.getByText('Ordered by the guest').count()) === 1);
await desk.screenshot({ path: `${SHOTS}/roomservice-kitchen.png`, fullPage: true }).catch(() => {});
for (const step of ['prepare', 'ready', 'deliver']) await mgr.post(`${P}/fnb/orders/${first.id}/${step}`);
await guest.reload();
await rs.waitFor({ timeout: 15000 });
check('once delivered, the guest sees it delivered', await seen(rs.locator(`[data-order="${first.number}"]`).getByText('Delivered')));
const folio = await hira.get(`${P}/reservations/${b.id}/folio`);
check('the dishes are on the guest’s bill', JSON.stringify(folio).includes(`${first.number} · Chicken Karahi ${stamp}`));

// ── a second order, taken back before the kitchen starts
await rs.getByRole('button', { name: 'Order to your room' }).click();
await rs.locator(`[data-dish="Naan ${stamp}"]`).getByRole('button', { name: /^Add/ }).click();
await guest.locator('.sheet').last().getByRole('button', { name: /^Add · / }).click();
await rs.getByRole('button', { name: 'Place order' }).click();
await seen(rs.getByText(/has gone to the kitchen/));
const second = (await hira.get(`/v1/guest/booking/${token}/room-service/orders`)).items[0];
guest.once('dialog', (d) => d.accept());
await rs.locator(`[data-order="${second.number}"]`).getByRole('button', { name: 'Cancel this order' }).click();
check('the guest can take back an order the kitchen has not started', await seen(rs.locator(`[data-order="${second.number}"]`).getByText('Cancelled')));
check('the kitchen no longer has it', !(await mgr.get(`${P}/fnb/orders`)).items.some((o) => o.id === second.id));

// ── in Urdu
await guest.getByRole('button', { name: /اردو|Language/ }).first().click();
check('the room service block reads in Urdu', await seen(guest.getByRole('heading', { name: 'روم سروس', level: 2 })) && await seen(guest.getByText('پہنچا دیا گیا').first()) && await seen(guest.getByText(/کچن کو بھیج دیا گیا/)));
await guest.screenshot({ path: `${SHOTS}/roomservice-urdu.png`, fullPage: true }).catch(() => {});

await browser.close();
if (fail.length) { console.log(`\n${fail.length} FAILED`); process.exit(1); }
console.log('\nall passed');
