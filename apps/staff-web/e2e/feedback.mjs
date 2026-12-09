// Browser test: a front-desk person reports a problem from the header, the owner sees it in the bell and the queue, asks a question, the reporter answers,
// the owner marks it fixed with a note, and the reporter confirms. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
const BASE = process.env.STAFF_URL ?? 'http://localhost:3001';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
async function login(email) {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click();
  await page.getByRole('navigation').first().waitFor({ timeout: 10000 });
  return page;
}
const hira = await login('hira@sunset.local');
await hira.getByRole('link', { name: 'Help', exact: true }).first().click();
await hira.getByRole('link', { name: 'Report a problem' }).first().click();
await hira.getByRole('dialog').waitFor();
await hira.getByLabel('Short title').fill('Receipt will not print');
await hira.getByLabel('What happened?').fill('On the check-out screen the receipt button does nothing.');
await hira.getByLabel('How much does it get in the way?').selectOption('HIGH');
await hira.getByRole('button', { name: 'Send' }).click();
await hira.getByText(/Your report is FB-0001/).waitFor({ timeout: 10000 }); check('the report is sent and gets a number', true);
await hira.getByRole('button', { name: 'Close' }).last().click().catch(() => {});

const owner = await login('owner@sunset.local');
await owner.getByRole('button', { name: /Alerts/ }).first().click();
check('the owner sees it in the bell', await owner.getByText(/New report: FB-0001/).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await owner.getByText(/New report: FB-0001/).first().click();
await owner.getByRole('dialog').getByText('Receipt will not print').first().waitFor({ timeout: 10000 }); check('it opens from the bell', true);
await owner.getByLabel(/Message to the person/).fill('Which printer is it?');
await owner.getByRole('button', { name: 'Ask a question' }).click();
await owner.getByText('We need to ask you').first().waitFor({ timeout: 10000 }); check('the owner asks a question', true);

await hira.evaluate(() => { window.location.hash = '/feedback'; }); await hira.reload();   // the list refreshes every 30 seconds; reload instead of waiting
await hira.getByRole('heading', { name: 'Feedback and problems' }).waitFor();
check('the reporter sees the step', await hira.getByText('We need to ask you').first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await hira.getByRole('button', { name: 'FB-0001' }).click();
await hira.getByLabel('Add a message').fill('The Epson at the front desk');
await hira.getByRole('button', { name: 'Send message' }).click();
await hira.getByText('The Epson at the front desk').first().waitFor({ timeout: 10000 }); check('the reporter answers', true);

await owner.getByRole('button', { name: 'Close' }).last().click().catch(() => {});
await owner.evaluate(() => { window.location.hash = '/feedback?tab=queue&id=' + ''; });
await owner.getByRole('tab', { name: /Team queue/ }).waitFor({ timeout: 10000 }); check('the owner has a team queue', true);
await owner.getByRole('button', { name: 'FB-0001' }).click();
check('the answer is there', await owner.getByText('The Epson at the front desk').first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await owner.getByLabel(/Message to the person/).fill('Reinstalled the printer driver. Please print again.');
await owner.getByRole('button', { name: 'Mark as fixed' }).click();
await owner.getByText('Fixed: please check').first().waitFor({ timeout: 10000 }); check('the owner marks it fixed with a note', true);

await hira.reload(); await hira.getByRole('heading', { name: 'Feedback and problems' }).waitFor();
if (!(await hira.getByRole('dialog').count())) await hira.getByRole('button', { name: 'FB-0001' }).click();   // the report stays open in the address after a reload
await hira.getByText(/Does it work for you now/).waitFor({ timeout: 10000 });
await hira.getByRole('button', { name: /Yes, it works/ }).click();
check('the reporter confirms and it closes', await hira.getByText('Closed').first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
