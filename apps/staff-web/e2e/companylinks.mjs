// Browser test, Phase 2 D2 slice 1: on a company's sheet the manager adds contacts with what they look after, changes one and removes one; on a guest's
// profile the manager links the company the guest works for and a family member; the link shows on the other guest and on the company; the desk can add
// family but is not offered companies; phone width and Urdu. The company is archived at the end.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const mgr = await session('manager@sunset.local');
const hira = await session('hira@sunset.local');
const tag = String(Date.now()).slice(-6);
const co = await mgr.post('/v1/companies', { name: `Linktest Traders ${tag}` });
const omar = await hira.post('/v1/guests', { fullName: `Linkguest Omar ${tag}`, phone: `0307${tag}1`, nationality: 'PK' });
const zara = await hira.post('/v1/guests', { fullName: `Linkguest Zara ${tag}`, phone: `0307${tag}2`, nationality: 'PK' });
const adam = await hira.post('/v1/guests', { fullName: `Linkguest Adam ${tag}`, phone: `0307${tag}3`, nationality: 'PK' });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  return page;
};
let cur = null;
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
try {
  await mgr.post('/v1/auth/locale', { locale: 'en' });
  const page = await signIn('manager@sunset.local'); cur = page;

  // 1. the company's contacts
  await go(page, '/reservations?tab=companies');
  await page.getByLabel(/Search companies|Find a company|Search/).first().fill(`Linktest Traders ${tag}`);
  await page.getByRole('button', { name: new RegExp(`Linktest Traders ${tag}`) }).click();
  const contacts = page.getByRole('region', { name: 'Contacts' });
  await contacts.waitFor({ timeout: 10000 });
  check('a new company has no contacts yet', await contacts.getByText('No contacts yet.').isVisible());
  await contacts.getByRole('button', { name: 'Add contact' }).click();
  const form = contacts.getByRole('group', { name: 'Add contact' });
  await form.getByLabel('Name', { exact: true }).fill('Ali Raza');
  await form.getByLabel('Job title (optional)').fill('Accounts payable');
  await form.getByLabel('Bookings').uncheck(); await form.getByLabel('Bills').check();
  check('the save waits for a phone or an e-mail', await form.getByRole('button', { name: 'Save contact' }).isDisabled());
  await form.getByLabel('E-mail').fill(`ap${tag}@linktest.example`);
  await form.getByRole('button', { name: 'Save contact' }).click();
  await contacts.getByRole('listitem', { name: 'Ali Raza' }).waitFor();
  await contacts.getByRole('button', { name: 'Add contact' }).click();
  const f2 = contacts.getByRole('group', { name: 'Add contact' });
  await f2.getByLabel('Name', { exact: true }).fill('Hina Malik'); await f2.getByLabel('Phone').fill('03215556677');
  await f2.getByRole('button', { name: 'Save contact' }).click();
  await contacts.getByRole('listitem', { name: 'Hina Malik' }).waitFor();
  let list = (await mgr.get(`/v1/companies/${co.id}/contacts`)).items;
  check('both contacts are saved with what they look after', JSON.stringify(list.map((c) => [c.fullName, c.roles])) === JSON.stringify([['Ali Raza', ['BILLS']], ['Hina Malik', ['BOOKINGS']]]));
  await contacts.getByRole('button', { name: 'Edit Ali Raza' }).click();
  await contacts.getByRole('group', { name: 'Edit Ali Raza' }).getByLabel('Sales').check();
  await contacts.getByRole('group', { name: 'Edit Ali Raza' }).getByRole('button', { name: 'Save contact' }).click();
  await page.waitForTimeout(800);
  await contacts.getByRole('button', { name: 'Remove Hina Malik' }).click();
  await page.waitForTimeout(800);
  list = (await mgr.get(`/v1/companies/${co.id}/contacts`)).items;
  check('a contact is changed and another removed', list.length === 1 && list[0].roles.join() === 'BILLS,SALES');
  check('the contact shows what they look after', await contacts.getByRole('listitem', { name: 'Ali Raza' }).getByText('Sales').isVisible());
  if (shots) await contacts.screenshot({ path: `${shots}/d2c-1-contacts.png` });

  // 2. the guest's links: the company they work for and family
  await go(page, `/guests?guest=${omar.id}`);
  const links = page.getByRole('region', { name: 'Links' });
  await links.waitFor({ timeout: 10000 });
  check('a guest with no links says so', await links.getByText('No links yet.').isVisible());
  await links.getByRole('button', { name: 'Add a link' }).click();
  await links.getByLabel('Find a company').fill(`Linktest Traders ${tag}`);
  await links.getByRole('button', { name: `Choose Linktest Traders ${tag}` }).click();
  await links.getByLabel('Their job (optional)').fill('Finance manager');
  await links.getByRole('button', { name: 'Add link' }).click();
  await links.getByText(`Linktest Traders ${tag}`).waitFor();
  await links.getByRole('button', { name: 'Add a link' }).click();
  await links.getByRole('combobox', { name: /^Link to/ }).selectOption('FAMILY');
  await links.getByLabel('Find a guest by name or phone').fill(`Linkguest Zara ${tag}`);
  await links.getByRole('button', { name: `Choose Linkguest Zara ${tag}` }).click();
  await links.getByLabel('What they are to this guest (optional)').fill('wife');
  await links.getByRole('button', { name: 'Add link' }).click();
  await links.getByRole('button', { name: `Open Linkguest Zara ${tag}` }).waitFor();
  const om = await mgr.get(`/v1/guests/${omar.id}/links`);
  check('the guest works for the company, with their job', om.worksFor.length === 1 && om.worksFor[0].relation === 'Finance manager');
  check('and has a wife', om.family.length === 1 && om.family[0].relation === 'wife');
  check('the link reads on the guest as "wife"', await links.getByText('· wife').isVisible());
  if (shots) await links.screenshot({ path: `${shots}/d2c-2-links.png` });
  // the other guest's profile shows the same link, read from her side
  await links.getByRole('button', { name: `Open Linkguest Zara ${tag}` }).click();
  const zl = page.getByRole('region', { name: 'Links' });
  await zl.getByText(`Linkguest Omar ${tag}`).waitFor({ timeout: 10000 });
  check('the wife\'s profile shows the link the other way round', await zl.getByText('this guest is their wife').isVisible());

  // 3. the company's sheet lists who works there
  await go(page, '/reservations?tab=companies');
  await page.getByLabel(/Search companies|Find a company|Search/).first().fill(`Linktest Traders ${tag}`);
  await page.getByRole('button', { name: new RegExp(`Linktest Traders ${tag}`) }).click();
  const people = page.getByRole('region', { name: 'People who work here' });
  await people.getByText(`Linkguest Omar ${tag}`).waitFor({ timeout: 10000 });
  check('the company lists the guest who works there', await people.getByText('Finance manager').isVisible());

  // 4. phone width
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  check('no sideways scroll on a phone', await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  if (shots) await page.screenshot({ path: `${shots}/d2c-3-phone.png`, fullPage: false });
  await page.setViewportSize({ width: 1366, height: 1000 });

  // 5. the desk: adds family, is not offered companies
  const desk = await signIn('hira@sunset.local');
  await go(desk, `/guests?guest=${adam.id}`);
  const dl = desk.getByRole('region', { name: 'Links' });
  await dl.waitFor({ timeout: 10000 });
  await dl.getByRole('button', { name: 'Add a link' }).click();
  check('the desk is not offered a company', (await dl.getByRole('combobox', { name: /^Link to/ }).locator('option').count()) === 1);
  await dl.getByLabel('Find a guest by name or phone').fill(`Linkguest Omar ${tag}`);
  await dl.getByRole('button', { name: `Choose Linkguest Omar ${tag}` }).click();
  await dl.getByLabel('What they are to this guest (optional)').fill('father');
  await dl.getByRole('button', { name: 'Add link' }).click();
  await dl.getByRole('button', { name: `Open Linkguest Omar ${tag}` }).waitFor();
  check('the desk linked the father', (await hira.get(`/v1/guests/${omar.id}/links`)).family.length === 2);

  // 6. Urdu
  await go(page, '/guests'); await page.keyboard.press('Escape'); await page.waitForTimeout(500);
  await page.getByRole('button', { name: 'Your profile' }).click(); await page.getByRole('button', { name: 'اردو' }).click();
  await page.waitForTimeout(800); await go(page, `/guests?guest=${omar.id}`);
  await page.getByRole('heading', { name: 'تعلقات' }).waitFor({ timeout: 10000 }).catch(() => {});
  check('the links block has its Urdu title', await page.getByRole('heading', { name: 'تعلقات' }).isVisible());
  if (shots) await page.getByRole('region', { name: 'تعلقات' }).screenshot({ path: `${shots}/d2c-4-urdu.png` }).catch(() => {});
  check('the page reads right to left', await page.evaluate(() => document.documentElement.dir === 'rtl'));
  await page.getByRole('button', { name: 'آپ کی پروفائل' }).click().catch(() => {}); await page.getByRole('button', { name: 'English' }).click().catch(() => {});
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/d2c-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  await mgr.post('/v1/auth/locale', { locale: 'en' }).catch(() => {});
  await mgr.put(`/v1/companies/${co.id}/status`, { status: 'ARCHIVED', reason: 'Browser test company' }).catch((e) => console.log('archive', e.code, e.message));
}
console.log(fail.length ? `${fail.length} FAILED` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
