// Browser test: a checked-in guest reports a problem from their booking link on a phone (urgent: AC). The inbox shows it at the top; staff open it
// from there, write to the guest and resolve it; the guest reads the reply, says it is still not right, and the case opens again. Run after scripts/reset-dev.sh.
import { chromium } from 'playwright';
import { session, BASE, book, cnic, mainNav } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const seen = (loc, timeout = 10000) => loc.waitFor({ timeout }).then(() => true).catch(() => false);
const stamp = Date.now().toString().slice(-6);
const SHOTS = process.env.SHOTS ?? '/tmp';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const shown = (img) => img.evaluate((el) => el.complete && el.naturalWidth > 0).catch(() => false);
const owner = await session('owner@sunset.local'); const hira = await session('hira@sunset.local'); const sana = await session('sana@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
const bd = (await hira.get(`${P}/today`)).businessDate;
const rooms = Object.fromEntries((await hira.get(`${P}/rooms`)).items.map((r) => [r.number, r.id]));
await sana.put(`${P}/housekeeping/rooms/${rooms['104']}/status`, { status: 'CLEAN' }).catch(() => {});
const name = `Problem Guest ${stamp}`;
const b = await book(hira, pid, { name, phone: `0300${stamp}8`, arrival: bd, type: 'STD', nights: 1 });
const { token } = await hira.get(`${P}/reservations/${b.id}/guest-link`);
check('before check-in the booking page has no problem form', (await hira.get(`/v1/guest/booking/${token}`)).problems === null);
await hira.post(`${P}/reservations/${b.id}/rooms/${b.line}/check-in`, { roomId: rooms['104'], occupants: [{ fullName: name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: cnic(Number(stamp.slice(-3))), nationality: 'PK' }] });

// ── the guest, on a phone
const guest = await (await browser.newContext({ viewport: { width: 390, height: 860 } })).newPage();
guest.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await guest.goto(`${BASE}/#/b/${token}`);
const block = guest.locator('section', { has: guest.getByRole('heading', { name: 'Something not right?' }) });
check('a checked-in guest can report a problem', await seen(block, 15000));
await block.getByRole('button', { name: 'Report a problem' }).click();
const send = block.getByRole('button', { name: 'Send to the front desk' });
check('nothing is sent before saying what is wrong', await send.isDisabled());
await block.getByRole('button', { name: 'AC / heating' }).click();
await block.getByLabel('Tell us what is wrong').fill('The AC blows warm air and the room is very hot');
await block.getByLabel(/It is urgent/).check();
await block.locator('input[type=file]').setInputFiles({ name: 'ac-unit.png', mimeType: 'image/png', buffer: PNG });
check('the picture is ready to go with the report', await seen(block.getByText('1 chosen')));
await send.click();
const sent = block.getByText(/The front desk has been told\. Your reference is CASE-/);
check('the guest is told the front desk knows, with a reference', await seen(sent));
const ref = (await sent.innerText()).match(/CASE-[A-Z0-9-]+/)?.[0];
const card = block.locator(`[data-report="${ref}"]`);
check('the report is listed as received and urgent', await seen(card.getByText('Received')) && (await card.innerText()).includes('Urgent'));
await card.getByRole('img', { name: 'Your picture 1' }).waitFor({ timeout: 10000 }).catch(() => {});
check('the picture went with the report and shows on it', await shown(card.getByRole('img', { name: 'Your picture 1' })));
await card.locator('input[type=file]').setInputFiles({ name: 'ceiling.png', mimeType: 'image/png', buffer: PNG });
check('another picture can be added to the report', await seen(block.getByText('Picture added.')) && await seen(card.getByRole('img', { name: 'Your picture 2' })));
check('no sideways scroll on a phone', await guest.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
await guest.screenshot({ path: `${SHOTS}/guestproblem-sent.png`, fullPage: true }).catch(() => {});

// ── the desk
const inbox = (await owner.get(`${P}/inbox`)).items;
const item = inbox.find((i) => i.kind === 'GUEST_PROBLEM_URGENT' && i.roomNumber === '104');
check('the inbox puts the urgent report first, as a blocker', !!item && item.level === 'BLOCKER' && inbox.findIndex((i) => i === item) === 0);
const caseId = item?.id.split(':')[1];
const desk = await (await browser.newContext({ viewport: { width: 1280, height: 1000 } })).newPage();
desk.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
await desk.goto(BASE);
await desk.getByLabel(/Company code/).fill('sunset'); await desk.getByLabel(/^Email/).fill('owner@sunset.local'); await desk.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await desk.locator('form button.primary').click(); await mainNav(desk).waitFor();
await desk.evaluate(() => { window.location.hash = '/inbox'; });
await desk.getByRole('link', { name: /Urgent, room 104: the guest reports a problem \(AC \/ heating\)/ }).first().click();
const sheet = desk.locator('.sheet').last();
check('the inbox opens the case itself', await seen(sheet.getByText(ref)) && (await sheet.getByText('Guest’s booking link').count()) === 1);
check('staff see the guest’s two pictures with the complaint', (await owner.get(`${P}/cases/${caseId}`)).photos.filter((x) => x.byGuest).length === 2);
const reply = sheet.getByRole('group', { name: 'Message to the guest' });
await reply.getByRole('button', { name: 'Write to the guest' }).click();
await reply.getByLabel('Message').fill('Sorry about this. Our technician is coming to room 104 now.');
await reply.getByRole('button', { name: 'Show it to the guest' }).click();
check('the message is saved and the case is being handled', await seen(reply.getByText(/Our technician is coming/)) && (await owner.get(`${P}/cases/${caseId}`)).status === 'IN_PROGRESS');
await desk.screenshot({ path: `${SHOTS}/guestproblem-desk.png`, fullPage: true }).catch(() => {});

// ── the guest reads it; once resolved, says it is still not right
await guest.reload(); await block.waitFor({ timeout: 15000 });
check('the guest sees someone is on it, and the hotel’s message', await seen(card.getByText('Someone is on it')) && (await card.innerText()).includes('Our technician is coming'));
await owner.post(`${P}/cases/${caseId}/resolve`, { note: 'Gas refilled, cooling again' });
await guest.reload(); await block.waitFor({ timeout: 15000 });
check('the guest sees it resolved', await seen(card.getByText('Resolved')));
await card.getByRole('button', { name: 'Still not right?' }).click();
await card.getByLabel('What is still wrong?').fill('It cooled for ten minutes and now it is warm again');
await card.getByRole('button', { name: 'Tell the front desk' }).click();
check('the guest is told it is being looked at again', await seen(block.getByText('Thank you. We are looking at it again.')) && await seen(card.getByText('Someone is on it')));
const c = await owner.get(`${P}/cases/${caseId}`);
check('the case is open again with the guest’s words, under their name', c.status === 'IN_PROGRESS' && c.events.at(-1).action === 'REOPENED' && c.events.at(-1).by === name);

// ── in Urdu
await guest.getByRole('button', { name: /اردو|Language/ }).first().click();
check('the block reads in Urdu', await seen(guest.getByRole('heading', { name: 'کوئی مسئلہ ہے؟' })) && await seen(guest.locator(`[data-report="${ref}"]`).getByText('اس پر کام ہو رہا ہے')));   // the block's English heading is gone now, so find the card itself
await guest.screenshot({ path: `${SHOTS}/guestproblem-urdu.png`, fullPage: true }).catch(() => {});

await browser.close();
if (fail.length) { console.log(`\n${fail.length} FAILED`); process.exit(1); }
console.log('\nall passed');
