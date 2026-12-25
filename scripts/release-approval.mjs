// Who approved this production run? Used by .github/workflows/deploy-aws-production.yml before anything touches production.
//
// Two ways to approve, and one of them is always needed:
//   1. The person who starts the run types the 6-digit code that their authenticator app shows for "Stay360 release approval".
//      Its key is the repository secret RELEASE_CODE_KEY. Nobody else can start a release, not even something that works with their GitHub account.
//   2. A reviewer presses "Approve" on GitHub (Review deployments). GitHub offers that only while the repository is public, or on its Enterprise plan.
//
// The code is checked for the moment the run was started, so that a run that had to wait still counts. It works once, and a run cannot be run again with it.
// It is read from the event file and never printed. No packages are needed: the job runs this file without installing anything.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const STEP = 30;                    // seconds that a code is shown
const EARLIER = 3, LATER = 1;       // how many codes before and after the current one still count: reading, typing and pressing the button take time
const WINDOW = (EARLIER + LATER + 1) * STEP * 1000;
const WORKFLOW = 'deploy-aws-production.yml';

export class Refused extends Error {}

/** The key as the authenticator app has it (base32), as bytes; null when it is not one, or too short to be safe. */
export function keyBytes(text) {
  const s = String(text ?? '').replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase();
  if (!/^[A-Z2-7]+$/.test(s)) return null;
  let bits = 0, value = 0; const out = [];
  for (const c of s) { value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c); bits += 5; if (bits >= 8) { bits -= 8; out.push((value >>> bits) & 255); value &= (1 << bits) - 1; } }
  return out.length >= 16 ? Buffer.from(out) : null;
}
/** The 6 digits for one 30-second step (RFC 6238 with SHA-1, what every authenticator app uses unless told otherwise). */
export function codeAt(key, step) {
  const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', key).update(counter).digest(); const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
export function codeIsRight(key, code, at) {
  const now = Math.floor(at / 1000 / STEP); let right = false;
  for (let i = -EARLIER; i <= LATER; i++) right = timingSafeEqual(Buffer.from(codeAt(key, now + i)), Buffer.from(code)) || right;
  return right;
}

/**
 * The name to record as the approver, or a refusal that says what to do.
 * run: { startedAt: ms, attempt, actor }; reviewers: logins that approved it on GitHub; others: the other runs of this workflow, { startedAt: ms, conclusion }.
 */
export function approver({ code: typed, key, checkOnly, run, reviewers, others }) {
  const code = String(typed ?? '').replace(/\s/g, '');
  if (run.attempt !== 1) throw new Refused('A run is approved once. Start a new run instead of running this one again.');
  if (!code) {
    if (checkOnly) throw new Refused('Type the 6-digit code from your authenticator app to check it.');
    if (!reviewers.length) throw new Refused('Nobody approved this run. Start it again with the 6-digit code that your authenticator app shows for "Stay360 release approval".');
    return reviewers.join(',');
  }
  if (!/^\d{6}$/.test(code)) throw new Refused('The code is the 6 digits that your authenticator app shows for "Stay360 release approval".');
  if (!String(key ?? '').trim()) throw new Refused('No key is saved yet. Save it in this repository under Settings, Secrets and variables, Actions, as RELEASE_CODE_KEY (see docs/releases.md).');
  const bytes = keyBytes(key);
  if (!bytes) throw new Refused('The key saved as RELEASE_CODE_KEY is not a usable authenticator key: it has at least 26 letters and digits, A to Z and 2 to 7 (see docs/releases.md).');
  if (!codeIsRight(bytes, code, run.startedAt)) throw new Refused('The code is not right for the time this run was started. Start a new run with the code that your app shows now for "Stay360 release approval".');
  // a run that ended in a failure did not use its code up; anything else did
  if (others.some((o) => Math.abs(run.startedAt - o.startedAt) < WINDOW && !['failure', 'cancelled'].includes(o.conclusion))) throw new Refused('A code works once, and another run was started moments ago. Wait three minutes, then start a new run with a new code.');
  return `${run.actor} (code)`;
}

async function main(env) {
  const { inputs = {} } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')); const id = Number(env.GITHUB_RUN_ID);
  const api = async (path) => {
    const r = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/${path}`, { headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json' } });
    if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${path}`); return r.json();
  };
  const [run, approvals, recent] = await Promise.all([api(`runs/${id}`), api(`runs/${id}/approvals`), api(`workflows/${WORKFLOW}/runs?per_page=20`)]);
  const by = approver({
    code: inputs.code, key: env.RELEASE_CODE_KEY, checkOnly: String(inputs.check_only) === 'true',
    run: { startedAt: Date.parse(run.created_at), attempt: Number(env.GITHUB_RUN_ATTEMPT), actor: env.GITHUB_TRIGGERING_ACTOR },
    reviewers: [...new Set(approvals.filter((a) => a.state === 'approved').map((a) => a.user.login))],
    others: recent.workflow_runs.filter((r) => r.id !== id).map((r) => ({ startedAt: Date.parse(r.created_at), conclusion: r.conclusion })),
  });
  appendFileSync(env.GITHUB_OUTPUT, `by=${by}\n`); console.log(`Approved by ${by}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.env).catch((e) => { console.log(`::error::${e instanceof Refused ? e.message : `The approval could not be checked: ${e.message}`}`); process.exitCode = 2; });
