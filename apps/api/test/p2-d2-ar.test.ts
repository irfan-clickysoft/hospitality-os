import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ArReminderScheduler } from '../src/companies/reminders.js';
import { MailService } from '../src/mail/mail.service.js';
import { addUser, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D2, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): write-offs and credit notes on what a company owes (16.12), and
// automatic payment reminders before and after the due date (16.11).
const K = p1Kit('dar');
const { call, ok, code, key, at, hotel, u, setBd, staff, checkIn, guest, adminDb } = K;
let mails: Array<{ to: string; subject: string; text: string }> = [];
let mailBroken = false;
const env = { MAIL_FROM: process.env.MAIL_FROM };
beforeAll(async () => {
  await K.setup();
  process.env.MAIL_FROM = 'desk@hotel.test';
  K.k.app.get(MailService).transport = { send: async (m) => { if (mailBroken) throw new Error('Mailbox does not exist'); mails.push({ to: m.to, subject: m.subject, text: m.text }); return { id: `ar-${randomUUID()}` }; } };            // unique: the test database is shared with other files
  await ok(call('POST', '/v1/finance/accounts/starter', K.k.OM));
  await ok(call('POST', '/v1/finance/pms/enable', K.k.OM, { from: '2026-11-01' }));
});
afterAll(async () => { process.env.MAIL_FROM = env.MAIL_FROM; await K.teardown(); });
beforeEach(() => { testClock.reset(); mails = []; mailBroken = false; });
const O = () => K.k.O;
const OM = () => K.k.OM;
const mfa = (h: Record<string, string>) => ({ ...h, 'x-test-mfa': '1' });
type W = Awaited<ReturnType<typeof hotel>>;
let n = 0;
const company = async (over: Record<string, unknown> = {}) => (await ok(call('POST', '/v1/companies', OM(), { name: `Firm ${++n} ${Date.now()}`, creditLimit: '900000', termsDays: 7, ...over }), 201)) as { id: string; name: string; version: number };
const used = new Map<string, number>();
/** A stay for the company with `amount` charged, billed to the company on the business day `bd`. */
async function billed(w: W, companyId: string, amount: string, txnCode = 'FNB', bd = '2026-11-05') {
  await setBd(w, bd); at(bd, '10:00');
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival: bd, departure: nextDay(bd), adults: 1, channel: 'PHONE', companyId }));
  const r = await ok(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'CORPORATE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  const room = Object.keys(w.room).sort()[(used.get(w.pid) ?? 0)]!; used.set(w.pid, (used.get(w.pid) ?? 0) + 1);
  await adminDb.updateTable('room').set({ hk_status: 'CLEAN' }).where('id', '=', w.room[room]!).execute();
  await checkIn(w, r, w.room[room]!);
  const f = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
  await ok(call('POST', u(w, `folios/${f.folio.id}/charges`), O(), { txnCode, amount, description: 'Item' }), 201);
  const b = await ok(call('POST', u(w, `reservations/${r.id}/bill-to-company`), O(), {}, key()), 201);
  return { ...b.item, reservationId: r.id, folioId: f.folio.id as string, confirmationNo: r.confirmationNo as string } as { id: string; amount: { amount: string }; reservationId: string; folioId: string; confirmationNo: string };
}
let taxed = 0;
/** Food tax of 5% at the hotel, approved by a second person as in real life. */
async function foodTax(w: W) {
  const jur = `AT${++taxed}`;
  await adminDb.updateTable('property').set({ tax_jurisdiction: jur }).where('id', '=', w.pid).execute();
  const acc = await addUser(K.k.T.tenantId, `tax${taxed}@dar.test`); await assignRole(K.k.T.tenantId, acc, 'accountant', 'TENANT', null);
  const made = await ok(call('POST', '/v1/tax/codes', as(K.k.T.tenantId, acc, { mfa: true }), { code: `AF${taxed}`, name: `AF${taxed}`, jurisdiction: jur, version: { rateBp: 500, appliesTo: ['FNB'], effectiveFrom: '2026-01-01' } }), 201);
  await ok(call('POST', `/v1/tax/versions/${made.version.id}/approve`, OM(), { advisorRef: 'T-1', legalBasis: 'Test fixture, not law' }));
}
function nextDay(d: string) { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); }
const adjust = (itemId: string, body: Record<string, unknown>, h: Record<string, string>) => call('POST', `/v1/ar/items/${itemId}/adjustments`, h, body);
const decide = (id: string, body: Record<string, unknown>, h: Record<string, string>) => call('POST', `/v1/ar/adjustments/${id}/decide`, h, body);
const item = async (companyId: string, id: string) => (await ok(call('GET', `/v1/companies/${companyId}/items`, O()))).items.find((x: any) => x.id === id);
const owes = async (id: string) => (await ok(call('GET', `/v1/companies/${id}`, O()))).owed.amount as string;
const acct = async (c: string) => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id'))
  .select((e) => e.fn.sum('e.debit_minor').as('dr')).select((e) => e.fn.sum('e.credit_minor').as('cr')).where('e.tenant_id', '=', K.k.T.tenantId).where('a.code', '=', c).executeTakeFirstOrThrow(); return { dr: BigInt(String(r.dr ?? 0)), cr: BigInt(String(r.cr ?? 0)) }; };

describe('write-offs and credit notes', () => {
  it('within the set amount one person applies it with a fresh second factor; it lowers what is owed, posts to bad debts and is on the statement', async () => {
    const w = await hotel();
    const c = await company();
    const it1 = await billed(w, c.id, '5000');
    expect(await ok(call('PUT', '/v1/ar/policy', OM(), { adjustAloneUpTo: '3000' }))).toEqual({ adjustAloneUpTo: { amount: '3000.00', currency: 'PKR' } });
    const gm = await staff(w, 'general_manager', 'TENANT');
    await code(call('PUT', '/v1/ar/policy', mfa(gm), { adjustAloneUpTo: '9000' }), 403, 'PERMISSION_DENIED');
    const desk = await staff(w, 'front_desk_agent', 'TENANT');
    const acc = await staff(w, 'accountant', 'TENANT');
    await code(adjust(it1.id, { kind: 'WRITE_OFF', amount: '1000', reason: 'Disputed minibar' }, mfa(desk)), 403, 'PERMISSION_DENIED');
    await code(adjust(it1.id, { kind: 'WRITE_OFF', amount: '1000', reason: 'Disputed minibar' }, acc), 403, 'MFA_REQUIRED');
    await code(adjust(it1.id, { kind: 'WRITE_OFF', amount: '1000', reason: 'x' }, mfa(acc)), 400, 'VALIDATION_FAILED');
    expect(await code(adjust(it1.id, { kind: 'WRITE_OFF', amount: '6000', reason: 'Disputed minibar' }, mfa(acc)), 422, 'ADJUST_TOO_LARGE')).toMatchObject({ open: { amount: '5000.00' } });
    const bd0 = await acct('5220'); const ar0 = await acct('1200');
    const a = await ok(adjust(it1.id, { kind: 'WRITE_OFF', amount: '1000', reason: 'Disputed minibar' }, mfa(acc)), 201);
    expect(a).toMatchObject({ kind: 'WRITE_OFF', status: 'APPLIED', amount: { amount: '1000.00' }, tax: { amount: '0.00' }, docNo: null, reason: 'Disputed minibar', company: c.name });
    expect(a.decidedBy.id).toBe(a.requestedBy.id);
    expect(await item(c.id, it1.id)).toMatchObject({ open: { amount: '4000.00' }, adjusted: { amount: '1000.00' }, status: 'OPEN' });
    expect(await owes(c.id)).toBe('4000.00');
    // the books: a bad debt (an account made the first time it is needed), the receivable cleared by as much
    expect((await acct('5220')).dr - bd0.dr).toBe(100000n);
    expect((await acct('1200')).cr - ar0.cr).toBe(100000n);
    const st = await ok(call('GET', `/v1/companies/${c.id}/statement?from=2026-11-01&to=2026-11-30`, O()));
    expect(st.lines.find((l: any) => l.kind === 'WRITE_OFF')).toMatchObject({ credit: { amount: '1000.00' }, text: 'Disputed minibar', balance: { amount: '4000.00' } });
    expect(st.closing.amount).toBe('4000.00');
    // the rest written off too: the billing is closed by it, not paid; it can no longer be cancelled
    await ok(adjust(it1.id, { kind: 'WRITE_OFF', amount: '3000', reason: 'Company closed down' }, mfa(acc)), 201);
    await ok(adjust(it1.id, { kind: 'WRITE_OFF', amount: '1000', reason: 'Company closed down' }, mfa(acc)), 201);
    await code(adjust(it1.id, { kind: 'WRITE_OFF', amount: '0.01', reason: 'Company closed down' }, mfa(acc)), 422, 'ADJUST_TOO_LARGE');
    expect(await item(c.id, it1.id)).toMatchObject({ open: { amount: '0.00' }, status: 'SETTLED' });
    expect(await owes(c.id)).toBe('0.00');
    await code(call('POST', u(w, `ar-items/${it1.id}/void`), OM(), { reason: 'Billed in error' }), 409, 'ITEM_HAS_ADJUSTMENTS');
    const audit = await adminDb.selectFrom('audit_log').select(['action', 'after', 'occurred_at']).where('resource_id', '=', it1.id).where('action', 'like', 'ar.adjust%').orderBy('occurred_at').execute();
    // each of the three was asked for and applied at once, in one transaction (the two share its time, so their order within it is not defined)
    const byTx = new Map<string, string[]>(); for (const x of audit) byTx.set(new Date(x.occurred_at as never).toISOString(), [...(byTx.get(new Date(x.occurred_at as never).toISOString()) ?? []), x.action]);
    expect([...byTx.values()].map((xs) => xs.sort())).toEqual([['ar.adjust_apply', 'ar.adjust_request'], ['ar.adjust_apply', 'ar.adjust_request'], ['ar.adjust_apply', 'ar.adjust_request']]);
  });

  it('above the set amount a second person approves it; a credit note has a number per branch and takes back its share of the tax', async () => {
    const w = await hotel();
    const c = await company();
    await ok(call('PUT', '/v1/ar/policy', OM(), { adjustAloneUpTo: '3000' }));
    await foodTax(w);
    const it1 = await billed(w, c.id, '10000');
    const fol = await ok(call('GET', u(w, `reservations/${it1.reservationId}/folio`), O()));
    const gross = fol.postings.filter((p: any) => ['CHARGE', 'TAX', 'DISCOUNT'].includes(p.type)).reduce((s: number, p: any) => s + Number(p.amount.amount), 0);
    const tax = fol.postings.filter((p: any) => p.type === 'TAX').reduce((s: number, p: any) => s + Number(p.amount.amount), 0);
    expect(tax).toBe(500);
    expect(Number(it1.amount.amount)).toBe(gross);
    const acc = await staff(w, 'accountant', 'TENANT');
    const p = await ok(adjust(it1.id, { kind: 'CREDIT_NOTE', amount: '4000', reason: 'Air conditioning failed for one night' }, acc), 201);   // waits: no second factor needed yet
    expect(p).toMatchObject({ status: 'PENDING', docNo: null, appliedOn: null });
    expect(await item(c.id, it1.id)).toMatchObject({ open: { amount: it1.amount.amount }, adjusted: { amount: '0.00' } });
    // what waits is kept back from what can still be asked for
    const left = (gross - 4000).toFixed(2);
    expect(await code(adjust(it1.id, { kind: 'WRITE_OFF', amount: String(gross - 4000 + 1), reason: 'Too much' }, mfa(acc)), 422, 'ADJUST_TOO_LARGE')).toMatchObject({ open: { amount: left } });
    expect((await ok(call('GET', '/v1/ar/adjustments?status=PENDING', O()))).items.map((x: any) => x.id)).toContain(p.id);
    await code(decide(p.id, { approve: true }, mfa(acc)), 403, 'ADJUST_SELF');
    const desk = await staff(w, 'front_desk_agent', 'TENANT');
    await code(decide(p.id, { approve: true }, mfa(desk)), 403, 'PERMISSION_DENIED');
    await code(decide(p.id, { approve: true }, O()), 403, 'MFA_REQUIRED');
    const cn0 = await acct('4110'); const tax0 = await acct('2140');
    const d = await ok(decide(p.id, { approve: true }, OM()));
    const share = Math.round((4000 * tax / gross) * 100) / 100;
    expect(d).toMatchObject({ status: 'APPLIED', appliedOn: '2026-11-05', tax: { amount: share.toFixed(2) } });
    expect(d.docNo).toMatch(/-CN000001$/);
    expect(d.decidedBy.id).not.toBe(d.requestedBy.id);
    await code(decide(p.id, { approve: false, note: 'Changed my mind' }, OM()), 409, 'ADJUST_DECIDED');
    expect(await item(c.id, it1.id)).toMatchObject({ open: { amount: left }, adjusted: { amount: '4000.00' } });
    // the books: revenue taken back, and its tax, against the receivable
    expect(Number((await acct('4110')).dr - cn0.dr) / 100).toBeCloseTo(4000 - share, 2);
    expect(Number((await acct('2140')).dr - tax0.dr) / 100).toBeCloseTo(share, 2);
    // the second credit note at the branch has the next number; one turned down changes nothing and says why
    const p2 = await ok(adjust(it1.id, { kind: 'CREDIT_NOTE', amount: '3500', reason: 'Late checkout given free' }, acc), 201);
    await code(decide(p2.id, { approve: false }, OM()), 400, 'VALIDATION_FAILED');
    expect(await ok(decide(p2.id, { approve: false, note: 'Agreed only half' }, OM()))).toMatchObject({ status: 'REJECTED', decisionNote: 'Agreed only half', docNo: null });
    const p3 = await ok(adjust(it1.id, { kind: 'CREDIT_NOTE', amount: '100', reason: 'Laundry charged twice' }, mfa(acc)), 201);
    expect(p3.status).toBe('APPLIED'); expect(p3.docNo).toMatch(/-CN000002$/);
    // the printed credit note
    const pr = await call('GET', `/v1/ar/adjustments/${p.id}/print`, O());
    expect(pr.statusCode).toBe(200); expect(pr.headers['content-type']).toContain('text/html');
    expect(pr.body).toContain(`Credit note ${d.docNo}`); expect(pr.body).toContain('Air conditioning failed for one night'); expect(pr.body).toContain(c.name);
    await code(call('GET', `/v1/ar/adjustments/${p2.id}/print`, O()), 409, 'NOT_APPLIED');
    const list = await ok(call('GET', `/v1/ar/adjustments?companyId=${c.id}`, O()));
    expect(list.items.map((x: any) => x.status).sort()).toEqual(['APPLIED', 'APPLIED', 'REJECTED']);
  });

  it('money received after a write-off goes on what is left, and a pending adjustment cannot be approved once less is open than it asks for', async () => {
    const w = await hotel();
    const c = await company();
    await ok(call('PUT', '/v1/ar/policy', OM(), { adjustAloneUpTo: '0' }));                    // every one needs a second person
    const it1 = await billed(w, c.id, '5000');
    const acc = await staff(w, 'accountant', 'TENANT');
    const p = await ok(adjust(it1.id, { kind: 'WRITE_OFF', amount: '2000', reason: 'Expected short payment' }, acc), 201);
    expect(p.status).toBe('PENDING');
    const r = await ok(call('POST', `/v1/companies/${c.id}/receipts`, acc, { method: 'BANK_TRANSFER', amount: '4000', receivedOn: '2026-11-05', reference: `REF-${Date.now()}`, counterparty: 'HBL' }), 201);
    await ok(call('POST', `/v1/ar/receipts/${r.id}/verify`, O(), { approve: true }));
    expect(await item(c.id, it1.id)).toMatchObject({ open: { amount: '1000.00' }, applied: { amount: '4000.00' } });
    expect(await code(decide(p.id, { approve: true }, OM()), 409, 'ADJUST_TOO_LARGE')).toMatchObject({ open: { amount: '1000.00' } });
    await ok(decide(p.id, { approve: false, note: 'They paid most of it' }, OM()));
    const q = await ok(adjust(it1.id, { kind: 'WRITE_OFF', amount: '1000', reason: 'Bank charges deducted' }, acc), 201);
    await ok(decide(q.id, { approve: true }, OM()));
    expect(await item(c.id, it1.id)).toMatchObject({ open: { amount: '0.00' }, status: 'SETTLED' });
    expect(await owes(c.id)).toBe('0.00');
  });
});

describe('payment reminders', () => {
  it('are off until switched on; then each morning a company is reminded before and after the due date, once per stage, to its contact for bills', async () => {
    const w = await hotel();
    const run = () => ok(call('POST', '/v1/ar/reminders/run', O()));
    expect(await ok(call('GET', '/v1/ar/reminders/settings', O()))).toMatchObject({ remindersOn: false, remindBeforeDays: 3, remindAfterDays: [1, 15, 30], emailOn: true });
    const gm = await staff(w, 'general_manager', 'TENANT');
    await code(call('PUT', '/v1/ar/reminders/settings', mfa(gm), { remindersOn: true }), 403, 'PERMISSION_DENIED');
    await code(call('PUT', '/v1/ar/reminders/settings', OM(), { remindAfterDays: [0] }), 400, 'VALIDATION_FAILED');
    const c1 = await company(); const c2 = await company(); const c3 = await company({ contactEmail: 'pay@three.test' });
    await ok(call('POST', `/v1/companies/${c1.id}/contacts`, O(), { fullName: 'Usman Tariq', roles: ['BILLS'], email: 'bills@one.test' }), 201);
    await ok(call('POST', `/v1/companies/${c1.id}/contacts`, O(), { fullName: 'Sana Iqbal', roles: ['BOOKINGS'], email: 'book@one.test' }), 201);
    const v3 = await ok(call('GET', `/v1/companies/${c3.id}/billing`, O()));
    expect(v3.noReminders).toBe(false);
    await ok(call('PUT', `/v1/companies/${c3.id}/billing`, O(), { pays: [], noReminders: true, version: v3.version }));
    const i1 = await billed(w, c1.id, '5000');                                     // billed on 5 November, due on the 12th
    await billed(w, c2.id, '3000');
    await billed(w, c3.id, '2000');
    await setBd(w, '2026-11-09');
    expect(await run()).toEqual({ companies: 0, sent: 0, failed: 0, noAddress: 0 });     // still off
    expect(await ok(call('PUT', '/v1/ar/reminders/settings', OM(), { remindersOn: true, remindAfterDays: [30, 1, 15, 1] }))).toMatchObject({ remindersOn: true, remindBeforeDays: 3, remindAfterDays: [1, 15, 30] });
    await setBd(w, '2026-11-08');
    expect((await run()).companies).toBe(0);                                         // due in four days: too early
    await setBd(w, '2026-11-09');
    expect(await run()).toEqual({ companies: 2, sent: 1, failed: 0, noAddress: 1 });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: 'bills@one.test' });
    expect(mails[0]!.subject).toMatch(/^Payment reminder from .+: PKR 5,000\.00 due by 2026-11-12$/);
    expect(mails[0]!.text).toContain('Dear Usman Tariq,'); expect(mails[0]!.text).toContain(`Booking ${i1.confirmationNo}`); expect(mails[0]!.text).toContain('due 2026-11-12');
    expect(await run()).toEqual({ companies: 0, sent: 0, failed: 0, noAddress: 0 });     // once per stage
    // a cheque it has given us is named in the next one, so nobody asks for the same money twice
    await ok(call('POST', `/v1/companies/${c1.id}/receipts`, O(), { method: 'CHEQUE', amount: '5000', receivedOn: '2026-11-12', reference: '00456781', drawnOn: 'Habib Bank (HBL)' }), 201);
    expect(mails[0]!.text).not.toContain('Cheque');
    await setBd(w, '2026-11-13');
    expect(await run()).toMatchObject({ companies: 2, sent: 1 });
    expect(mails[1]!.text).toContain('We have received the following from you.'); expect(mails[1]!.text).toContain('Cheque 00456781, received 2026-11-12: PKR 5,000.00');
    expect(mails[1]!.subject).toMatch(/^Overdue payment to .+: PKR 5,000\.00$/); expect(mails[1]!.text).toContain('(1 day overdue)');
    await setBd(w, '2026-11-20');
    expect((await run()).companies).toBe(0);
    await setBd(w, '2026-12-14');                                                     // 32 days late: only the latest stage, not the 15th day missed
    expect(await run()).toMatchObject({ companies: 2, sent: 1 });
    expect((await run()).companies).toBe(0);
    const h1 = await ok(call('GET', `/v1/companies/${c1.id}/reminders`, O()));
    expect(h1.items.map((x: any) => [x.kind, x.status, x.automatic, x.sentTo])).toEqual([['OVERDUE', 'SENT', true, 'bills@one.test'], ['OVERDUE', 'SENT', true, 'bills@one.test'], ['BEFORE_DUE', 'SENT', true, 'bills@one.test']]);
    expect(h1.items[2].items).toEqual([{ conf: i1.confirmationNo, guest: expect.any(String), due: '2026-11-12', open: { amount: '5000.00', currency: 'PKR' }, late: -3 }]);
    const h2 = await ok(call('GET', `/v1/companies/${c2.id}/reminders`, O()));
    expect(h2.items.map((x: any) => x.status)).toEqual(['NO_ADDRESS', 'NO_ADDRESS', 'NO_ADDRESS']);
    expect((await ok(call('GET', `/v1/companies/${c3.id}/reminders`, O()))).items).toEqual([]);
    // someone sends one now: it names everything open and does not use up a stage
    const desk = await staff(w, 'front_desk_agent', 'TENANT');
    await code(call('POST', `/v1/companies/${c1.id}/reminders`, desk, {}), 403, 'PERMISSION_DENIED');
    expect(await ok(call('POST', `/v1/companies/${c3.id}/reminders`, O(), {}))).toMatchObject({ kind: 'OVERDUE', automatic: false, status: 'SENT', sentTo: 'pay@three.test' });
    mailBroken = true;
    expect(await ok(call('POST', `/v1/companies/${c1.id}/reminders`, O(), {}))).toMatchObject({ status: 'FAILED', error: expect.stringContaining('could not be sent') });
    const audit = await adminDb.selectFrom('audit_log').select(['action', 'actor_type']).where('resource_id', '=', c1.id).where('action', '=', 'company.reminder').execute();
    expect(audit).toHaveLength(4);                                                   // three by the round (run here by a person), one sent by hand
    // paid up: nothing more to remind about
    const acc = await staff(w, 'accountant', 'TENANT');
    const r = await ok(call('POST', `/v1/companies/${c1.id}/receipts`, acc, { method: 'BANK_TRANSFER', amount: '5000', receivedOn: '2026-12-14', reference: `REF-${Date.now()}`, counterparty: 'HBL' }), 201);
    await ok(call('POST', `/v1/ar/receipts/${r.id}/verify`, O(), { approve: true }));
    mailBroken = false;
    await code(call('POST', `/v1/companies/${c1.id}/reminders`, O(), {}), 409, 'NOTHING_OPEN');
  });

  it('the morning job sends only in the morning at the branch', async () => {
    const w = await hotel();
    await ok(call('PUT', '/v1/ar/reminders/settings', OM(), { remindersOn: true, remindBeforeDays: 3, remindAfterDays: [1] }));
    const c = await company({ contactEmail: 'ap@morning.test' });
    await billed(w, c.id, '1500');
    await setBd(w, '2026-11-13');
    const job = K.k.app.get(ArReminderScheduler);
    at('2026-11-13', '07:30');
    await job.round();
    expect(mails.filter((m) => m.to === 'ap@morning.test')).toHaveLength(0);
    at('2026-11-13', '09:30');
    await job.round();
    expect(mails.filter((m) => m.to === 'ap@morning.test')).toHaveLength(1);
    await job.round();
    expect(mails.filter((m) => m.to === 'ap@morning.test')).toHaveLength(1);
  });
});
