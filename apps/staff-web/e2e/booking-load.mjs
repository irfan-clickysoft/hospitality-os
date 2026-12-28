// The booking page under load (docs/booking-page.md, step 8): many visitors at once searching, holding and giving rooms back, through the web
// server (deploy/Caddyfile) as on the live system. Each visitor has an address of their own from the range kept for tests of this kind
// (198.18.0.0/15), sent as the proxy in front would send it, so the per-visitor limits apply as they would to real visitors.
//
// Run after scripts/reset-dev.sh against the API and the web server (the same set-up as e2e/bookingpage.mjs):
//   STAFF_URL=http://localhost:3001 node e2e/booking-load.mjs [seconds per phase, default 30] [visitors at once, default 40] [summary.json]
// It turns Creek's page ON for the run and puts it back as it was. It fails if any answer is a server error, if any room is sold twice, if the
// room counts disagree with the bookings and holds afterwards, or if a hold is left open.
import { writeFileSync } from 'node:fs';
import { BOOK, addDays, session } from './lib.mjs';

const SECONDS = Number(process.argv[2] ?? 30), AT_ONCE = Number(process.argv[3] ?? 40), OUT = process.argv[4];
let fails = 0;
const check = (name, ok, more = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !more ? '' : ` — ${more}`}`); if (!ok) fails++; };

// ── a visitor: their own address, as the proxy in front gives it ──
let n = 0;
const address = () => { n++; return `198.18.${Math.floor(n / 250) % 256}.${(n % 250) + 1}`; };
const timed = {};
const call = async (what, method, path, body, ip = address()) => {
  const t = performance.now();
  const res = await fetch(`${BOOK}${path}`, { method, headers: { accept: 'application/json', 'x-forwarded-for': ip, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  const ms = performance.now() - t;
  (timed[what] ??= { ms: [], status: {} }).ms.push(ms);
  timed[what].status[res.status] = (timed[what].status[res.status] ?? 0) + 1;
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* the page's HTML */ }
  return { status: res.status, json, text, ms };
};
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] : 0; };
/** Runs `one` from AT_ONCE visitors at once until the time is up. */
const during = async (seconds, one) => {
  const end = Date.now() + seconds * 1000; let done = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async (_, k) => { while (Date.now() < end) { await one(k); done++; } }));
  return done;
};

// ── the branch: Creek, its page ON for the run ──
const owner = await session('owner@sunset.local');
const props = (await owner.get('/v1/me/properties')).items;
const creek = props.find((p) => p.code === 'CREEK');
const was = await owner.get(`/v1/properties/${creek.id}/booking-page`);
if (was.state !== 'ON') await owner.put(`/v1/properties/${creek.id}/booking-page`, { state: 'ON', version: was.version });
const page = '/v1/public/sunset/creek';
const today = (await owner.get(`/v1/properties/${creek.id}`)).businessDate ?? new Date().toISOString().slice(0, 10);
const day = (k) => addDays(today, 3 + k);   // the page sells up to the inventory's horizon (730 days)
const issues = async () => (await owner.get(`/v1/properties/${creek.id}/inventory-check`)).issues;
const before = await issues();
check('the room counts agree with the bookings before the run', before.length === 0, JSON.stringify(before.slice(0, 3)));

try {
  // ── 1. searches. Most for dates and guests no one has asked for in the last 30 seconds, so the page's cache cannot answer them: what each
  //    search costs. Some for the same few dates many visitors want (a holiday weekend), which the cache answers. Some for all branches at once,
  //    and some opening the page as a shared link does. ──
  console.log(`\n1. searching: ${AT_ONCE} visitors at once for ${SECONDS} s`);
  let k0 = 0;
  const fresh = (k) => { const a = day(k % 300), d = addDays(a, 1 + (Math.floor(k / 300) % 7)); return `arrival=${a}&departure=${d}&adults=${1 + (Math.floor(k / 2100) % 3)}&children=${Math.floor(k / 6300) % 3}`; };
  const searched = await during(SECONDS, async () => {
    const k = k0++;
    if (k % 10 === 0) await call('search, all branches, new dates', 'GET', `/v1/public-business/sunset/offers?${fresh(k)}`);
    else if (k % 10 === 1) await call('the page, as a shared link opens it', 'GET', '/book/sunset/creek');
    else if (k % 10 === 2) await call('search, one branch, dates others want', 'GET', `${page}/offers?arrival=${day(30 + (k % 3))}&departure=${addDays(day(30 + (k % 3)), 2)}&adults=2`);
    else await call('search, one branch, new dates', 'GET', `${page}/offers?${fresh(k)}`);
  });
  console.log(`   ${searched} requests`);

  // ── 2. the same night, wanted by everyone at once: the web may hold its share of the rooms, never more, and no room twice ──
  console.log(`\n2. ${AT_ONCE * 2} visitors try to hold the same night at the same moment`);
  const night = day(40), next = addDays(night, 1);
  const offer = (await call('search before holding', 'GET', `${page}/offers?arrival=${night}&departure=${next}&adults=2`)).json.offers[0];
  const type = offer.roomType.name;
  const freeBefore = offer.roomsLeft;
  const race = await Promise.all(Array.from({ length: AT_ONCE * 2 }, () => call('hold (the race)', 'POST', `${page}/holds`, { rooms: [{ priceToken: offer.priceToken }] })));
  const got = race.filter((r) => r.status === 201);
  const why = {}; for (const r of race.filter((x) => x.status !== 201)) why[`${r.status} ${r.json?.code}`] = (why[`${r.status} ${r.json?.code}`] ?? 0) + 1;
  console.log(`   ${got.length} held ${type}; the page showed ${freeBefore} left; refused: ${JSON.stringify(why)}`);
  check('the race: some visitors hold a room, and the others are told plainly', got.length > 0 && race.every((r) => r.status === 201 || r.status === 409));
  check('the race: the web holds no more than its share of the rooms', got.length <= Math.max(1, freeBefore));
  check('the race: the room counts agree with the holds', (await issues()).length === 0);
  await Promise.all(got.map((r) => call('give back', 'DELETE', `${page}/holds/${r.json.token}`)));

  // ── 3. everything at once: search, hold, read the hold, give it back ──
  console.log(`\n3. searching, holding and giving back: ${AT_ONCE} visitors at once for ${SECONDS} s`);
  let k1 = 0; const open = new Set();
  const cycles = await during(SECONDS, async () => {
    const k = k1++; const ip = address(); const a = day(k % 360), d = addDays(a, 1 + (Math.floor(k / 360) % 3));
    const s = await call('search before holding', 'GET', `${page}/offers?arrival=${a}&departure=${d}&adults=2`, undefined, ip);
    const o = s.json?.offers?.[k % Math.max(1, s.json.offers.length)];
    if (!o) return;
    const h = await call('hold', 'POST', `${page}/holds`, { rooms: [{ priceToken: o.priceToken }] }, ip);
    if (h.status !== 201) return;
    open.add(h.json.token);
    await call('read the hold', 'GET', `${page}/holds/${h.json.token}`, undefined, ip);
    const r = await call('give back', 'DELETE', `${page}/holds/${h.json.token}`, undefined, ip);
    if (r.status === 204) open.delete(h.json.token);
  });
  console.log(`   ${cycles} visits`);
  check('every hold given back is closed', open.size === 0, `${open.size} left open`);
} finally {
  // ── what was changed goes back ──
  const now = await owner.get(`/v1/properties/${creek.id}/booking-page`);
  if (was.state !== 'ON') await owner.put(`/v1/properties/${creek.id}/booking-page`, { state: was.state, version: now.version });
}

// ── 4. afterwards ──
const after = await issues();
check('the room counts agree with the bookings and holds afterwards, and nothing is sold twice', after.length === 0, JSON.stringify(after.slice(0, 3)));
const errors = Object.entries(timed).flatMap(([what, t]) => Object.entries(t.status).filter(([s]) => Number(s) >= 500).map(([s, c]) => `${what}: ${c} × ${s}`));
check('no answer was a server error', errors.length === 0, errors.join('; '));
const limited = Object.values(timed).reduce((a, t) => a + (t.status[429] ?? 0), 0);
check('no visitor was held back by a limit meant for one visitor', limited === 0, `${limited} answers 429`);

console.log('\nwhat                                   count     p50     p95     p99     max   (ms)   answers');
const rows = Object.entries(timed).map(([what, t]) => ({ what, count: t.ms.length, p50: pct(t.ms, 50), p95: pct(t.ms, 95), p99: pct(t.ms, 99), max: Math.max(...t.ms), status: t.status }));
for (const r of rows) console.log(`${r.what.padEnd(38)} ${String(r.count).padStart(6)} ${r.p50.toFixed(0).padStart(7)} ${r.p95.toFixed(0).padStart(7)} ${r.p99.toFixed(0).padStart(7)} ${r.max.toFixed(0).padStart(7)}          ${JSON.stringify(r.status)}`);
if (OUT) writeFileSync(OUT, JSON.stringify({ seconds: SECONDS, atOnce: AT_ONCE, rows, fails }, null, 2));
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
