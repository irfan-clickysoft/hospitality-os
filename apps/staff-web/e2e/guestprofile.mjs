// Browser test, Phase 1 A4: the guest profile — VIP level, preferences, consent, spend, and merging two profiles with a second person's check.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const hira = await session('hira@sunset.local');
const tag = String(Date.now()).slice(-7);
const name = `Profile Test ${tag}`;
const a = await hira.post('/v1/guests', { fullName: name, phone: `0304${tag}`, nationality: 'PK' });
const b = await hira.post('/v1/guests', { fullName: `${name} B`, phone: `0304-${tag}`, email: `p${tag}@example.com`, nationality: 'PK', allowDuplicate: true });

const browser = await chromium.launch({ args: ['--no-sandbox'] });
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/Email/).fill(email); await page.getByLabel(/Password/).fill(PASSWORD); await page.getByRole('button', { name: /sign in/i }).click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  return page;
};
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);

const page = await signIn('hira@sunset.local');
await go(page, `/guests?q=${encodeURIComponent(name)}&guest=${a.id}`);
const panel = page.getByRole('dialog');
await panel.getByRole('heading', { name: 'Stays and spending' }).waitFor();
await panel.getByRole('combobox', { name: /^VIP level/ }).selectOption({ label: 'VIP' });
await page.waitForResponse((r) => r.url().includes(`/v1/guests/${a.id}/vip-level`) && r.ok());
await panel.getByLabel('High floor').check();
await page.waitForResponse((r) => r.url().includes(`/v1/guests/${a.id}/preferences`) && r.ok());
await panel.getByLabel('WhatsApp: About their stay').selectOption('yes');
await page.waitForResponse((r) => r.url().includes(`/v1/guests/${a.id}/consent`) && r.ok());
await panel.getByLabel('WhatsApp: Offers and news').selectOption('no');
await page.waitForResponse((r) => r.url().includes(`/v1/guests/${a.id}/consent`) && r.ok());
let p = await hira.get(`/v1/guests/${a.id}/profile`);
check('VIP level saved', p.vipLevel?.code === 'VIP');
check('preference saved', p.preferences.map((x) => x.code).join() === 'HIGH_FLOOR');
check('consent kept apart for service and marketing', p.consent.find((c) => c.purpose === 'SERVICE')?.granted === true && p.consent.find((c) => c.purpose === 'MARKETING')?.granted === false);
check('the other profile shows as maybe the same person', await panel.getByText(`${name} B`).isVisible());
await panel.getByRole('button', { name: 'Merge into this profile' }).click();
await panel.getByLabel('Why they are the same person').fill('Same phone number, typed twice');
await panel.getByRole('button', { name: 'Send for a second check' }).click();
await panel.getByText('Waiting for a second check').waitFor();
check('the asker cannot approve their own merge', (await panel.getByRole('button', { name: 'Approve merge' }).count()) === 0);
if (shots) await page.screenshot({ path: `${shots}/a4-1-profile.png`, fullPage: true });

const mgr = await signIn('manager@sunset.local');
await go(mgr, '/guests');
const card = mgr.getByRole('region', { name: 'Possible duplicate profiles' });
await card.waitFor();
const row = card.locator('div.stack', { hasText: `Merge ${name} B into ${name}` }).first();
await row.getByRole('button', { name: 'Approve merge' }).click();
await mgr.waitForResponse((r) => r.url().includes('/approve') && r.ok());
if (shots) await mgr.screenshot({ path: `${shots}/a4-2-merged.png`, fullPage: true });
const gone = await hira.get(`/v1/guests/${b.id}`);
check('a second person approved the merge', gone.mergedInto === a.id);
const kept = await hira.get(`/v1/guests/${a.id}`);
check('the kept profile took the e-mail it lacked', kept.email === `p${tag}@example.com`);
await go(mgr, `/guests?guest=${b.id}`);
await mgr.getByText('This profile was merged').waitFor();
await mgr.getByRole('button', { name: 'Open that profile' }).click();
await mgr.getByRole('dialog').getByRole('heading', { name }).waitFor();
check('the merged profile leads to the kept one', true);

await browser.close();
console.log(fail.length ? `\n${fail.length} failed` : '\nall passed');
process.exit(fail.length ? 1 : 0);
