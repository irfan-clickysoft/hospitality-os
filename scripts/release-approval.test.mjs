// node --test scripts/release-approval.test.mjs
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Refused, approver, codeAt, keyBytes } from './release-approval.mjs';

const KEY = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';                          // RFC 6238's test key, "12345678901234567890"
const T = Date.parse('2026-12-25T12:00:10Z'); const step = Math.floor(T / 30_000); const code = (d = 0) => codeAt(keyBytes(KEY), step + d);
const ask = (o = {}) => approver({ code: code(), key: KEY, checkOnly: false, reviewers: [], others: [], ...o, run: { startedAt: T, attempt: 1, actor: 'owner', ...o.run } });
const no = (o, why) => assert.throws(() => ask(o), (e) => e instanceof Refused && why.test(e.message), JSON.stringify(o));

test('the codes are the ones every authenticator app shows (RFC 6238, last six digits)', () => {
  for (const [at, want] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]) assert.equal(codeAt(keyBytes(KEY), Math.floor(at / 30)), want);
});
test('the right code approves, and the person who started the run is recorded', () => {
  assert.equal(ask(), 'owner (code)'); assert.equal(ask({ code: ` ${code().slice(0, 3)} ${code().slice(3)} ` }), 'owner (code)');
  assert.equal(ask({ key: `gezd gnbv gy3t qojq gezd gnbv gy3t qojq\n` }), 'owner (code)');                              // as an app may show the key, and with a line end from pasting
});
test('it counts for the moment the run was started: up to 90 seconds old, or one step ahead', () => {
  for (const d of [-3, -2, -1, 0, 1]) assert.equal(ask({ code: code(d) }), 'owner (code)', String(d));
  for (const d of [-4, 2, -120]) no({ code: code(d) }, /not right for the time/);
});
test('a wrong code is refused, even when somebody pressed Approve on GitHub', () => {
  const wrong = String((Number(code()) + 1) % 1_000_000).padStart(6, '0'); no({ code: wrong }, /not right/); no({ code: wrong, reviewers: ['owner'] }, /not right/);
  for (const c of ['12345', '1234567', 'abcdef', '12 34', '１２３４５６']) no({ code: c }, /6 digits/);
});
test('without a code, somebody must have approved on GitHub', () => {
  for (const c of [undefined, '', '  ']) { no({ code: c }, /Nobody approved/); assert.equal(ask({ code: c, reviewers: ['owner', 'partner'] }), 'owner,partner'); }
  no({ code: '', checkOnly: true, reviewers: ['owner'] }, /to check it/);
});
test('a run is never approved a second time by running it again', () => { no({ run: { attempt: 2 } }, /Start a new run/); no({ code: '', reviewers: ['owner'], run: { attempt: 2 } }, /Start a new run/); });
test('a code works once', () => {
  const other = (seconds, conclusion) => ({ others: [{ startedAt: T - seconds * 1000, conclusion }] });
  no(other(40, 'success'), /works once/); no(other(40, null), /works once/); no(other(-5, 'success'), /works once/);
  assert.equal(ask(other(40, 'failure')), 'owner (code)'); assert.equal(ask(other(40, 'cancelled')), 'owner (code)'); assert.equal(ask(other(151, 'success')), 'owner (code)');
});
test('no key, or one that is not a key or too short, approves nothing', () => {
  for (const k of [undefined, '', '  ']) no({ key: k }, /No key is saved/);
  for (const k of ['not a key 0189', 'GEZDGNBVGY3TQOJQ']) no({ key: k }, /not a usable/);
});

// the file as the workflow runs it, against a stand-in for GitHub
const github = async (o, fn) => {
  const s = createServer((q, r) => {
    const body = q.headers.authorization !== 'Bearer token' ? null : q.url.endsWith('/approvals') ? (o.approvals ?? []) : q.url.includes('/workflows/') ? { workflow_runs: [{ id: 7, created_at: new Date(T).toISOString(), conclusion: null }, ...(o.runs ?? [])] } : q.url.endsWith('/runs/7') ? { id: 7, created_at: new Date(T).toISOString() } : null;
    r.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body ?? {}));
  });
  await new Promise((d) => s.listen(0, '127.0.0.1', d)); try { return await fn(`http://127.0.0.1:${s.address().port}`); } finally { s.close(); }
};
const runFile = (o) => github(o, (url) => new Promise((done) => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-')); writeFileSync(join(dir, 'event.json'), JSON.stringify({ inputs: o.inputs })); writeFileSync(join(dir, 'out'), '');
  const p = spawn(process.execPath, [fileURLToPath(new URL('./release-approval.mjs', import.meta.url))], { env: { GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_OUTPUT: join(dir, 'out'), GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_TRIGGERING_ACTOR: 'owner', GITHUB_API_URL: url, GITHUB_REPOSITORY: 'o/r', GH_TOKEN: o.token ?? 'token', RELEASE_CODE_KEY: KEY } });
  let text = ''; p.stdout.on('data', (d) => { text += d; }); p.stderr.on('data', (d) => { text += d; }); p.on('close', (exit) => done({ exit, text, out: readFileSync(join(dir, 'out'), 'utf8') }));
}));
test('as the workflow runs it: approved with a code, approved on GitHub, refused, and GitHub not answering', async () => {
  const yes = await runFile({ inputs: { code: code(), release: 'abc', check_only: 'false' } }); assert.equal(yes.exit, 0, yes.text); assert.equal(yes.out, 'by=owner (code)\n');
  const button = await runFile({ inputs: { release: 'abc' }, approvals: [{ state: 'approved', user: { login: 'owner' } }, { state: 'rejected', user: { login: 'other' } }] }); assert.equal(button.exit, 0, button.text); assert.equal(button.out, 'by=owner\n');
  const refused = await runFile({ inputs: { code: '000000' === code() ? '000001' : '000000' } }); assert.equal(refused.exit, 2); assert.equal(refused.out, ''); assert.match(refused.text, /^::error::The code is not right/);
  const down = await runFile({ inputs: { code: code() }, token: 'expired' }); assert.equal(down.exit, 2); assert.equal(down.out, ''); assert.match(down.text, /could not be checked/);
  for (const r of [yes, button, refused, down]) { assert.ok(!r.text.includes(KEY)); assert.ok(!r.text.includes(code())); }
});
