// Browser test, Phase 2 D10 slice 3: the business's own group statuses (19.22), wash schedules (19.20) and group letters from templates (19.24).
// In Administration the owner sees the standard statuses, adds one that only notes the rooms asked for and switches it off; then gives Boulevard its
// own wording of the group confirmation (a placeholder the letter does not offer is refused). A new group starts as an inquiry: its rooms stay on sale
// and nothing can be booked for it. Moved to Definite, its rooms come out of sale. A wash schedule gives back half the rooms still free on a date
// before the cutoff. A confirmation is made in the branch's wording, opens as a printed letter, and goes out with a private link the group opens
// without signing in (counted). Lost with a reason, its rooms go back on sale and no confirmation can be made. In Urdu on a phone the list and the
// group read in Urdu and fit. At the end the demo is put back: the wording is standard again, the group is cancelled, its letters, links and wash
// dates go, and the added status goes.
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
const tenant = psql(`SELECT tenant_id FROM staff_user WHERE email = '${OWNER}' LIMIT 1`);
const own = await session(OWNER);
await own.post('/v1/auth/locale', { locale: 'en' });
const pid = (await own.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await own.get(`${P}/night-audit/status`)).businessDate;
const types = Object.fromEntries((await own.get(`${P}/room-types`)).items.map((x) => [x.code, x]));
const NAME = `Engro offsite ${stamp}`; const STATUS = `Provisional ${stamp}`;
const first = addDays(bd, 5), dep = addDays(bd, 7), cutoff = addDays(bd, 3);
const blockedOn = async (d) => (await own.get(`${P}/availability?from=${d}&to=${addDays(d, 1)}`)).roomTypes.find((x) => x.code === 'EXE').nights[0].blocked;
const groupNow = async () => { const g = (await own.get(`${P}/groups`)).items.find((x) => x.name === NAME); return g ? own.get(`${P}/groups/${g.id}`) : null; };
const blocked0 = await blockedOn(first);
let groupId = null;
process.on('exit', () => {                                                                      // whatever happens, the demo is put back
  psql(`DELETE FROM group_letter_template WHERE tenant_id = '${tenant}' AND property_id = '${pid}'`);
  if (groupId) {
    psql(`DELETE FROM document_link WHERE kind = 'GROUP_LETTER' AND ref_id IN (SELECT id FROM group_letter WHERE group_id = '${groupId}'); DELETE FROM group_letter WHERE group_id = '${groupId}'; DELETE FROM group_wash WHERE group_id = '${groupId}'`);
  }
  psql(`DELETE FROM group_block_status WHERE tenant_id = '${tenant}' AND name = '${STATUS}' AND NOT EXISTS (SELECT 1 FROM reservation_group g WHERE g.block_status_id = group_block_status.id)`);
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

  // 1. The business's statuses
  await go(page, '/admin?tab=group-statuses');
  check('the standard statuses are listed, Definite the default', await seen(page.getByRole('heading', { name: 'Group statuses' })) && await seen(page.getByText('Inquiry', { exact: true }))
    && await seen(page.getByText('Tentative', { exact: true })) && await seen(page.locator('li', { hasText: 'Definite' }).getByText('Default')) && await seen(page.getByText('means the group was lost')));
  const add = page.getByRole('group', { name: 'Add a status' });
  await add.getByLabel('Name', { exact: true }).fill(STATUS); await add.getByLabel('Only notes the rooms asked for').check();
  await add.getByRole('button', { name: 'Add a status' }).click();
  const mine = page.locator('li', { hasText: STATUS });
  check('an added status that only notes the rooms asked for', await seen(mine.getByText(/notes the rooms asked for, holds none/)));
  await mine.getByRole('button', { name: 'Switch off' }).click();
  check('switched off, it stays on the list', await seen(page.locator('li.struck', { hasText: STATUS })));
  await page.screenshot({ path: `${shots}/d10s3-statuses.png` });
  await audit(page, 'group statuses');

  // 2. Boulevard's own wording of the confirmation
  await go(page, '/admin?tab=group-letters');
  const conf = page.getByRole('group', { name: 'Group confirmation' });
  check('the three letters, in the standard wording', await seen(conf.getByText('The standard wording.')) && await seen(page.getByRole('group', { name: 'Rooming list request' })) && await seen(page.getByRole('group', { name: 'Group invoice letter' })));
  await conf.getByLabel('Subject').fill('Your rooms at {{property_name}}: {{group_code}}');
  const body = conf.getByLabel('Letter', { exact: true });
  const std = await body.inputValue();
  await body.fill(std.replace('Thank you for choosing', 'Shukriya, {{guest_name}}, for choosing'));
  await conf.getByRole('button', { name: 'Save' }).click();
  check('a placeholder the letter does not offer is refused', await seen(conf.getByText(/cannot use one of the values you typed/)));
  await body.fill(std.replace('Thank you for choosing', 'Shukriya for choosing'));
  await conf.getByRole('button', { name: 'Save' }).click();
  check('saved as the branch\'s own wording', await seen(conf.getByText('This branch\'s own wording.')));
  await audit(page, 'group letter templates');

  // 3. A new group starts as an inquiry: nothing out of sale, nothing to book
  await go(page, '/reservations?tab=groups');
  await page.getByRole('button', { name: 'New group' }).click();
  let dlg = page.getByRole('dialog').last();
  await dlg.getByLabel('Group name').fill(NAME); await dlg.getByLabel('Contact person').fill('Hamid Raza'); await dlg.getByLabel('Contact phone').fill('03001234567');
  await dlg.getByLabel('Cutoff date').fill(cutoff);
  await dlg.getByLabel('Starts as').selectOption({ label: 'Inquiry · notes the rooms asked for, holds none' });
  check('starting as an inquiry is explained', await seen(dlg.getByText('Its rooms stay on sale until it moves to a status that holds rooms.')));
  await dlg.getByLabel('First night').fill(first); await dlg.getByLabel('Departure (the last guests leave)').fill(dep);
  await dlg.getByLabel('Add a room type').selectOption(types.EXE.id);
  const nights = dlg.locator('fieldset table input'); await seen(nights);
  await nights.nth(0).fill('2'); await nights.nth(1).fill('2');
  await audit(page, 'new group, starting as an inquiry');
  await dlg.getByRole('button', { name: 'Create group' }).click();
  dlg = page.getByRole('dialog').last();
  check('the group opens as an inquiry, its rooms still on sale', await seen(dlg.getByText(new RegExp(`GRP-\\d+ · ${NAME}`))) && await seen(dlg.getByText('Its rooms are still on sale: nothing can be booked for it yet')));
  let g = await groupNow(); groupId = g?.id ?? null;
  check('the server has it as an inquiry that holds nothing', g?.blockStatus?.code === 'INQUIRY' && g.holdsRooms === false);
  check('nothing came out of sale', await blockedOn(first) === blocked0, `${await blockedOn(first)} vs ${blocked0}`);
  check('no room can be booked for it', !(await dlg.getByRole('button', { name: 'Book a room' }).count()));

  // 4. Definite: the rooms come out of sale
  await dlg.getByLabel('Move it to').selectOption({ label: 'Definite · holds rooms' });
  check('what moving does is said before it is done', await seen(dlg.getByText(/The rooms it asked for come out of sale, if they are still free/)));
  await dlg.getByRole('button', { name: 'Move', exact: true }).click();
  check('moved to Definite', await seen(dlg.getByText('The group is now Definite.')) && await seen(dlg.getByText('Its rooms are out of sale for it')));
  g = await groupNow();
  check('its two rooms a night are out of sale', g.holdsRooms === true && await blockedOn(first) === blocked0 + 2);
  check('now a room can be booked for it', await seen(dlg.getByRole('button', { name: 'Book a room' })));

  // 5. A wash schedule
  await dlg.getByRole('button', { name: 'Plan a wash schedule' }).click();
  await dlg.getByLabel('Share (%)').fill('50');
  await dlg.getByRole('button', { name: 'Save the schedule' }).click();
  check('the schedule is saved and listed', await seen(dlg.getByText('Wash schedule saved.')) && await seen(dlg.getByText('50% of the rooms still free')) && await seen(dlg.getByText('To come')));
  g = await groupNow();
  check('the server has one wash date before the cutoff', g.wash.length === 1 && g.wash[0].pct === 50 && g.wash[0].on >= bd && g.wash[0].on < cutoff);
  await page.screenshot({ path: `${shots}/d10s3-group.png`, fullPage: true });
  await audit(page, 'group with status and wash schedule');

  // 6. A confirmation in Boulevard's wording, printed, and sent with a private link
  await dlg.getByRole('button', { name: 'Make a confirmation' }).click();
  const send = page.getByRole('dialog', { name: /^Send letter GL-\d+/ });
  check('the letter is made and its message opens', await seen(send));
  const text = await send.getByLabel(/^Message/).inputValue();
  check('the message is the branch\'s wording, filled in', text.includes('Dear Hamid Raza,') && text.includes(`Shukriya for choosing`) && text.includes(NAME) && text.includes('2 room(s), 4 room-night(s)'));
  const link = text.match(/View or print the letter: (\S+)/)?.[1] ?? '';
  check('with its private link', /\/v1\/guest\/group-letters\/[0-9a-f]{32}-[0-9a-f]{32}$/.test(link), link);
  check('ready for WhatsApp to the contact', ((await send.getByRole('link', { name: 'Send on WhatsApp' }).getAttribute('href')) ?? '').startsWith('https://wa.me/923001234567?text='));
  await audit(page, 'send a group letter');
  await send.locator('.sheet-head button.icon').click();
  const number = (await dlg.getByText(/^GL-\d+$/).first().textContent()) ?? '';
  check('the letter is listed, not opened yet', /^GL-\d+$/.test(number) && await seen(dlg.getByText('Not opened yet')));
  const href = await dlg.getByRole('link', { name: `Open letter ${number}` }).getAttribute('href');
  const printed = await page.context().newPage(); await printed.goto(`${BASE}${href}`);
  check('it opens as a printed letter in the branch\'s look', await seen(printed.getByRole('heading', { name: 'Group confirmation' })) && await seen(printed.getByText(number)) && await seen(printed.getByRole('cell', { name: /EXE/ })));
  await printed.screenshot({ path: `${shots}/d10s3-letter.png`, fullPage: true }); await printed.close();
  const guest = await (await browser.newContext()).newPage(); await guest.goto(link.replace(/^https?:\/\/[^/]+/, BASE));
  check('the group opens it from the link without signing in', await seen(guest.getByText('Shukriya for choosing')) && await seen(guest.getByRole('button', { name: 'Print or save as PDF' })));
  await guest.close();
  await dlg.locator('.sheet-head button.icon').first().click();
  await page.getByRole('row', { name: new RegExp(NAME) }).getByRole('button', { name: 'Open' }).click();
  dlg = page.getByRole('dialog').last();
  check('the opening is counted', await seen(dlg.getByText('Opened 1 time(s)')));

  // 7. Lost, with a reason: its rooms go back, and no confirmation can be made
  await dlg.getByLabel('Move it to').selectOption({ label: 'Lost' });
  check('lost needs a reason', await dlg.getByRole('button', { name: 'Move', exact: true }).isDisabled());
  await dlg.getByLabel('Why it was lost').fill('Chose a hotel nearer the venue');
  await dlg.getByRole('button', { name: 'Move', exact: true }).click();
  check('lost, with its reason', await seen(dlg.getByText('Lost: Chose a hotel nearer the venue')) && await seen(dlg.getByText('Lost: holds no rooms')));
  check('its rooms are back on sale', await blockedOn(first) === blocked0);
  check('no confirmation or rooming-list request for a lost group', !(await dlg.getByRole('button', { name: 'Make a confirmation' }).count()) && !(await dlg.getByRole('button', { name: 'Ask for the rooming list' }).count()));
  await dlg.locator('.sheet-head button.icon').first().click();
  const row = page.getByRole('row', { name: new RegExp(NAME) });
  check('the list shows it lost', await seen(row.getByText('Lost', { exact: true })));

  // 8. In Urdu on a phone
  const phone = await signIn({ width: 390, height: 844 });
  await setLang(phone, 'ur'); await go(phone, '/reservations?tab=groups');
  const urRow = phone.getByRole('row', { name: new RegExp(NAME) });
  check('Urdu: the group\'s status reads in Urdu', await seen(urRow.getByText('نہیں ملا', { exact: true })));
  await urRow.getByRole('button').first().click();
  check('Urdu: the group\'s letters and wash schedule', await seen(phone.getByRole('heading', { name: 'گروپ کو خطوط' })) && await seen(phone.getByRole('heading', { name: 'کمرے واپس کرنے کا شیڈول' })));
  await phone.screenshot({ path: `${shots}/d10s3-urdu-phone.png`, fullPage: true });
  await audit(phone, 'Urdu, phone: a lost group');
  await phone.getByRole('dialog').last().locator('.sheet-head button.icon').first().click();
  await setLang(phone, 'en');

  // 9. Back to the standard wording
  await go(page, '/admin?tab=group-letters');
  await page.getByRole('group', { name: 'Group confirmation' }).getByRole('button', { name: 'Back to the standard wording' }).click();
  await page.waitForTimeout(800); await page.screenshot({ path: `${shots}/d10s3-reset.png` });
  check('the standard wording again', await seen(page.getByRole('group', { name: 'Group confirmation' }).getByText('The standard wording.')));
} finally {
  await browser.close();
  if (groupId) { const mgr = await session('manager@sunset.local'); await mgr.post(`${P}/groups/${groupId}/cancel`, {}).catch((e) => console.log('cancel failed', e.message)); }
}
const after = await groupNow();
check('clean-up: the group is cancelled and holds nothing', !after || (after.status === 'CANCELLED' && await blockedOn(first) === blocked0));
console.log(fail.length ? `FAILED: ${fail.length}\n${fail.join('\n')}` : 'ALL PASSED');
process.exitCode = fail.length ? 1 : 0;
