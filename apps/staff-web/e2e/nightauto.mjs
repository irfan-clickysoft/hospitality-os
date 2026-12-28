// Browser test: a manager switches the automatic night run on; before its hour everyone reads what to have ready and the cashier is asked to close their drawer;
// while something is in the way the screens say what; and a guest the run marked as a no-show, who came after all, is brought back and checked in.
// Run after scripts/reset-dev.sh, with the API started with STEP_UP_DISABLED=1. The run itself is tested in apps/api/test/night-run-automatic.test.ts: here
// Boulevard's clock and business date are set directly in the development database (DEV_DB_ADMIN_URL), so that it is the small hours whenever the test is run.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { session, BASE, PASSWORD, addDays, book, goTab, mainNav, setLang } from './lib.mjs';
const fail = []; const check = (name, cond, extra = '') => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : ` ${extra}`)); if (!cond) fail.push(name); };
const shots = process.env.SHOTS; const DB = process.env.DEV_DB_ADMIN_URL ?? 'postgres://hos_admin:dev@localhost:5432/hos_dev';
const psql = (q) => execFileSync('psql', [DB, '-qAt', '-c', q]).toString().trim();
const hira = await session('hira@sunset.local'), mgr = await session('manager@sunset.local');
const pid = (await hira.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Boulevard')).id; const P = `/v1/properties/${pid}`;
for (const x of (await mgr.get(`${P}/cashier/sessions?status=OPEN&limit=100`)).items) await mgr.post(`${P}/cashier/sessions/${x.id}/close`, { counted: '0', note: 'Closed before the test' });
const [zone, day] = psql(`SELECT timezone, business_date FROM property WHERE id = '${pid}'`).split('|');

/** Puts the branch at this hour of its morning, with yesterday still open. Answers yesterday. */
const smallHours = (hour) => {
  let off = (((hour - new Date().getUTCHours()) % 24) + 24) % 24; if (off > 14) off -= 24;
  const today = new Date(Date.now() + off * 3_600_000).toISOString().slice(0, 10), yesterday = addDays(today, -1);
  psql(`UPDATE property SET timezone = 'Etc/GMT${off <= 0 ? '+' : '-'}${Math.abs(off)}', business_date = '${yesterday}' WHERE id = '${pid}'`);
  return yesterday;
};
const short = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const login = async (email, viewport = { width: 1200, height: 1000 }) => {
  const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE); await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click(); await mainNav(page).waitFor();
  return page;
};
const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
const readable = async (page, name) => {
  await page.waitForTimeout(400); await page.addScriptTag({ content: AXE });
  const bad = await page.evaluate(async () => (await window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } })).violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => `${v.id}: ${v.nodes[0]?.html.slice(0, 120)}`));
  check(`${name}: nothing serious for accessibility`, bad.length === 0, bad.join('; '));
};
const shot = async (page, name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); };
const wide = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

try {
  let bd = smallHours(2);
  // ── the manager switches it on
  const m = await login('manager@sunset.local'); await goTab(m, 'Night audit');
  const card = m.getByRole('group', { name: 'Automatic night run' }); await card.waitFor();
  check('it is off until someone switches it on', (await card.innerText()).includes('Someone has to press'), await card.innerText());
  await card.getByRole('button', { name: 'Switch it on…' }).click();
  const sheet = m.getByRole('dialog'); await sheet.getByLabel('Start at').waitFor();
  check('it starts at 5 AM unless changed, and says until when it tries', (await sheet.getByLabel('Start at').inputValue()) === '5' && (await sheet.innerText()).includes('until 8 AM'));
  check('guests who have not come: as the night audit always does, unless changed', await sheet.getByRole('radio', { name: /Mark them as a no-show/ }).isChecked());
  await sheet.getByLabel('Start at').selectOption({ label: '6 AM' });
  check('and says what must be done before it', (await sheet.innerText()).includes('Every night before 6 AM: check in everyone who has arrived'));
  await readable(m, 'Switching it on'); await shot(m, 'nightauto-sheet');
  await sheet.getByRole('button', { name: 'Save' }).click(); await sheet.waitFor({ state: 'detached' });
  await card.getByText('closes the day by itself at 6 AM').waitFor();
  check('the card says it is on, at which hour, and who set it', /Set by .+/.test(await card.innerText()));

  // ── before its hour
  const reg = `Night ${Math.random().toString(36).slice(2, 6)}`; await hira.post(`${P}/cashier/sessions`, { openingFloat: '0', registerName: reg });
  const h = await login('hira@sunset.local'); await goTab(h, 'Today');
  const calm = h.getByText(`${short(bd)} closes by itself at 6 AM`); await calm.waitFor();
  check('the desk reads when the day closes and what must be done before', (await h.getByText('Before then, check in everyone who has arrived').count()) > 0 && (await h.getByText('Guests who arrive now are booked on the night of').count()) > 0);
  check('and no longer that the day was not closed', (await h.getByText('has not been closed').count()) === 0);
  await h.getByRole('button', { name: /alerts|Notifications|bell/i }).first().click();
  const mine = h.getByRole('link', { name: /Your cashier drawer is still open/ }).first(); await mine.waitFor();
  check('the cashier is asked to close their own drawer', true); await shot(h, 'nightauto-today');
  await mine.click(); await h.waitForURL(/tab=cashier/); check('which opens the cashier page', true);
  check('the manager is not asked to run it', (await mgr.get(`${P}/inbox`)).items.every((i) => !i.kind.startsWith('AUDIT_')));

  // ── its hour has come, and the drawer is in the way
  bd = smallHours(6);
  psql(`UPDATE night_run_schedule SET set_at = now() - interval '1 day' WHERE property_id = '${pid}'`);
  psql(`INSERT INTO night_run_attempt (tenant_id, property_id, business_date, status, reasons, first_at, last_at, told_on, told) SELECT tenant_id, id, business_date, 'WAITING', '[{"kind":"OPEN_CASHIER_SESSION","count":1}]', now(), now(), current_date, 2 FROM property WHERE id = '${pid}'
        ON CONFLICT (tenant_id, property_id, business_date) DO UPDATE SET status = 'WAITING', reasons = excluded.reasons, last_at = now(), told = 2`);
  await h.reload(); await mainNav(h).waitFor(); await goTab(h, 'Today');
  await h.getByText(`${short(bd)} cannot close by itself yet`).waitFor();
  check('everyone at the desk sees what is in the way', (await h.getByText('In the way: Cashier sessions still open. Put this right before 9 AM').count()) > 0); await shot(h, 'nightauto-waiting');
  await m.reload(); await mainNav(m).waitFor(); await goTab(m, 'Night audit'); await card.getByText(/something is in the way/).waitFor();
  check('Night audit says when it tried, who was told, and that it tries again', /2 people were told by email\..*until 9 AM/s.test(await card.innerText()), await card.innerText());
  await readable(m, 'Night audit while it waits'); await shot(m, 'nightauto-card');
  const phone = await login('manager@sunset.local', { width: 390, height: 844 }); await goTab(phone, 'Night audit'); await phone.getByRole('group', { name: 'Automatic night run' }).waitFor();
  await phone.getByRole('button', { name: 'Change…' }).click(); await phone.getByRole('dialog').waitFor();
  check('nothing runs off a phone screen', (await wide(phone)) <= 0); await shot(phone, 'nightauto-phone');
  await phone.keyboard.press('Escape'); await setLang(phone, 'ur'); await goTab(phone, 'Night audit'); await phone.getByRole('group', { name: 'خودکار نائٹ رن' }).waitFor();
  check('and it reads in Urdu', (await phone.getByText('صبح 6 بجے').count()) > 0 && (await wide(phone)) <= 0); await shot(phone, 'nightauto-urdu'); await setLang(phone, 'en').catch(() => undefined);

  // ── a guest it marked as a no-show came after all
  // back on the hotel's own clock: the demo has prices and rooms from its own day on
  psql(`UPDATE property SET timezone = '${zone}', business_date = '${day}' WHERE id = '${pid}'`);
  for (const x of (await mgr.get(`${P}/cashier/sessions?status=OPEN&limit=100`)).items) await mgr.post(`${P}/cashier/sessions/${x.id}/close`, { counted: '0', note: 'Closed for the test' });
  const b = await book(mgr, pid, { name: `Late Guest ${reg}`, phone: `0300${String(Date.now()).slice(-7)}`, arrival: day, nights: 3 });
  await mgr.post(`${P}/reservations/${b.id}/no-show`, { reason: 'Did not arrive', code: 'DID_NOT_ARRIVE', initiator: 'SYSTEM' });
  await h.evaluate((id) => { window.location.hash = `/reservations/${id}`; }, b.id);
  await h.getByRole('button', { name: 'The guest came after all' }).click();
  await h.getByRole('dialog').getByText('the no-show fee is taken off the bill').waitFor(); await readable(h, 'Bringing the booking back'); await shot(h, 'nightauto-back');
  await h.getByRole('dialog').getByRole('button', { name: 'Bring the booking back' }).click(); await h.getByRole('dialog').waitFor({ state: 'detached' });
  await h.getByRole('link', { name: /Check in/ }).or(h.getByRole('button', { name: /Check in/ })).first().waitFor();
  const r = await mgr.get(`${P}/reservations/${b.id}`);
  check('the desk brings the booking back: it can be checked in, and the fee is off', r.status === 'CONFIRMED' && r.penalty.amount.amount === '0.00', JSON.stringify([r.status, r.penalty]));

  // ── and off again
  await m.reload(); await mainNav(m).waitFor(); await goTab(m, 'Night audit'); await card.getByRole('button', { name: 'Change…' }).click();
  await sheet.getByRole('checkbox', { name: 'Close the day by itself at this branch' }).uncheck(); await sheet.getByRole('button', { name: 'Save' }).click();
  await card.getByText('Someone has to press').waitFor(); check('it can be switched off again', true);
} finally {
  psql(`UPDATE property SET timezone = '${zone}', business_date = '${day}' WHERE id = '${pid}'; UPDATE night_run_schedule SET active = false WHERE property_id = '${pid}'`);
  await browser.close();
}
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
