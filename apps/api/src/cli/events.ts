/**
 * Events that gave up after several tries ("parked").
 *   node dist/cli/events.js parked            list them
 *   node dist/cli/events.js retry <id>…       try these again
 *   node dist/cli/events.js retry all         try all of them again
 * Trying again is safe: a reader that already handled the event skips it. Needs DATABASE_URL_ADMIN.
 */
import { createDb } from '@hos/db';
import { parkedEvents, retryParked } from '../outbox/parked.js';

const url = process.env.DATABASE_URL_ADMIN;
if (!url) { console.error('DATABASE_URL_ADMIN is required'); process.exit(1); }
const [cmd, ...ids] = process.argv.slice(2);
const db = createDb(url, 1);
try {
  if (cmd === 'parked') {
    const rows = await parkedEvents(db);
    for (const r of rows) console.log(`${r.id}  ${r.event_type} v${r.event_version}  business ${r.tenant_id}  created ${r.created_at.toISOString()}  parked ${r.dead_lettered_at.toISOString()}  tries ${r.attempts}\n    ${r.last_error ?? ''}`);
    console.log(`${rows.length} parked event(s)`);
  } else if (cmd === 'retry' && ids.length) {
    console.log(`${await retryParked(db, ids[0] === 'all' ? 'all' : ids)} event(s) will be tried again within a few seconds`);
  } else { console.error('Usage: events.js parked | retry <id>… | retry all'); process.exitCode = 1; }
} finally { await db.destroy(); }
