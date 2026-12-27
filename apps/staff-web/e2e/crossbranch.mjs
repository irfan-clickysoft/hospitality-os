// Browser test, Phase 1 A6: one screen prices a stay at every branch and books any of them; a booking moves to another branch with its deposit and notes;
// someone who works at one branch sees only that branch.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, addDays } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const owner = await session('owner@sunset.local');
await owner.post('/v1/auth/locale', { locale: 'en' });
const props = (await owner.get('/v1/me/properties')).items;
const blvd = props.find((p) => p.name.endsWith('Boulevard')); const creek = props.find((p) => p.name.endsWith('Creek'));
// five days out: past the demo rate's 72 hours of free cancellation at any time of day, so moving the booking waives no fee (a move that would waive one
// needs someone who may waive fees, with a fresh code; the API tests cover that)
const bd = blvd.businessDate; const arrival = addDays(bd, 5);
const tag = String(Date.now()).slice(-6);
const ik = () => ({ 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
const made = [];   // [propertyId, reservationId] to cancel at the end

// a booking at Boulevard with a cash deposit and a note, to move
const g = await owner.post('/v1/guests', { fullName: `Branch Mover ${tag}`, nationality: 'PK' });
const q = await owner.post(`/v1/properties/${blvd.id}/quotes`, { arrival, departure: addDays(arrival, 2), adults: 2, children: 0, residency: 'RESIDENT', channel: 'PHONE' });
const opt = q.options.find((o) => o.bookable);
const mv = await owner.post(`/v1/properties/${blvd.id}/reservations`, { guestId: g.id, source: 'PHONE', notesInternal: 'Wants a room away from the lift', lines: [{ quoteToken: opt.quoteToken }] }, ik());
made.push([blvd.id, mv.id]);
const cur = await owner.get(`/v1/properties/${blvd.id}/cashier/sessions/current`);
const left = cur.registers?.find((r) => r.name === 'Front desk')?.left?.amount ?? '0';
const till = cur.session ?? await owner.post(`/v1/properties/${blvd.id}/cashier/sessions`, { openingFloat: left });
await owner.post(`/v1/properties/${blvd.id}/reservations/${mv.id}/payments`, { method: 'CASH', amount: '3000', kind: 'DEPOSIT' }, ik());

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
const signIn = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 900 } })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  return page;
};
const go = (page, h) => page.evaluate((x) => { window.location.hash = x; }, h);
const page = await signIn('owner@sunset.local');
const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: blvd.name }).catch(() => {});

// 1. all three branches priced side by side; Creek booked from here for a new guest
await go(page, '/reservations?tab=branches');
const crs = page.getByRole('region', { name: 'Book any branch' });
await crs.waitFor();
await crs.getByLabel('Arrival').fill(arrival);
await crs.getByLabel('Nights').fill('2');
await crs.getByRole('button', { name: 'Search all branches' }).click();
await crs.getByRole('region', { name: creek.name }).waitFor();
const shown = await crs.getByRole('heading', { level: 3 }).allInnerTexts();
check('every branch is priced on one screen', ['Boulevard', 'Creek', 'Ramna'].every((n) => shown.some((s) => s.includes(n))));
check('the cheapest choice is marked', (await crs.getByText('Cheapest').count()) >= 1);
if (shots) await page.screenshot({ path: `${shots}/a6-1-all-branches.png`, fullPage: true });
const creekCard = crs.getByRole('region', { name: creek.name });
await creekCard.getByRole('button', { name: /^Book / }).first().click();
await creekCard.getByLabel('Full name').fill(`Creek Guest ${tag}`);
await creekCard.getByLabel('Phone', { exact: true }).fill(`0301${String(Date.now()).slice(-7)}`);
const booked = page.waitForResponse((r) => r.url().includes(`/v1/properties/${creek.id}/reservations`) && r.request().method() === 'POST');
await creekCard.getByRole('button', { name: 'Confirm booking' }).click();
const br = await (await booked).json();
if (br.id) made.push([creek.id, br.id]);
await crs.getByText(`Booked at ${creek.name}: ${br.confirmationNo}.`).waitFor();
check('the booking is made at Creek', !!br.confirmationNo && (await owner.get(`/v1/properties/${creek.id}/reservations/${br.id}`)).guest.fullName === `Creek Guest ${tag}`);
await crs.getByRole('button', { name: `Open it at ${creek.name}` }).click();
await page.getByRole('heading', { name: `Creek Guest ${tag}` }).waitFor({ timeout: 8000 }).catch(() => {});
check('opening it switches to Creek and shows the booking', await page.getByRole('heading', { name: `Creek Guest ${tag}` }).isVisible());

// 2. the Boulevard booking moves to Creek with its deposit
if (await sel.count()) await sel.selectOption({ label: blvd.name }).catch(() => {});
await go(page, `/reservations/${mv.id}`);
await page.getByRole('button', { name: 'Move to another branch' }).click();
const sheet = page.getByRole('dialog', { name: new RegExp(mv.confirmationNo) });
await sheet.getByLabel('Move to').selectOption(creek.id);
const room = sheet.getByLabel(/^Room 1 /);
await page.waitForFunction(() => [...document.querySelectorAll('select')].some((s) => s.options.length > 1 && /Room 1/.test(s.closest('label')?.textContent ?? '')), null, { timeout: 10000 }).catch(() => {});
check('the room is priced at Creek for the same dates', (await room.locator('option').count()) > 1);
await sheet.getByLabel('Reason').fill('Guest prefers Creek, near the family');
if (shots) await page.screenshot({ path: `${shots}/a6-2-move.png` });
const moved = page.waitForResponse((r) => r.url().includes('/move-branch'));
await sheet.getByRole('button', { name: `Move to ${creek.name}` }).click();
const mr = await (await moved).json();
if (mr.to?.reservationId) made.push([creek.id, mr.to.reservationId]);
await sheet.getByText(/Moved to .* as /).waitFor({ timeout: 8000 }).catch(async () => console.log('MOVE', JSON.stringify(mr).slice(0, 300)));
const old = await owner.get(`/v1/properties/${blvd.id}/reservations/${mv.id}`);
const nu = mr.to ? await owner.get(`/v1/properties/${creek.id}/reservations/${mr.to.reservationId}`) : null;
check('the old booking is cancelled at Boulevard', old.status === 'CANCELLED');
check('the new booking at Creek has the guest, the note and the deposit', nu?.guest.id === g.id && nu?.notes.internal === 'Wants a room away from the lift' && nu?.guarantee.depositPaid.amount === '3000.00');
await sheet.getByRole('button', { name: `Open it at ${creek.name}` }).click();
await page.getByRole('tab', { name: 'Timeline' }).click().catch(() => {});
await page.getByText('Moved here from another branch').waitFor({ timeout: 8000 }).catch(() => {});
check('the new booking\'s history shows where it came from', await page.getByText('Moved here from another branch').isVisible());

// 3. someone who works at Boulevard only sees Boulevard
const desk = await signIn('hira@sunset.local');
await go(desk, '/reservations?tab=branches');
const dcrs = desk.getByRole('region', { name: 'Book any branch' });
await dcrs.waitFor();
await dcrs.getByLabel('Arrival').fill(arrival);
await dcrs.getByRole('button', { name: 'Search all branches' }).click();
await dcrs.getByText(/branch\(es\) not shown/).waitFor({ timeout: 8000 }).catch(() => {});
const dshown = await dcrs.getByRole('heading', { level: 3 }).allInnerTexts();
check('the desk sees only its own branch', dshown.length === 1 && dshown[0].includes('Boulevard'));
check('and is told the other branches are not shown', await dcrs.getByText('2 branch(es) not shown: you may not book there').isVisible());
} catch (e) { console.log('ERROR', e.message.split('\n')[0]); fail.push(e.message.split('\n')[0]); } finally {
  await browser.close();
  // the bookings made here are cancelled again (the moved deposit is refunded at Creek), the till is emptied: the demo day stays clean
  for (const [pid, rid] of made) await owner.post(`/v1/properties/${pid}/reservations/${rid}/cancel`, { reason: 'Browser test booking', code: 'DUPLICATE' }).catch(() => {});
  const fig = await owner.get(`/v1/properties/${blvd.id}/cashier/sessions/${till.id}`).catch(() => null);
  if (Number(fig?.expected?.amount ?? 0) > 0) await owner.post(`/v1/properties/${blvd.id}/cashier/sessions/${till.id}/drops`, { amount: fig.expected.amount, note: 'Banked after the test' }).catch((e) => console.log('drop', e.code));
  await owner.post(`/v1/properties/${blvd.id}/cashier/sessions/${till.id}/close`, { counted: '0' }).catch((e) => console.log('close till', e.code));
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
