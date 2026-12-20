// Browser test: a repair job raised from a complaint. A guest in room 104 complains that the AC blows warm air; the manager opens the complaint,
// raises a repair job (room, kind and priority already filled in), follows the link to the job and back; when the job is done the inbox says to
// check with the guest, and the complaint's history shows every step. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, cnic, mainNav } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const seen = (loc, timeout = 10000) => loc.waitFor({ timeout }).then(() => true).catch(() => false);
const stamp = Date.now().toString().slice(-6);
const SHOTS = process.env.SHOTS ?? '/tmp';
const owner = await session('owner@sunset.local'); const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
await sana.put(`${P}/housekeeping/rooms/${rooms['104']}/status`, { status: 'CLEAN' }).catch(() => {});
const name = `Warm Room ${stamp}`;
const b = await book(hira, pid, { name, phone: `0300${stamp}9`, arrival: bd, type: 'STD', nights: 1 });
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms['104'], occupants: [{ fullName: name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] });
const c = await owner.post(`${P}/cases`, { type: 'SERVICE_FAILURE', category: 'AC / heating', severity: 'HIGH', reservationId: b.id, channel: 'PHONE', description: 'The AC blows warm air' });

const page = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await page.goto(BASE);
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click(); await mainNav(page).waitFor();
await page.evaluate((id) => { window.location.hash = `/tasks?tab=cases&id=${id}`; }, c.id);
let sheet = page.locator('.sheet').last();
const box = sheet.getByRole('group', { name: 'Repair jobs' });
check('the complaint has no repair job yet', await seen(box.getByText('No repair job yet.'), 15000));
await box.getByRole('button', { name: 'Raise a repair job' }).click();
check('the job is filled in from the complaint: what, which room, how urgent', (await box.getByLabel('What is wrong').inputValue()) === 'AC / heating · Room 104'
  && (await box.getByLabel('Kind').inputValue()) === 'AC' && (await box.getByLabel('How urgent').inputValue()) === '2' && (await box.getByLabel('More details').inputValue()) === 'The AC blows warm air');
await box.getByRole('button', { name: 'Send to maintenance' }).click();
const jobLink = box.getByRole('link', { name: /-WO\d+ · AC \/ heating · Room 104/ });
check('the job is listed on the complaint', await seen(jobLink));
check('raising a second job is not offered while one is under way', (await box.getByRole('button', { name: 'Raise a repair job' }).count()) === 0);
const job = (await owner.get(`${P}/cases/${c.id}`)).repairs[0];
check('the complaint is now being handled', (await owner.get(`${P}/cases/${c.id}`)).status === 'IN_PROGRESS');
await page.screenshot({ path: `${SHOTS}/caserepair-case.png`, fullPage: true }).catch(() => {});

await jobLink.click();
sheet = page.locator('.sheet').last();
check('the link opens the job in Maintenance, for room 104, from the complaint', await seen(sheet.getByText('From complaint:'), 30000) && (await sheet.getByText(job.number).count()) > 0 && (await sheet.getByRole('link', { name: c.ref }).count()) === 1 && (await sheet.getByText('Room 104').count()) > 0);
await page.screenshot({ path: `${SHOTS}/caserepair-job.png`, fullPage: true }).catch(() => {});

await owner.post(`${P}/work-orders/${job.id}/start`, {});
await owner.post(`${P}/work-orders/${job.id}/done`, { note: 'Gas refilled, cooling again' });
const item = (await owner.get(`${P}/inbox`)).items.find((i) => i.kind === 'CASE_WORK_DONE');
check('the inbox says the repair is done: check with the guest', item?.id === `CASE_WORK_DONE:${c.id}` && item.roomNumber === '104');
await page.evaluate(() => { window.location.hash = '/inbox'; });
await page.getByRole('button', { name: 'Refresh' }).first().click();   // the list refreshes on its own every so often; the job was finished a moment ago
await page.getByRole('link', { name: new RegExp(`Repair done for ${c.ref} · AC / heating`) }).first().click();
sheet = page.locator('.sheet').last();
check('the inbox opens the complaint, whose history shows each step of the repair', await seen(sheet.getByText('Repair done')) && (await sheet.getByText('Gas refilled, cooling again').count()) > 0 && (await sheet.getByText('Repair job raised').count()) === 1);
await sheet.getByRole('button', { name: 'Mark resolved' }).click();
await sheet.getByLabel('Resolution').fill('Guest confirmed the room is cool');
await sheet.getByRole('button', { name: 'Mark resolved' }).last().click();
await page.waitForTimeout(800);
check('once resolved, the inbox no longer asks', !(await owner.get(`${P}/inbox`)).items.some((i) => i.kind === 'CASE_WORK_DONE'));

await browser.close();
if (fail.length) { console.log(`\n${fail.length} FAILED`); process.exit(1); }
console.log('\nall passed');
