// Browser test, Phase 2 D7 slice 2: languages. The owner sets Creek's default language to Arabic on Administration, Properties. A guest who has not
// chosen a language opens a Creek booking page in Arabic, right to left, with 0-9 digits; they switch to English and the page stays in English. A
// Boulevard page, whose default is English, opens in English. The owner switches their own screens to العربية from the profile menu: the menus, Today
// and the error messages read in Arabic, a screen not yet translated shows its texts in English, and the choice is kept on reload. Then back to
// English. At the end Creek's default is English again and the owner's language is English, whatever happened.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, setLang, book, addDays } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS; const stamp = Date.now().toString().slice(-6);
const own = await session('owner@sunset.local');
const props = (await own.get('/v1/me/properties')).items;
const B = props.find((p) => p.name.endsWith('Boulevard')), C = props.find((p) => p.name.endsWith('Creek'));
const restore = async () => {
  const c = (await own.get('/v1/me/properties')).items.find((p) => p.id === C.id);
  if (c.defaultLocale !== 'en') { const full = await own.get(`/v1/properties/${C.id}`); await own.patch(`/v1/properties/${C.id}`, { defaultLocale: 'en', version: full.version }); }
  await own.post('/v1/auth/locale', { locale: 'en' });
};
await restore();
const linkAt = async (p, who) => {
  const bd = (await own.get(`/v1/properties/${p.id}/today`)).businessDate;
  const types = (await own.get(`/v1/properties/${p.id}/room-types`)).items.filter((t) => t.status === 'ACTIVE').map((t) => t.code);
  for (const ahead of [40 + (Number(stamp) % 150), 75, 120]) for (const type of types) {   // the first room type and date that has a price and a free room
    const b = await book(own, p.id, { name: `${who} ${stamp}`, phone: `0302${stamp}${p === B ? 1 : 2}`, arrival: addDays(bd, ahead), nights: 2, type }).catch(() => null);
    if (b) return (await own.get(`/v1/properties/${p.id}/reservations/${b.id}/guest-link`)).token;
  }
  throw new Error(`no bookable room at ${p.name}`);
};
const creekToken = await linkAt(C, 'Arabic Page'), blvdToken = await linkAt(B, 'English Page');

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const lang = (pg) => pg.evaluate(() => [document.documentElement.lang, document.documentElement.dir]);
try {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); page.setDefaultTimeout(10_000);
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  check('the sign-in page and the app start in English for this owner', (await lang(page))[0] === 'en');

  // 1. Creek's default language, on the branch's details
  await page.evaluate((id) => { window.location.hash = `/admin?tab=properties&p=${id}`; }, C.id);
  const sel = page.getByLabel('Default language'); await sel.waitFor();
  check('the default language offers English, Urdu and Arabic, each in its own script', JSON.stringify(await sel.locator('option').allInnerTexts()) === JSON.stringify(['English', 'اردو', 'العربية']));
  check('the help says what the default does', await page.getByText('The guest page opens in this language for a guest who has not chosen one').isVisible());
  await sel.selectOption('ar'); await page.getByRole('button', { name: 'Save details' }).click();
  await page.getByText(`Saved for ${C.name}`).waitFor();
  check("the branch's default is saved", (await own.get('/v1/me/properties')).items.find((p) => p.id === C.id).defaultLocale === 'ar');

  // 2. a guest who has not chosen a language
  const gctx = await browser.newContext({ viewport: { width: 390, height: 844 } }); const guest = await gctx.newPage(); guest.setDefaultTimeout(10_000);
  guest.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await guest.goto(`${BASE}/#/b/${creekToken}`); await guest.locator('#bk-pay').waitFor();
  await guest.waitForFunction(() => document.documentElement.lang === 'ar');
  check('the Creek guest page opens in Arabic, right to left', JSON.stringify(await lang(guest)) === JSON.stringify(['ar', 'rtl']));
  const body = await guest.locator('body').innerText();
  check('its headings and buttons are Arabic', body.includes('السعر والدفع') && body.includes('سجّل وصولك أسرع') && body.includes('الرصيد المستحق') && !body.includes('Price and payment'));
  check('digits stay 0-9 (the booking number and the nights)', /\d/.test(body) && !/[٠-٩]/.test(body));
  check('check-in and check-out times read the Arabic way (2:00 م), not AM/PM', /\d{1,2}:\d{2} [صم]/.test(body) && !/\d (AM|PM)\b/.test(body));
  check('nothing runs off the side', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  if (shots) await guest.screenshot({ path: `${shots}/d7-guest-arabic.png`, fullPage: false });
  check('the guest can switch to English or Urdu at the top', await guest.getByRole('button', { name: 'English' }).isVisible() && await guest.getByRole('button', { name: 'اردو' }).isVisible());
  await guest.getByRole('button', { name: 'English' }).click(); await guest.waitForFunction(() => document.documentElement.lang === 'en');
  check('after switching, the page reads in English', await guest.getByText('Price and payment', { exact: true }).first().isVisible());
  await guest.reload(); await guest.locator('#bk-pay').waitFor(); await guest.waitForTimeout(800);
  check("the guest's own choice is kept over the branch's default", (await lang(guest))[0] === 'en');
  const fresh = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage(); fresh.setDefaultTimeout(10_000);
  await fresh.goto(`${BASE}/#/b/${blvdToken}`); await fresh.locator('#bk-pay').waitFor(); await fresh.waitForTimeout(800);
  check('a Boulevard page, whose default is English, opens in English', JSON.stringify(await lang(fresh)) === JSON.stringify(['en', 'ltr']));

  // 3. the owner's own screens in Arabic
  await setLang(page, 'ar'); await page.waitForFunction(() => document.documentElement.lang === 'ar');
  check('the staff app turns right to left', (await lang(page))[1] === 'rtl');
  const nav = page.getByRole('navigation', { name: 'التنقل الرئيسي' }).first();
  check('the menu reads in Arabic', await nav.isVisible() && (await nav.innerText()).includes('اليوم'));
  await page.evaluate(() => { window.location.hash = '/today'; }); await page.waitForTimeout(800);
  check('Today reads in Arabic', (await page.locator('main').innerText()).includes('الوصول'));
  if (shots) await page.screenshot({ path: `${shots}/d7-staff-arabic.png` });
  await page.evaluate((id) => { window.location.hash = `/admin?tab=properties&p=${id}`; }, C.id); await page.getByLabel('اللغة الافتراضية').waitFor();
  check('a screen not yet in Arabic shows its texts in English, its shared parts in Arabic', await page.getByRole('button', { name: 'Save details' }).isVisible() && await page.getByLabel('اللغة الافتراضية').isVisible());
  const bad = await own.patch(`/v1/properties/${C.id}`, { defaultLocale: 'fr', version: 0 }).then(() => null, (e) => e);
  check('(the API refuses a language it does not know)', bad && /400|VALIDATION/.test(String(bad.message ?? bad)));
  await page.reload(); await page.getByRole('navigation', { name: 'التنقل الرئيسي' }).first().waitFor();
  check('the choice is kept for the account after a reload', (await lang(page))[0] === 'ar' && (await own.get('/v1/auth/me')).user.locale === 'ar');

  // 4. back to English
  await setLang(page, 'en'); await page.waitForFunction(() => document.documentElement.lang === 'en');
  check('back in English, left to right', JSON.stringify(await lang(page)) === JSON.stringify(['en', 'ltr']) && await page.getByRole('navigation', { name: /Main navigation/ }).first().isVisible());
} catch (e) {
  console.log('ERROR', e.message); fail.push(e.message);
} finally {
  await restore().catch((e) => fail.push(`restore: ${e.message}`));
  await browser.close();
}
console.log(fail.length ? `FAILED: ${fail.length}` : 'ALL PASSED');
process.exit(fail.length ? 1 : 0);
