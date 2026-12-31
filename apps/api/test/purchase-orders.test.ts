import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { compare } from '../src/finance/purchase-match.js';
import { MailService } from '../src/mail/mail.service.js';
import { adminDb, provision, as, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 3 G4: purchase orders, goods received and the supplier's bill (register 31.11)
const kit = p1Kit('purch'); const { k, ok, code, call, u, staff, hotel } = kit;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W; let chef: Record<string, string>, cook: Record<string, string>, mgr: Record<string, string>, acc: Record<string, string>, bfm: Record<string, string>, desk: Record<string, string>;
let sup: string; let rice: string; let oil: string; let today: string;
const PO = (t = '') => u(w, `purchase-orders${t}`);
const F = (t: string) => `/v1/finance/${t}`;
const limit = (v: string) => ok(call('PUT', F('settings'), k.OM, { purchaseLimit: v }));
const stock = async (id: string) => (await ok(call('GET', u(w, 'stock-items'), k.O))).items.find((x: any) => x.id === id);
const get = (id: string) => ok(call('GET', PO(`/${id}`), k.O));
const riceLine = (qty = 10, price = '300') => ({ stockItemId: rice, qty, unit: 'kg', price });
const order = async (lines: any[] = [riceLine()], h = chef, extra: object = {}) => ok(call('POST', PO(), h, { supplierId: sup, lines, ...extra }), 201);
const approve = async (id: string, h = mgr) => { const o = await get(id); return ok(call('POST', PO(`/${id}/decide`), h, { approve: true, version: o.version }), 201); };
const sent = async (lines?: any[]) => { const o = await order(lines); await approve(o.id); await ok(call('POST', PO(`/${o.id}/send`), chef, { how: 'PHONE' }), 201); return get(o.id); };
const mfa = (h: Record<string, string>) => ({ ...h, 'x-test-mfa': '1' });
let n = 0;
const billOf = (o: any, over: Array<{ qty?: number; amount?: string }> = [], extra: any[] = []) => ({ billNo: `B-${++n}`, billDate: today, lines: [...o.lines.map((l: any, i: number) => ({ lineId: l.id, qty: over[i]?.qty ?? l.qty, amount: over[i]?.amount ?? l.total, account: '5100' })), ...extra] });
const post = async (voucherId: string) => { await ok(call('POST', F(`vouchers/${voucherId}/submit`), acc)); await ok(call('POST', F(`vouchers/${voucherId}/approve`), k.OM)); };
const pay = (billId: string, amount: string) => call('POST', F('supplier-payments'), acc, { supplierId: sup, branchId: w.pid, date: today, money: { kind: 'CASH' }, allocations: [{ billId, amount }] });
const inbox = async (h: Record<string, string>, kind: string) => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((x: any) => x.kind === kind);

beforeAll(async () => {
  await kit.setup(); w = await hotel({ rooms: 1 });
  [chef, cook, mgr, acc, bfm, desk] = [await staff(w, 'head_chef'), await staff(w, 'kitchen_cook'), await staff(w, 'property_admin'), await staff(w, 'accountant', 'TENANT'), await staff(w, 'branch_finance_manager'), await staff(w, 'front_desk_agent')];
  await call('POST', F('accounts/starter'), k.OM);
  sup = (await ok(call('POST', F('suppliers'), acc, { name: 'Karim Traders', email: 'Orders@karim.test', contactName: 'Karim' }), 201)).id;
  const item = async (name: string, unit: string, cost: string, costPer: string, reorderLevel?: number) => { const r = await call('POST', u(w, 'stock-items'), k.O, { name, unit, cost, costPer, ...(reorderLevel ? { reorderLevel } : {}) }); expect(r.statusCode, r.body).toBeLessThan(300); return r.json().id as string; };
  rice = await item('Rice', 'g', '280', 'kg', 5000); oil = await item('Cooking oil', 'ml', '500', 'l');
  today = (await ok(call('GET', PO('/options'), chef))).today;
});
afterAll(kit.teardown);
beforeEach(() => testClock.reset());

describe('compare', () => {
  const l = [{ id: 'a', what: 'Rice', unit: 'kg', priceMinor: 30000, received: 10 }];
  const b = (billId: string, qty: number, amountMinor: bigint, accepted = false) => ({ billId, accepted, lines: [{ orderLineId: 'a', what: 'Rice', qty, amountMinor }] });
  it('two part bills agree until together they pass what was received', () => {
    const r = compare(l, [b('1', 6, 180000n), b('2', 4, 120000n), b('3', 1, 30000n)]);
    expect([...r.values()].map((x) => x.state)).toEqual(['MATCHED', 'MATCHED', 'DIFFERENT']);
    expect(r.get('3')!.differences).toEqual([{ kind: 'QTY', lineId: 'a', what: 'Rice', billed: 11, received: 10, unit: 'kg' }]);
  });
  it('under a rupee is rounding; dearer or cheaper by a rupee is a difference; an accepted one says so', () => {
    expect(compare(l, [b('1', 10, 300099n)]).get('1')!.state).toBe('MATCHED');
    expect(compare(l, [b('1', 10, 300100n)]).get('1')!.differences[0]).toMatchObject({ kind: 'PRICE', agreedMinor: 300000n });
    expect(compare(l, [b('1', 10, 299900n)]).get('1')!.state).toBe('DIFFERENT');
    expect(compare(l, [b('1', 10, 400000n, true)]).get('1')!.state).toBe('ACCEPTED');
  });
});

describe('raising and approving', () => {
  it('each job has its own right', async () => {
    await code(call('GET', PO(), desk), 403, 'PERMISSION_DENIED');
    await code(call('POST', PO(), cook, { supplierId: sup, lines: [riceLine()] }), 403, 'PERMISSION_DENIED');
    const o = await order(); await code(call('POST', PO(`/${o.id}/decide`), chef, { approve: true, version: 1 }), 403, 'PERMISSION_DENIED');
    await code(call('POST', PO(`/${o.id}/bills`), mgr, {}), 403, 'PERMISSION_DENIED');
    const other = await hotel({ rooms: 1 }); await code(call('GET', u(other, 'purchase-orders'), chef), 403, 'PERMISSION_DENIED');
    await code(call('GET', u(other, `purchase-orders/${o.id}`), k.O), 404, 'NOT_FOUND');
  });
  it('a second person approves; within the set amount none is needed', async () => {
    const o = await order(undefined, mgr); expect(o.status).toBe('PENDING');
    await code(call('POST', PO(`/${o.id}/decide`), mgr, { approve: true, version: 1 }), 403, 'PURCHASE_SELF_APPROVAL');
    await approve(o.id, k.O); expect(await get(o.id)).toMatchObject({ status: 'APPROVED', withinLimit: false, total: '3000.00' });
    await code(call('PUT', F('settings'), mfa(mgr), { purchaseLimit: '9' }), 403, 'PERMISSION_DENIED');
    await limit('3000');
    try {
      const a = await order(); expect(a.status).toBe('APPROVED'); expect(await get(a.id)).toMatchObject({ withinLimit: true, decidedBy: null });
      expect((await order([riceLine(10, '300.01')])).status).toBe('PENDING');
    } finally { await limit('0'); }
  });
  it('sent back with a reason, changed, and approved as last read', async () => {
    const o = await order();
    await code(call('POST', PO(`/${o.id}/decide`), mgr, { approve: false, version: 1 }), 400, 'NOTE_REQUIRED');
    await ok(call('POST', PO(`/${o.id}/decide`), mgr, { approve: false, version: 1, note: 'Too much rice' }), 201);
    expect(await get(o.id)).toMatchObject({ status: 'REJECTED', decisionNote: 'Too much rice' });
    expect((await ok(call('PUT', PO(`/${o.id}`), chef, { version: 1, supplierId: sup, lines: [riceLine(5)] }))).status).toBe('PENDING');
    await code(call('PUT', PO(`/${o.id}`), chef, { version: 1, supplierId: sup, lines: [riceLine(5)] }), 409, 'PURCHASE_CHANGED');
    await code(call('POST', PO(`/${o.id}/decide`), mgr, { approve: true, version: 1 }), 409, 'PURCHASE_CHANGED');
    await ok(call('POST', PO(`/${o.id}/decide`), mgr, { approve: true, version: 2 }), 201);
    await code(call('PUT', PO(`/${o.id}`), chef, { version: 2, supplierId: sup, lines: [riceLine(50)] }), 409, 'PURCHASE_STATUS');
    await expect(adminDb.deleteFrom('purchase_order_line').where('order_id', '=', o.id).execute()).rejects.toThrow(/cannot change/);
  });
  it('whoever changes an order may not approve it', async () => {
    const o = await order(); await ok(call('PUT', PO(`/${o.id}`), mgr, { version: 1, supplierId: sup, lines: [riceLine(20)] }));
    await code(call('POST', PO(`/${o.id}/decide`), mgr, { approve: true, version: 2 }), 403, 'PURCHASE_SELF_APPROVAL');
  });
  it('refuses what cannot be ordered', async () => {
    const bad = (body: object, s: number, c: string) => code(call('POST', PO(), chef, { supplierId: sup, ...body }), s, c);
    await bad({ lines: [{ ...riceLine(), unit: 'l' }] }, 422, 'UNIT_MISMATCH'); await bad({ lines: [riceLine(), riceLine()] }, 400, 'PURCHASE_ITEM_TWICE');
    await bad({ lines: [{ qty: 1, unit: 'visit', price: '10' }] }, 400, 'PURCHASE_LINE_NAME'); await bad({ lines: [riceLine(1, '0')] }, 400, 'AMOUNT_INVALID');
    await bad({ lines: [riceLine()], expectedOn: '2020-01-01' }, 400, 'PURCHASE_EXPECTED_PAST');
    const other = await hotel({ rooms: 1 }); await code(call('POST', u(other, 'purchase-orders'), k.O, { supplierId: sup, lines: [riceLine()] }), 400, 'PURCHASE_ITEM_UNKNOWN');
  });
  it('two orders raised at once get two numbers', async () => {
    const r = await Promise.all([order(), order(), order()]); expect(new Set(r.map((x) => x.number)).size).toBe(3);
  });
});

describe('sending', () => {
  it('by email to the supplier’s address, only once approved', async () => {
    const mail = k.app.get(MailService); const old = mail.transport; const from = process.env.MAIL_FROM; const out: any[] = [];
    process.env.MAIL_FROM = 'hotel@example.test'; mail.transport = { send: async (m) => { out.push(m); return { id: 'x' }; } };
    try {
      const o = await order([riceLine(), { description: 'Chimney cleaning', qty: 1, unit: 'visit', price: '2500' }]);
      await code(call('POST', PO(`/${o.id}/send`), chef, { how: 'EMAIL' }), 409, 'PURCHASE_STATUS'); await approve(o.id);
      await ok(call('POST', PO(`/${o.id}/send`), chef, { how: 'EMAIL' }), 201);
      expect(out).toHaveLength(1); expect(out[0].to).toBe('orders@karim.test'); expect(out[0].text).toContain('Rice: 10 kg at PKR 300.00 = PKR 3000.00'); expect(out[0].text).toContain('Total: PKR 5500.00');
      expect(await get(o.id)).toMatchObject({ status: 'SENT', sentHow: 'EMAIL', sentTo: 'orders@karim.test' });
    } finally { mail.transport = old; if (from === undefined) delete process.env.MAIL_FROM; else process.env.MAIL_FROM = from; }
  });
  it('nothing is received before it is sent; it is cancelled only while nothing came', async () => {
    const o = await order(); await approve(o.id); const l = (await get(o.id)).lines[0].id;
    await code(call('POST', PO(`/${o.id}/receipts`), cook, { lines: [{ lineId: l, qty: 1 }] }), 409, 'PURCHASE_NOT_SENT');
    await ok(call('POST', PO(`/${o.id}/cancel`), chef, { reason: 'Not needed' }), 201);
    await code(call('POST', PO(`/${o.id}/send`), chef, { how: 'PHONE' }), 409, 'PURCHASE_STATUS');
  });
});

describe('goods received', () => {
  it('in parts, into stock at the order’s price; more than ordered is asked about', async () => {
    const o = await sent([riceLine(10, '310'), { stockItemId: oil, qty: 2, unit: 'l', price: '550' }, { description: 'Delivery', qty: 1, unit: 'trip', price: '200' }]); const before = (await stock(rice)).onHand;
    const [r, ol, d] = o.lines; const rec = (lines: any[], extra: object = {}) => call('POST', PO(`/${o.id}/receipts`), cook, { lines, ...extra });
    await code(call('POST', PO(`/${o.id}/close`), chef, { reason: 'No more' }), 409, 'PURCHASE_NOTHING_RECEIVED');
    expect((await ok(rec([{ lineId: r.id, qty: 6.5 }], { note: 'DN 44' }), 201)).status).toBe('SENT');
    expect((await stock(rice)).onHand).toBe(before + 6500); expect((await stock(rice)).costPerLarge.amount).toBe('310.00');
    await code(rec([{ lineId: r.id, qty: 4 }]), 409, 'PURCHASE_MORE_THAN_ORDERED');
    await code(call('POST', PO(`/${o.id}/cancel`), chef, { reason: 'No more' }), 409, 'PURCHASE_HAS_GOODS');
    await code(rec([{ lineId: r.id, qty: 1 }], { receivedOn: '2099-01-01' }), 400, 'PURCHASE_DATE_FUTURE');
    expect((await ok(rec([{ lineId: r.id, qty: 4 }, { lineId: ol.id, qty: 2 }, { lineId: d.id, qty: 1 }], { more: true }), 201)).status).toBe('RECEIVED');
    expect((await stock(rice)).onHand).toBe(before + 10500); expect((await stock(oil)).onHand).toBe(2000);
    // a wrong entry is voided: out of stock again, and the order waits for it
    const second = (await get(o.id)).receipts[1]; await ok(call('POST', PO(`/${o.id}/receipts/${second.id}/void`), cook, { reason: 'Counted twice' }), 201);
    expect((await stock(rice)).onHand).toBe(before + 6500); expect((await stock(oil)).onHand).toBe(0); expect(await get(o.id)).toMatchObject({ status: 'SENT' });
    await code(call('POST', PO(`/${o.id}/receipts/${second.id}/void`), cook, { reason: 'Counted twice' }), 409, 'PURCHASE_RECEIPT_VOID');
    await ok(call('POST', PO(`/${o.id}/close`), chef, { reason: 'The rest is not coming' }), 201);
    await code(rec([{ lineId: r.id, qty: 1 }]), 409, 'PURCHASE_STATUS');
  });
});

describe('the supplier’s bill', () => {
  const receive = (o: any, qtys: number[]) => ok(call('POST', PO(`/${o.id}/receipts`), cook, { lines: o.lines.map((l: any, i: number) => ({ lineId: l.id, qty: qtys[i] })).filter((x: any) => x.qty) }), 201);
  const bill = (o: any, b: object, h = acc) => ok(call('POST', PO(`/${o.id}/bills`), h, b), 201);
  it('that agrees is paid like any other', async () => {
    const o = await sent(); await receive(o, [10]); const b = await bill(o, billOf(o)); expect(b.state).toBe('MATCHED');
    await post(b.voucherId); await ok(pay(b.billId, '3000'), 201);
    const listed = (await ok(call('GET', F(`supplier-bills?supplierId=${sup}`), acc))).items.find((x: any) => x.id === b.billId); expect(listed.order).toMatchObject({ number: o.number, state: 'MATCHED' });
    await code(call('POST', PO(`/${o.id}/receipts/${(await get(o.id)).receipts[0].id}/void`), cook, { reason: 'Wrong' }), 409, 'PURCHASE_BILLED');
  });
  it('that is dearer cannot be paid until someone else accepts the difference', async () => {
    const o = await sent(); await receive(o, [10]); const b = await bill(o, billOf(o, [{ amount: '3400' }], [{ extra: 'Loading', amount: '150', account: '5100' }])); expect(b.state).toBe('DIFFERENT');
    await post(b.voucherId); await code(pay(b.billId, '100'), 409, 'BILL_DIFFERS');
    expect((await get(o.id)).bills[0].differences).toEqual([{ kind: 'PRICE', what: 'Rice', billed: '3400.00', agreed: '3000.00', unit: null }, { kind: 'EXTRA', what: 'Loading', billed: '150.00', agreed: null, unit: null }]);
    const acceptIt = (h: Record<string, string>, note = 'Price went up, agreed by phone') => call('POST', PO(`/${o.id}/bills/${b.billId}/accept`), mfa(h), { note }); await code(call('POST', PO(`/${o.id}/bills/${b.billId}/accept`), bfm, { note: 'Fine' }), 403, 'MFA_REQUIRED');
    await code(acceptIt(mgr), 403, 'PERMISSION_DENIED'); await code(acceptIt(acc), 403, 'PURCHASE_SELF_ACCEPT'); expect((await acceptIt(bfm, '')).statusCode).toBe(400);
    expect((await inbox(bfm, 'PURCHASE_BILL_DIFFERS')).some((x: any) => x.id.includes(b.billId))).toBe(true);
    await ok(acceptIt(bfm), 201); await code(acceptIt(bfm), 409, 'PURCHASE_NO_DIFFERENCE'); expect((await inbox(bfm, 'PURCHASE_BILL_DIFFERS')).some((x: any) => x.id.includes(b.billId))).toBe(false);
    await ok(pay(b.billId, '3550'), 201);
  });
  it('for more than arrived is held until the rest arrives', async () => {
    const o = await sent(); await receive(o, [6]); const b = await bill(o, billOf(o)); expect(b.state).toBe('DIFFERENT'); await post(b.voucherId);
    await code(pay(b.billId, '3000'), 409, 'BILL_DIFFERS'); await receive(o, [4]); await ok(pay(b.billId, '3000'), 201);
  });
  it('part bills add up, and a cancelled one no longer counts', async () => {
    const o = await sent(); await receive(o, [10]);
    const one = await bill(o, billOf(o, [{ qty: 6, amount: '1800' }])); expect(one.state).toBe('MATCHED');
    const two = await bill(o, billOf(o, [{ qty: 6, amount: '1800' }])); expect(two.state).toBe('DIFFERENT');
    await ok(call('POST', F(`vouchers/${one.voucherId}/cancel`), acc));
    const d = await get(o.id); expect(d.bills.find((x: any) => x.id === two.billId).state).toBe('MATCHED'); expect(d.lines[0].billed).toBe(6); expect(d.lines[0].account).toBe('5100');
  });
  it('is not recorded against an order that was never sent, nor half recorded when the books refuse it', async () => {
    const o = await order(); await code(call('POST', PO(`/${o.id}/bills`), acc, billOf(await get(o.id))), 409, 'PURCHASE_STATUS');
    const s = await sent(); const b = billOf(s); b.lines[0].account = '4010'; await code(call('POST', PO(`/${s.id}/bills`), acc, b), 400, 'ACCOUNT_KIND'); expect((await get(s.id)).bills).toEqual([]);
  });
});

describe('inbox, list and other businesses', () => {
  it('waits for the approver, not the one who wrote it; late goods go to whoever receives', async () => {
    const o = await order(undefined, mgr, { expectedOn: today }); const has = async (h: Record<string, string>, kind: string) => (await inbox(h, kind)).some((x: any) => x.id.endsWith(o.id));
    expect(await has(k.O, 'PURCHASE_TO_APPROVE')).toBe(true); expect(await has(mgr, 'PURCHASE_TO_APPROVE')).toBe(false);
    await approve(o.id, k.O); await ok(call('POST', PO(`/${o.id}/send`), mgr, { how: 'PRINT' }), 201); expect(await has(mgr, 'PURCHASE_LATE')).toBe(false);
    await adminDb.updateTable('purchase_order').set({ expected_on: '2020-01-01' }).where('id', '=', o.id).execute(); expect(await has(mgr, 'PURCHASE_LATE')).toBe(true);
    const row = (await ok(call('GET', PO(), chef))).items.find((x: any) => x.id === o.id); expect(row).toMatchObject({ late: true, status: 'SENT', what: 'Rice', bill: null });
  });
  it('low stock is marked, in the unit it is bought in', async () => {
    const x = (await ok(call('GET', PO('/options'), chef))).stock.find((s: any) => s.id === oil); expect(x).toMatchObject({ orderUnit: 'l', low: false, reorderLevel: null });
    const id = (await call('POST', u(w, 'stock-items'), k.O, { name: 'Sugar', unit: 'g', cost: '150', costPer: 'kg', reorderLevel: 3000 })).json().id;
    expect((await ok(call('GET', PO('/options'), chef))).stock.find((s: any) => s.id === id)).toMatchObject({ orderUnit: 'kg', onHand: 0, reorderLevel: 3, low: true, price: '150.00' });
  });
  it('the kitchen orders and receives, but is not shown the supplier’s bill: only that there is one', async () => {
    const s = await sent(); await ok(call('POST', PO(`/${s.id}/receipts`), cook, { lines: [{ lineId: s.lines[0].id, qty: 8 }] }), 201);
    await ok(call('POST', PO(`/${s.id}/bills`), acc, billOf(s)), 201);
    for (const h of [chef, cook]) {
      const d = await ok(call('GET', PO(`/${s.id}`), h)); expect(d).toMatchObject({ hasBill: true, bills: [] }); expect(d.lines[0]).toMatchObject({ received: 8, billed: null, account: null });
      expect((await ok(call('GET', PO('?show=all'), h))).items.find((x: any) => x.id === s.id).bill).toBeNull();
    }
    for (const h of [mgr, acc, bfm]) { const d = await ok(call('GET', PO(`/${s.id}`), h)); expect(d.bills[0].state).toBe('DIFFERENT'); expect(d.lines[0].billed).toBe(10); }
  });
  it('another business sees none of it', async () => {
    const o = await order(); const T2 = await provision(k.app, 'purch2'); const r = await call('GET', PO(`/${o.id}`), as(T2.tenantId, T2.ownerUserId)); expect([403, 404]).toContain(r.statusCode);
  });
});
