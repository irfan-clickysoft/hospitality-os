// Shared by the browser tests: sign in through the API (so a scenario can be prepared without clicking), and a few helpers.
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const BASE = process.env.STAFF_URL ?? 'http://localhost:3001';
/** The guests' booking page: its own address when the system has one (BOOK_BASE_URL), else the staff app's. */
export const BOOK = process.env.BOOK_URL ?? BASE;
export const PASSWORD = process.env.E2E_PASSWORD ?? 'sunset-demo-passphrase';

export async function session(email, { tenant = 'sunset', password = PASSWORD } = {}) {
  let cookie = ''; let csrf = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { accept: 'application/json', origin: BASE, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const set = res.headers.getSetCookie?.() ?? []; if (set.length) cookie = [...new Map([...cookie.split('; ').filter(Boolean), ...set.map((c) => c.split(';')[0])].map((c) => [c.split('=')[0], c])).values()].join('; ');
    const text = await res.text(); const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw Object.assign(new Error(`${method} ${path} → ${res.status} ${json.code ?? ''} ${json.detail ?? ''}`), { status: res.status, code: json.code });
    return json;
  };
  const r = await call('POST', '/v1/auth/login', { tenant, email, password }); csrf = r.csrfToken;
  // a file sent as multipart form data (a photo, a document), on the same session
  const upload = async (p, form) => {
    const res = await fetch(`${BASE}${p}`, { method: 'POST', headers: { accept: 'application/json', origin: BASE, 'x-csrf-token': csrf, cookie }, body: form });
    const json = await res.json().catch(() => ({})); if (!res.ok) throw Object.assign(new Error(`POST ${p} → ${res.status} ${json.code ?? ''}`), { status: res.status, code: json.code }); return json;
  };
  return { email, call, upload, get: (p) => call('GET', p), post: (p, b = {}, h) => call('POST', p, b, h), put: (p, b) => call('PUT', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p) };
}

/** SQL as the local admin role, for preparing a scenario (it bypasses row-level security). The local demo only: DATABASE_URL_ADMIN, else the repository's .env. */
export function adminSql(q) {
  const url = process.env.DATABASE_URL_ADMIN ?? readFileSync(new URL('../../../.env', import.meta.url), 'utf8').match(/^DATABASE_URL_ADMIN=(.*)$/m)?.[1]?.trim();
  if (!url) throw new Error('DATABASE_URL_ADMIN is not set and the repository has no .env');
  return execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-Atc', q], { encoding: 'utf8' }).trim();
}

/** The authenticator app's 6-digit code (RFC 6238) for a time step (30 seconds each). */
export function totp(secret, step = Math.floor(Date.now() / 30_000)) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '';
  for (const c of secret.replace(/=+$/, '').toUpperCase()) bits += A.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2))); const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', key).update(ctr).digest(); const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}
const lastStep = new Map();
/** A code the server has not seen yet: each code is accepted once, so this waits for the next time step when this one was used. */
export async function nextCode(secret) {
  let step = Math.floor(Date.now() / 30_000);
  if (step <= (lastStep.get(secret) ?? -1)) { await new Promise((r) => setTimeout(r, (lastStep.get(secret) + 1) * 30_000 - Date.now() + 500)); step = Math.floor(Date.now() / 30_000); }
  lastStep.set(secret, step); return totp(secret, step);
}

/** Takes the person's authenticator app away again, as the demo reset leaves them (only the owner is asked to set one up, by hand). */
export function removeAuthenticator(email) {
  const who = `(SELECT id FROM staff_user WHERE email = '${email.replace(/'/g, "''")}')`;
  adminSql(`DELETE FROM user_recovery_code WHERE user_id IN ${who}; DELETE FROM user_mfa_totp WHERE user_id IN ${who}; UPDATE staff_user SET mfa_enabled = false WHERE id IN ${who}`);
}
/**
 * Sets up an authenticator app for the person signed in to this API session. Confirming it counts as a fresh code for that session, so its sensitive
 * steps (refunds, cash handovers, tax...) work for the next 15 minutes. It is taken away when the script ends, however it ends, so a script that
 * fails half-way does not leave the next one facing a code it does not know. Returns the secret, for nextCode() when signing in on the page.
 */
export async function authenticator(s) {
  const { secret } = await s.post('/v1/auth/mfa/enroll');
  await s.post('/v1/auth/mfa/confirm', { code: await nextCode(secret) });
  if (!removing.has(s.email)) { removing.add(s.email); process.on('exit', () => { try { removeAuthenticator(s.email); } catch (e) { console.error(`could not take away ${s.email}'s authenticator: ${e.message}`); } }); }
  return secret;
}
const removing = new Set();

export const addDays = (d, n) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

/** A booking by phone for a new guest, as the front desk would make it. Returns ids. */
export async function book(s, pid, { name, phone, arrival, nights = 2, type = 'EXE', adults = 2 }) {
  const g = await s.post('/v1/guests', { fullName: name, ...(phone ? { phone } : {}), nationality: 'PK' });
  const q = await s.post(`/v1/properties/${pid}/quotes`, { arrival, departure: addDays(arrival, nights), adults, children: 0, residency: 'RESIDENT' });
  const opt = q.options.find((o) => o.roomType.code === type);
  if (!opt) throw new Error(`no quote for ${type}`);
  const r = await s.post(`/v1/properties/${pid}/reservations`, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `e2e-${Math.random().toString(36).slice(2)}` });
  return { id: r.id, line: r.lines[0].id, confirmationNo: r.confirmationNo, guestId: g.id };
}
export const cnic = (k) => `3520212345${String(100 + (k % 800)).padStart(3, '0')}`;

/** Where the screens that used to be tabs live now. The tests go by address, as a bookmark would. */
export const ROUTES = { Today: '/today', Bookings: '/reservations?tab=bookings', Cashier: '/reservations?tab=cashier', Companies: '/reservations?tab=companies', 'OTA claims': '/reservations?tab=ota', 'Conference room': '/reservations?tab=spaces',
  Rack: '/calendar', 'ریک': '/calendar', 'Night audit': '/reports?tab=nightaudit', Reports: '/reports?tab=downloads', Rates: '/admin?tab=rates', Accounts: '/admin?tab=accounts', Rooms: '/admin?tab=rooms', Tax: '/admin?tab=tax', 'Setup check': '/admin?tab=readiness',
  Staff: '/admin?tab=staff', Menus: '/admin?tab=menus', Recipes: '/admin?tab=recipes', Kitchen: '/tasks?tab=kitchen', Board: '/housekeeping?tab=board', Repairs: '/tasks?tab=maintenance' };
export const goTab = async (page, name) => { await page.evaluate((h) => { window.location.hash = h; }, ROUTES[name]); await page.waitForTimeout(300); };
export const mainNav = (page) => page.getByRole('navigation', { name: /Main navigation|مین مینو/ }).first();
/** The language switch lives in the profile menu. */
export async function setLang(page, lang) {
  await page.getByRole('button', { name: /Your profile|آپ کا پروفائل|ملفك الشخصي/ }).click();
  await page.getByRole('button', { name: lang === 'ur' ? 'اردو' : lang === 'ar' ? 'العربية' : 'English', exact: true }).click();
}
