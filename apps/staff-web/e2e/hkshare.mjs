// Browser test, Phase 1 A8: the supervisor shares out the day's housekeeping by credits, floor and skill, moves a room in the plan and applies it;
// a room found in use that the desk shows empty is listed until resolved. It hands the tasks back and restores what it changed.
import { chromium } from 'playwright';
import { BASE, PASSWORD, session, mainNav } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const shots = process.env.SHOTS;
const owner = await session('owner@sunset.local'); await owner.post('/v1/auth/locale', { locale: 'en' });
const pid = (await owner.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id;
const hk = `/v1/properties/${pid}/housekeeping`;
const team0 = await owner.get(`${hk}/team`);
const people = team0.items.filter((m) => !/front desk|property admin|supervisor/i.test(m.name));      // the two room attendants
const bilal = people.find((m) => m.name.startsWith('Bilal')); const other = people.find((m) => m !== bilal);
const floor1 = team0.floors.find((f) => f.name === 'Floor 1');
const before = await owner.get(`${hk}/board`);
const unassigned = before.rooms.flatMap((r) => r.tasks.filter((t) => t.status === 'PENDING' && !t.assignee).map((t) => t.id));
let applied = false; let cur = null; let flaggedRoom = null;

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1366, height: 1000 } })).newPage(); cur = page;
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  const plans = []; page.on('response', async (r) => { if (r.url().endsWith(`${hk}/allocate`) && r.ok()) plans.push(await r.json().catch(() => null)); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await mainNav(page).waitFor();
  await page.evaluate(() => { window.location.hash = '/housekeeping?tab=board'; });
  await page.getByRole('button', { name: 'Share out tasks' }).click();
  const sheet = page.getByRole('dialog');
  const duty = sheet.getByRole('group', { name: 'On duty today' });
  await duty.getByLabel(bilal.name, { exact: true }).waitFor();
  for (const m of team0.items) { const box = duty.getByLabel(m.name, { exact: true }); const want = people.includes(m); if ((await box.isChecked()) !== want) await box.click(); }

  // Bilal usually works Floor 1
  await duty.getByRole('listitem').filter({ hasText: bilal.name }).getByRole('button', { name: 'Floors and skills' }).click();
  const prof = sheet.getByRole('group', { name: `Floors and skills of ${bilal.name}` });
  for (const f of team0.floors) { const box = prof.getByLabel(f.name, { exact: true }); if ((await box.isChecked()) !== (f.id === floor1.id)) await box.click(); }
  await prof.getByRole('button', { name: 'Save' }).click();
  await duty.getByText(`Usually on ${floor1.name}`).waitFor();
  check('the profile is saved', (await owner.get(`${hk}/team`)).items.find((m) => m.id === bilal.id).floorIds.join() === floor1.id);

  await sheet.getByRole('button', { name: 'Show the plan' }).click();
  await sheet.getByRole('heading', { name: 'The plan' }).waitFor();
  const mine = sheet.getByRole('region', { name: bilal.name });
  const rows = await mine.getByRole('row').allInnerTexts();
  const onFloor1 = before.rooms.filter((r) => r.floor === floor1.name).map((r) => r.number);
  check('the plan gives Bilal rooms on his floor, marked so', rows.some((x) => onFloor1.some((n) => x.startsWith(n)) && x.includes('Their floor')));
  const first = plans.at(-1);
  check('every task nobody had is either planned or shown as left over, with why', first.plan.length + first.leftover.length === unassigned.length && (first.leftover.length === 0 || await sheet.getByRole('region', { name: 'Not given to anyone' }).isVisible()));
  check('nobody is planned past a full shift', first.attendants.every((a) => a.after <= a.maxCredits));
  // move one of the other attendant's rooms to Bilal
  const theirs = sheet.getByRole('region', { name: other.name });
  const pick = theirs.getByRole('combobox').first();
  const roomNo = ((await pick.getAttribute('aria-label')) ?? '').replace('Who cleans room ', '');
  await pick.selectOption({ label: bilal.name });
  await mine.getByRole('row').filter({ hasText: 'Moved by you' }).first().waitFor();
  check('a moved room shows it was moved by the supervisor', (await mine.getByRole('row').filter({ hasText: 'Moved by you' }).count()) === 1);
  if (shots) await page.screenshot({ path: `${shots}/a8-1-plan.png`, fullPage: true });
  await sheet.getByRole('button', { name: /^Share out \d+ room/ }).click();
  const movedId = plans.at(-1).plan.find((x) => x.why === 'SUPERVISOR')?.taskId;
  await page.getByRole('status').filter({ hasText: /room\(s\) shared out/ }).waitFor();
  applied = true; const last = plans.at(-1);
  const after = await owner.get(`${hk}/board`);
  check('every planned task now has its person; only the left-over ones have none', last.applied && after.summary.unassigned === last.leftover.length);
  check('the moved room went to Bilal', after.rooms.flatMap((r) => r.tasks).find((t) => t.id === movedId)?.assignee?.id === bilal.id);

  // a room the desk shows empty is found in use
  const empty = after.rooms.find((r) => r.occupancy === 'VACANT' && !r.found?.discrepancy); flaggedRoom = empty.number;
  await page.getByRole('button', { name: new RegExp(`^Room ${empty.number} `) }).click();
  const rs = page.getByRole('dialog');
  await rs.getByRole('button', { name: 'Yes, in use' }).click();
  await rs.getByText('your supervisor will check it').waitFor();
  check('the attendant is told the desk disagrees', true);
  await rs.getByRole('button', { name: 'Close' }).last().click();
  const list = page.getByRole('region', { name: 'Housekeeping and the front desk disagree' });
  await list.waitFor({ timeout: 25000 });
  const item = list.getByRole('listitem').filter({ hasText: `Room ${empty.number}` });
  check('the board lists the room for the supervisor', await item.getByText('In use, desk shows empty').isVisible());
  check('the tile is flagged', (await page.getByRole('button', { name: new RegExp(`^Room ${empty.number} .*In use, desk shows empty`) }).count()) === 1);
  if (shots) await page.screenshot({ path: `${shots}/a8-2-disagree.png` });
  await item.getByRole('button', { name: 'Resolve' }).click();
  await list.getByLabel('What you found out').fill('Staff member resting between shifts; room made up again');
  await list.getByRole('button', { name: 'Mark resolved' }).click();
  await item.waitFor({ state: 'detached', timeout: 15000 });
  check('once resolved it leaves the list', !(await owner.get(`${hk}/discrepancies`)).items.some((x) => x.roomNumber === empty.number));
} catch (e) { console.log('ERROR', e.message.split('\n').slice(0, 3).join(' | ')); fail.push(e.message.split('\n')[0]); if (shots && cur) await cur.screenshot({ path: `${shots}/a8-error.png`, fullPage: true }).catch(() => {}); } finally {
  await browser.close();
  if (applied) for (let i = 0; i < unassigned.length; i += 100) await owner.post(`${hk}/tasks/assign`, { taskIds: unassigned.slice(i, i + 100), assigneeId: null }).catch((e) => console.log('cleanup', e.message));
  for (const d of (await owner.get(`${hk}/discrepancies`).catch(() => ({ items: [] }))).items.filter((x) => x.roomNumber === flaggedRoom)) await owner.post(`${hk}/discrepancies/${d.id}/resolve`, { note: 'Browser test check' }).catch(() => {});
  await owner.put(`${hk}/team/${bilal.id}`, { skills: bilal.skills, floorIds: bilal.floorIds, maxCredits: bilal.maxCredits }).catch(() => {});
}
console.log(fail.length ? `\n${fail.length} FAILED` : '\nALL PASSED');
process.exit(fail.length ? 1 : 0);
