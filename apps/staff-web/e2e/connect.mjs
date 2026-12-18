// Browser test: an app (standing in for Vapi) connects by login. It registers, sends the manager to Stay360, the manager signs in, sees what the app asks for,
// ticks a branch and allows; the browser returns to the app with a code, which (with the app's PKCE proof) becomes a token that opens the MCP server.
// Run after scripts/reset-dev.sh, with the API started with MCP_ENABLED=1 PUBLIC_BASE_URL=http://localhost:3001 STEP_UP_DISABLED=1.
import { createHash, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';
import { BASE } from './lib.mjs';
const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}), args: ['--no-sandbox'] });
const fail = [];
const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const CB = 'http://localhost:6274/callback';
const verifier = randomBytes(32).toString('base64url'); const challenge = createHash('sha256').update(verifier).digest('base64url');
// discovery and registration, as an MCP client does it
const meta = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
check('the server publishes its login endpoints', meta.authorization_endpoint?.endsWith('/v1/oauth/authorize') && meta.code_challenge_methods_supported?.includes('S256'));
const reg = await (await fetch(`${BASE}/v1/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Vapi (test)', redirect_uris: [CB] }) })).json();
check('the app registers', !!reg.client_id);
const url = `${BASE}/v1/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: CB, state: 'st-1', code_challenge: challenge, code_challenge_method: 'S256', scope: 'guest_info.read callback.write' })}`;

const page = await (await browser.newContext({ viewport: { width: 1000, height: 1000 } })).newPage();
page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push('pageerror ' + e.message); });
let returned = null;
await page.route(`${CB}**`, (route) => { returned = route.request().url(); return route.fulfill({ status: 200, contentType: 'text/html', body: '<p>back in the app</p>' }); });
await page.goto(url);
// not signed in yet: the usual sign-in, then the consent page
await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase');
await page.locator('form button.primary').click();
check('after signing in, the consent page shows the app and what it asks for', await page.getByRole('heading', { name: 'Connect an app to Stay360' }).waitFor({ timeout: 15000 }).then(() => true).catch(() => false)
  && await page.getByText('Vapi (test)').count() > 0 && await page.getByText(/sent back to localhost:6274/).count() > 0);
// only Boulevard
for (const name of ['Sunset BnB Creek', 'Sunset BnB Ramna']) await page.getByLabel(name).uncheck().catch(() => {});
await page.getByRole('button', { name: 'Allow' }).click();
await page.waitForURL(`${CB}**`, { timeout: 15000 }).catch(() => {});
check('the browser goes back to the app with a code and the state', !!returned && new URL(returned).searchParams.get('state') === 'st-1' && !!new URL(returned).searchParams.get('code'));
const code = returned ? new URL(returned).searchParams.get('code') : '';
const tok = await (await fetch(`${BASE}/v1/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: CB, code_verifier: verifier }) })).json();
check('the code becomes a token', !!tok.access_token && tok.scope === 'guest_info.read callback.write');
const r = await fetch(`${BASE}/v1/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tok.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_branches', arguments: {} } }) });
const body = await r.json();
check('the token opens the MCP server for the approved branch only', r.status === 200 && JSON.stringify(body).includes('Boulevard') && !JSON.stringify(body).includes('Ramna'));
await browser.close();
if (fail.length) { console.log('\nFAILED:', fail.join('; ')); process.exit(1); } else console.log('\nAll checks passed');
