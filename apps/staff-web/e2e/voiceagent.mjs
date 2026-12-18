// Browser test: a manager writes a guest answer and connects the voice agent; the key works against the MCP server (as Vapi would call it);
// a caller's call-back request reaches the front desk's bell and Call-backs list, and is marked done. Run after scripts/reset-dev.sh,
// with the API started with MCP_ENABLED=1 (and STEP_UP_DISABLED=1, or an enrolled owner).
import { chromium } from 'playwright';
import { session, BASE } from './lib.mjs';
const API = process.env.API_URL ?? 'http://localhost:3000';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const stamp = Date.now().toString().slice(-6);
const login = async (email) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 1100 }, permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill(email); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
  await page.locator('form button.primary').click(); await page.getByRole('navigation').first().waitFor({ timeout: 15000 });
  const sel = page.getByLabel(/Choose a property|Property/).first(); if (await sel.count()) await sel.selectOption({ label: 'Sunset BnB Boulevard' }).catch(() => {});
  return page;
};
const owner = await login('owner@sunset.local');
// 1. an answer for callers
await owner.evaluate(() => { window.location.hash = '/admin?tab=faq'; });
await owner.getByRole('button', { name: '+ Is there parking?' }).click();
await owner.getByRole('dialog').last().getByLabel('Answer (English)').fill(`Yes, free parking in front of the hotel (${stamp}).`);
await owner.getByRole('dialog').last().getByRole('button', { name: 'Save' }).click();
check('the answer is listed', await owner.getByText(`free parking in front of the hotel (${stamp})`).waitFor({ timeout: 8000 }).then(() => true).catch(() => false));
// 2. connect the voice agent and read the key once
await owner.evaluate(() => { window.location.hash = '/admin?tab=voice'; });
await owner.getByRole('button', { name: 'Connect the voice agent' }).click();
await owner.getByRole('dialog').last().getByRole('button', { name: 'Create the key' }).click();
const keyBox = owner.getByLabel('Connection key').last();
check('the key is shown once with the Vapi steps', await keyBox.waitFor({ timeout: 10000 }).then(() => true).catch(() => false) && await owner.getByText('Set it up in Vapi').count() > 0);
const key = (await keyBox.innerText()).trim();
// 3. the voice agent uses it
const rpc = async (method, params, extra = {}) => { const r = await fetch(`${API}/v1/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${key}`, ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }); return { status: r.status, body: await r.json().catch(() => null) }; };
const list = await rpc('tools/list', {});
check('the key opens the MCP server', list.status === 200 && list.body.result.tools.some((t) => t.name === 'check_availability'));
const faq = await rpc('tools/call', { name: 'answer_faq', arguments: { question: 'can I park my car', branch: 'Boulevard' } });
check('the agent finds the answer the manager wrote', JSON.stringify(faq.body).includes(`(${stamp})`));
const branches = await rpc('tools/call', { name: 'list_branches', arguments: {} });
check('it lists the branches', JSON.stringify(branches.body).includes('Boulevard'));
const cb = await rpc('tools/call', { name: 'request_callback', arguments: { branch: 'Boulevard', name: `Caller ${stamp}`, phone: `0300${stamp}9`, topic: 'Wants 3 rooms for a wedding in March', preferredTime: 'after 5 pm' } });
check('a call-back request is taken', cb.status === 200 && !cb.body.result.isError);
const cid = await rpc('tools/call', { name: 'request_callback', arguments: { branch: 'Boulevard', name: `Caller ID ${stamp}`, topic: 'Airport pickup on Friday' } }, { 'x-customer-number': `+92321${stamp}1` });
check('with no number said, the caller ID is used and read back', cid.status === 200 && JSON.stringify(cid.body).includes(`ending ${`${stamp}1`.slice(-4)}`));
// 4. the front desk sees it and closes it
const desk = await login('hira@sunset.local');
await desk.getByRole('button', { name: /Notifications|Alerts|bell/i }).first().click().catch(() => {});
check('the bell shows the call-back', await desk.getByText(new RegExp(`Call back: Caller ${stamp}`)).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false));
await desk.keyboard.press('Escape').catch(() => {});
await desk.evaluate(() => { window.location.hash = '/reservations?tab=callbacks'; });
const card = desk.locator('li', { hasText: `Caller ${stamp}` }).first();
await card.waitFor({ timeout: 10000 });
check('the call-back list shows the phone to call', await card.getByRole('link', { name: `0300${stamp}9` }).count() > 0);
check('a number taken from caller ID is marked so', await desk.locator('li', { hasText: `Caller ID ${stamp}` }).first().getByText('The number the guest called from').count() > 0);
await card.getByLabel('What happened').fill('Booked 3 rooms');
await card.getByRole('button', { name: 'Called back' }).click();
check('it moves to done', await desk.getByText(/Booked 3 rooms/).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false));
// 5. disconnecting stops the key
await owner.reload(); owner.once('dialog', (d) => void d.accept());
await owner.getByRole('button', { name: 'Disconnect' }).first().click();
await owner.getByText('Disconnected').first().waitFor({ timeout: 10000 }).catch(() => {});
check('a disconnected key stops at once', (await rpc('tools/list', {})).status === 401);
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
