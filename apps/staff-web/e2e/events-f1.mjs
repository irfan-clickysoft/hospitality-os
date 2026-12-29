// Browser test, Phase 2 F1 slice 1: halls by setup style (21.04, 21.09), the halls that fit a function (21.08), and the event record (21.01, 21.02).
// The owner gives a new hall its capacities per setup. A wedding is made in Events: a bill of its own, then definite. A function is added: with too
// many people for a banquet the hall is shown as too small and cannot be picked; with 250 it is offered and booked, set up as a banquet, on the
// event's bill. An agenda line is added within it. The guests' rooms: the new-group sheet opens with the wedding's name and dates filled in, and a
// group already made is linked, so its bill and the event's are one. The hall calendar shows the function as part of the event, with no payment of
// its own. In Urdu on a phone the events read in Urdu and fit. The wedding is cancelled with a reason, its function with it. At the end the demo is
// put back: the event, its function, agenda and bill, the hall and its setups go, and the group is cancelled.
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
const HALL = `Marquee ${stamp}`; const NAME = `Ali & Sara wedding ${stamp}`; const GROUP = `Wedding guests ${stamp}`;
const first = addDays(bd, 10), last = addDays(bd, 11);             // within the two weeks the hall calendar shows
const exe = (await own.get(`${P}/room-types`)).items.find((x) => x.code === 'EXE');
const hall = await own.post(`${P}/spaces`, { name: HALL, halfDay: '150000', fullDay: '250000', bufferMinutes: 60 });
const group = await own.post(`${P}/groups`, { name: GROUP, contactName: 'Mr Raza', contactPhone: '03001234567', cutoffDate: addDays(bd, 5), blocks: [{ roomTypeId: exe.id, arrival: first, departure: addDays(last, 1), rooms: 1 }] });
process.on('exit', () => {                                                                      // whatever happens, the demo is put back
  const ev = psql(`SELECT coalesce(string_agg(quote_literal(id::text), ','), '') FROM event WHERE property_id = '${pid}' AND name = '${NAME}'`);
  const bills = psql(`SELECT coalesce(string_agg(DISTINCT quote_literal(f::text), ','), '') FROM (SELECT folio_id AS f FROM event WHERE property_id = '${pid}' AND name = '${NAME}' UNION SELECT id FROM folio WHERE group_id = '${group.id}') x`);
  if (ev) psql(`DELETE FROM event_agenda_item WHERE event_id IN (${ev}); DELETE FROM space_booking WHERE event_id IN (${ev}); DELETE FROM event WHERE id IN (${ev})`);
  psql(`DELETE FROM space_booking WHERE space_id = '${hall.id}'; DELETE FROM space WHERE id = '${hall.id}'`);   // its setups go with it
  if (bills) psql(`DELETE FROM folio WHERE id IN (${bills}) AND NOT EXISTS (SELECT 1 FROM folio_posting p WHERE p.folio_id = folio.id) AND NOT EXISTS (SELECT 1 FROM payment p WHERE p.folio_id = folio.id)`);
  psql(`DELETE FROM property_counter WHERE property_id = '${pid}' AND name = 'event' AND NOT EXISTS (SELECT 1 FROM event WHERE property_id = '${pid}')`);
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

  // 1. The hall's capacities per setup
  await go(page, '/reservations?tab=spaces');
  await page.getByRole('button', { name: 'Spaces and prices' }).click();
  const mine = page.locator('li', { hasText: HALL });
  await mine.getByRole('button', { name: 'Setups' }).click();
  const sheet = page.getByRole('dialog', { name: `Setups · ${HALL}` });
  check('the setups sheet lists every layout', await seen(sheet.getByLabel('Theatre')) && await seen(sheet.getByLabel('U-shape')) && await seen(sheet.getByText(/capacity becomes the largest/)));
  await sheet.getByLabel('Banquet').fill('300'); await sheet.getByLabel('Theatre').fill('500'); await sheet.getByLabel('Reception').fill('600');
  await audit(page, 'hall setups');
  await sheet.getByRole('button', { name: 'Save' }).click();
  check('the hall shows how many it takes in each layout, largest first', await seen(mine.getByText('Reception 600 · Theatre 500 · Banquet 300')));
  await page.screenshot({ path: `${shots}/f1-setups.png` });

  // 2. A wedding
  await go(page, '/reservations?tab=events');
  check('the Events tab explains what an event is', await seen(page.getByRole('heading', { name: 'Events' })) && await seen(page.getByText(/each is one record with its functions in the halls/)));
  await page.getByRole('button', { name: 'New event' }).click();
  const nw = page.getByRole('dialog', { name: 'New event' });
  await nw.getByLabel('Name of the event').fill(NAME);
  check('a wedding is the first kind offered', await nw.getByRole('button', { name: 'Wedding' }).getAttribute('aria-pressed') === 'true');
  await nw.getByLabel('First day').fill(first); await nw.getByLabel('Last day').fill(last);
  await nw.getByLabel('Contact').fill('Mr Raza'); await nw.getByLabel('Phone').fill('03001234567'); await nw.getByLabel('Guests expected').fill('250');
  await audit(page, 'new event');
  await nw.getByRole('button', { name: 'Create event' }).click();
  const ev = page.getByRole('dialog', { name: new RegExp(`^${NAME} · `) });
  check('the wedding opens: tentative, with a bill of its own', await seen(ev.getByText('Tentative', { exact: true })) && await seen(ev.getByText(/^Bill \S+-F\d{6}/)) && await seen(ev.getByText('No functions yet.', { exact: false })));
  await ev.getByRole('button', { name: 'Make definite' }).click();
  check('made definite', await seen(ev.getByText('Definite', { exact: true })) && await seen(ev.getByRole('button', { name: 'Back to tentative' })));

  // 3. A function in the hall that fits
  await ev.getByRole('button', { name: 'Add function' }).click();
  await ev.getByLabel('Function', { exact: true }).fill('Mehndi');
  await ev.getByRole('combobox', { name: /^Setup/ }).selectOption('BANQUET');
  await ev.getByLabel('People').fill('350');
  const radio = ev.getByRole('radio', { name: new RegExp(HALL) });
  check('for 350 at a banquet the hall is too small and cannot be picked', await seen(ev.getByText(/takes 300 · too small/)) && await radio.isDisabled());
  await ev.getByLabel('People').fill('250');
  await page.waitForTimeout(600);
  check('for 250 it is offered', await seen(ev.locator('label', { hasText: HALL }).getByText(/takes 300$/)) && !(await radio.isDisabled()));
  await radio.check();
  check('its prices are offered', await seen(ev.getByRole('button', { name: /Half day/ })));
  await audit(page, 'add a function');
  await page.screenshot({ path: `${shots}/f1-function.png` });
  await ev.locator('.actions').getByRole('button', { name: 'Add function' }).click();
  const fn = ev.locator('li', { hasText: 'Mehndi' });
  check('the function is on the event, set up as a banquet for 250', await seen(fn.getByText(new RegExp(`${HALL} · Banquet · 250 people`))) && await seen(fn.getByText('Booked', { exact: true })));

  // 4. The agenda
  await ev.getByRole('button', { name: 'Add to agenda' }).click();
  await ev.getByLabel('What happens').fill('Dholki and mehndi rasm'); await ev.getByLabel('From').last().fill('19:30');
  await ev.getByLabel('During').selectOption({ label: `Mehndi · ${first}` });
  await ev.locator('.actions').getByRole('button', { name: 'Add to agenda' }).click();
  check('the agenda line is listed within the function', await seen(ev.getByText(`${first} 19:30`)) && await seen(ev.locator('li', { hasText: 'Dholki and mehndi rasm' }).getByText(/· Mehndi/)));

  // 5. The guests' rooms
  await ev.getByRole('button', { name: 'New group for the guests' }).click();
  const ng = page.getByRole('dialog', { name: 'New group' });
  check('a new group starts with the wedding\'s name and contact filled in', await seen(ng) && await ng.getByLabel('Group name').inputValue() === NAME && await ng.getByLabel(/^Contact/).first().inputValue() === 'Mr Raza');
  await ng.locator('.sheet-head button.icon').click();
  await ev.getByRole('button', { name: 'Link a group' }).click();
  await ev.getByRole('combobox', { name: /^Group/ }).selectOption(group.id);
  await ev.locator('.actions').getByRole('button', { name: 'Link a group' }).click();
  check('the group is the event\'s rooms, and its bill is the event\'s bill', await seen(ev.getByText(new RegExp(`${GROUP} · GRP-`))) && await seen(ev.getByText('The group’s bill is this event’s bill.')) && await seen(ev.getByText(/Shared with the guests’ group/)));
  await audit(page, 'event');
  await page.screenshot({ path: `${shots}/f1-event.png`, fullPage: true });
  await ev.locator('.sheet-head button.icon').first().click();

  // 6. The hall calendar
  await go(page, '/reservations?tab=spaces');
  await page.getByRole('button', { name: 'Calendar' }).click();
  const hire = page.locator('li', { hasText: 'Mehndi' }).filter({ hasText: HALL });
  check('the calendar shows the function as part of the wedding, with no payment of its own', await seen(hire.getByText(new RegExp(`Part of event \\S+-EV\\d{5} · ${NAME}`))) && !(await hire.getByRole('button', { name: 'Take payment' }).count()));

  // 7. In Urdu on a phone
  const phone = await signIn({ width: 390, height: 844 });
  await setLang(phone, 'ur');
  await go(phone, '/reservations?tab=events');
  check('the events list reads in Urdu', await seen(phone.getByRole('heading', { name: 'تقریبات' })) && await seen(phone.getByText('پکی', { exact: true })) && await seen(phone.getByText(/1 فنکشن/)));
  await phone.getByRole('button', { name: NAME }).click();
  const evUr = phone.getByRole('dialog', { name: new RegExp(`^${NAME}`) });
  check('the event reads in Urdu', await seen(evUr.getByRole('heading', { name: 'پروگرام' })) && await seen(evUr.getByText(/ضیافت/)) && await seen(evUr.getByText('گروپ کا بل ہی اس تقریب کا بل ہے۔')));
  await audit(phone, 'event in Urdu on a phone');
  await phone.screenshot({ path: `${shots}/f1-event-ur.png`, fullPage: true });
  await evUr.locator('.sheet-head button.icon').first().click();
  await setLang(phone, 'en');

  // 8. Cancelled
  await go(page, '/reservations?tab=events');
  await page.getByRole('button', { name: NAME }).click();
  page.once('dialog', (d) => d.accept('Family emergency'));
  await ev.getByRole('button', { name: 'Cancel event' }).click();
  check('cancelled with its reason, and its function with it', await seen(ev.getByText('Cancelled: Family emergency')) && await seen(ev.locator('li', { hasText: 'Mehndi' }).getByText('Cancelled', { exact: true }))
    && await seen(ev.getByText('Event cancelled: Family emergency')) && !(await ev.getByRole('button', { name: 'Add function' }).count()));
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await browser.close();
  await own.post(`${P}/groups/${group.id}/cancel`, { reason: 'Browser test done' }).catch((e) => console.log('group not cancelled', e.message));
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
