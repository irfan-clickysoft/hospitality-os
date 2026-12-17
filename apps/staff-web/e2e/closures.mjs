// Browser test: a manager plans a room out of order for dates ahead. A booking already assigned to the room is shown first, then taken off it when the manager says so; the closure is listed as planned and can be cancelled.
// Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, addDays } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const hira = await session('hira@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
const b = await book(hira, pid, { name: `Closure Guest ${stamp}`, phone: `0300${stamp}6`, arrival: addDays(bd, 10), type: 'STD', nights: 2 });
await hira.put(`${P}/reservations/${b.id}/rooms/${b.line}/assignment`, { roomId: rooms['104'] });

const page = await (await browser.newContext({ viewport: { width: 1280, height: 1300 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
await page.evaluate(() => { window.location.hash = '/tasks?tab=closures'; });
await page.getByRole('button', { name: 'Plan a closure' }).click();
const dlg = page.getByRole('dialog').last();
await dlg.getByRole('button', { name: /^104/ }).click();
await dlg.getByLabel('Closed from').fill(addDays(bd, 8)); await dlg.getByLabel('Back in service on').fill(addDays(bd, 20));
await dlg.getByRole('button', { name: 'Renovation' }).click();
check('the guest with that room is shown before anything is saved', await dlg.getByText(new RegExp(`booking\\(s\\) are assigned`)).waitFor({ timeout: 10000 }).then(() => true).catch(() => false) && await dlg.getByText(new RegExp(`Closure Guest ${stamp}`)).count() > 0);
check('it cannot be saved until the manager agrees to take them off', await dlg.getByRole('button', { name: 'Close the rooms' }).isDisabled());
await dlg.getByLabel(/Take these guests off the room/).check();
await dlg.getByRole('button', { name: 'Close the rooms' }).click();
check('the closure is listed as planned', await page.getByText(/Room 104/).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
const after = (await hira.get(`${P}/reservations/${b.id}`)).lines[0];
check('the booking stays and needs a room again', after.assignedRoom === null && after.status === 'CONFIRMED');
await page.getByRole('button', { name: 'Cancel this closure' }).first().click();
check('cancelling a planned closure removes it', await page.getByText('None.').first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
