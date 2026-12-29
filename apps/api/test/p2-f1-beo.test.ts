import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package F1 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): the banquet event order (21.16). The BEO is made from the event
// and what each department is asked to do; it is issued in numbered revisions kept as issued, each naming what changed since the one before, and
// the client's signature on the latest revision is recorded once.

const K = p1Kit('f1beo');
const { call, ok, code, at, hotel, staff, u, adminDb } = K;
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W;
let desk: Record<string, string>, acc: Record<string, string>, hk: Record<string, string>;
let hall: { id: string };
const m: Record<string, any> = {}, ev: Record<string, any> = {};
const S = (tail = '') => u(w, `spaces${tail}`);
const E = (tail = '') => u(w, `events${tail}`);
const B = (id: string, tail = '') => E(`/${id}/beo${tail}`);
const I = (id: string, tail = '') => E(`/${id}/instructions${tail}`);
const bd = (d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const mkEvent = async (o: Record<string, unknown>) => ok(call('POST', E(), desk, { kind: 'WEDDING', contactName: 'Mr Raza', contactPhone: '03001234567', ...o }), 201);
const fn = (id: string, o: Record<string, unknown>) => ok(call('POST', E(`/${id}/functions`), desk, { spaceId: hall.id, startTime: '19:00', endTime: '23:00', pricing: 'HALF_DAY', setupStyle: 'BANQUET', attendees: 250, ...o }), 201);

beforeAll(async () => {
  await K.setup();
  w = await hotel({ rooms: 2 });
  at('2026-11-01', '10:00'); await bd('2026-11-01');
  desk = await staff(w, 'front_desk_agent'); acc = await staff(w, 'accountant'); hk = await staff(w, 'housekeeper');
  hall = await ok(call('POST', S(), O(), { name: 'Banquet hall', halfDay: '150000', fullDay: '250000' }), 201);
  await ok(call('PUT', S(`/${hall.id}/setups`), O(), { setups: [{ style: 'BANQUET', capacity: 300 }, { style: 'THEATRE', capacity: 400 }] }));
  m.dinner = await ok(call('POST', u(w, 'catering-menus'), O(), { name: 'Wedding dinner A', nameUr: 'شادی کا کھانا', meal: 'DINNER', courses: ['Chicken karahi', 'Kheer'], pricePerHead: '2500' }), 201);
  ev.raza = await mkEvent({ name: 'Raza wedding', firstDate: '2026-11-20', lastDate: '2026-11-21', expectedGuests: 250, note: 'Family of the bride arrives at 6 pm' });
  ev.mehndi = await fn(ev.raza.id, { title: 'Mehndi', date: '2026-11-20' });
  await ok(call('POST', E(`/${ev.raza.id}/fnb`), desk, { date: '2026-11-20', serveAt: '21:00', menuId: m.dinner.id, quantity: 120, functionId: ev.mehndi.id, note: '20 vegetarian' }), 201);
  await ok(call('POST', E(`/${ev.raza.id}/agenda`), desk, { date: '2026-11-20', startTime: '19:30', title: 'Arrival of the bride', functionId: ev.mehndi.id }), 201);
});
afterAll(() => K.teardown());

describe('what each department is asked to do', () => {
  it('instructions for the event or one of its functions, listed by department; the accountant only reads them', async () => {
    await code(call('POST', I(ev.raza.id), acc, { department: 'KITCHEN', body: 'No nuts' }), 403, 'PERMISSION_DENIED');
    await code(call('POST', I(ev.raza.id), desk, { department: 'CATERING', body: 'No nuts' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', I(ev.raza.id), desk, { department: 'AV', body: 'x' }), 400, 'VALIDATION_FAILED');
    const other = await mkEvent({ name: 'Other party', kind: 'PARTY', firstDate: '2026-11-25', lastDate: '2026-11-25' });
    const otherFn = await fn(other.id, { title: 'Dinner', date: '2026-11-25' });
    await code(call('POST', I(ev.raza.id), desk, { department: 'SETUP', body: 'Round tables of ten', functionId: otherFn.id }), 422, 'FUNCTION_UNKNOWN');
    await ok(call('POST', I(ev.raza.id), desk, { department: 'AV', body: 'Two cordless microphones and the DJ console' }), 201);
    await ok(call('POST', I(ev.raza.id), desk, { department: 'KITCHEN', body: 'Live BBQ station by the lawn door', functionId: ev.mehndi.id }), 201);
    const v = await ok(call('POST', I(ev.raza.id), desk, { department: 'SETUP', body: 'Stage on the north wall, round tables of ten', functionId: ev.mehndi.id }), 201);
    expect(v.instructions.map((i: any) => [i.department, i.function, i.body])).toEqual([
      ['KITCHEN', 'Mehndi', 'Live BBQ station by the lawn door'],
      ['SETUP', 'Mehndi', 'Stage on the north wall, round tables of ten'],
      ['AV', null, 'Two cordless microphones and the DJ console']]);
    const av = v.instructions[2];
    await code(call('PATCH', I(ev.raza.id, `/${av.id}`), desk, { body: 'Three microphones', version: 9 }), 412, 'VERSION_CONFLICT');
    const after = await ok(call('PATCH', I(ev.raza.id, `/${av.id}`), desk, { body: 'Three cordless microphones and the DJ console', functionId: ev.mehndi.id, version: av.version }));
    expect(after.instructions[2]).toMatchObject({ department: 'AV', function: 'Mehndi', body: 'Three cordless microphones and the DJ console', version: 2 });
    const spare = (await ok(call('POST', I(ev.raza.id), desk, { department: 'OTHER', body: 'Spare chairs' }), 201)).instructions.find((i: any) => i.body === 'Spare chairs');
    expect((await call('DELETE', I(ev.raza.id, `/${spare.id}`), desk)).statusCode).toBe(204);
    expect((await ok(call('GET', B(ev.raza.id), acc))).instructions).toHaveLength(3);
    await code(call('GET', B(ev.raza.id), hk), 403, 'PERMISSION_DENIED');
  });
});

describe('the banquet event order (21.16)', () => {
  it('is made from the event: its functions, agenda, food and drink, instructions and what it comes to; before it is issued, all of it is new', async () => {
    const b = await ok(call('GET', B(ev.raza.id), desk));
    expect(b.latest).toBeNull();
    expect(b.revisions).toEqual([]);
    expect(b.changed).toEqual(['event', 'package', 'functions', 'agenda', 'fnb', 'instructions', 'charges']);
    expect(b.current.event).toMatchObject({ number: ev.raza.number, name: 'Raza wedding', kind: 'WEDDING', status: 'TENTATIVE', contactName: 'Mr Raza', firstDate: '2026-11-20', lastDate: '2026-11-21',
      expectedGuests: 250, note: 'Family of the bride arrives at 6 pm' });
    expect(b.current.package).toBeNull();
    expect(b.current.functions).toEqual([{ date: '2026-11-20', startTime: '19:00', endTime: '23:00', hall: 'Banquet hall', hallUr: null, title: 'Mehndi', setupStyle: 'BANQUET', attendees: 250,
      inPackage: false, amount: { amount: '150000.00', currency: 'PKR' }, note: null }]);
    expect(b.current.agenda).toEqual([{ date: '2026-11-20', startTime: '19:30', endTime: null, title: 'Arrival of the bride', function: 'Mehndi', note: null }]);
    expect(b.current.fnb).toEqual([{ date: '2026-11-20', serveAt: '21:00', function: 'Mehndi', name: 'Wedding dinner A', nameUr: 'شادی کا کھانا', meal: 'DINNER', courses: ['Chicken karahi', 'Kheer'],
      quantity: 120, unitPrice: { amount: '2500.00', currency: 'PKR' }, total: { amount: '300000.00', currency: 'PKR' }, inPackage: false, note: '20 vegetarian' }]);
    expect(b.current.instructions.map((i: any) => i.department)).toEqual(['KITCHEN', 'SETUP', 'AV']);
    expect(b.current.charges).toMatchObject({ halls: { amount: '150000.00' }, fnb: { amount: '300000.00' }, package: { amount: '0.00' }, total: { amount: '450000.00' } });
  });

  it('is issued as revision 1; nothing changed means nothing to issue; an event with nothing to do yet has no BEO', async () => {
    await code(call('POST', B(ev.raza.id, '/issue'), acc, {}), 403, 'PERMISSION_DENIED');
    const empty = await mkEvent({ name: 'Bare event', kind: 'MEETING', firstDate: '2026-11-26', lastDate: '2026-11-26' });
    await code(call('POST', B(empty.id, '/issue'), desk, {}), 422, 'BEO_EMPTY');
    at('2026-11-02', '11:00'); await bd('2026-11-02');
    const b = await ok(call('POST', B(ev.raza.id, '/issue'), desk, { note: 'First issue to the kitchen' }));
    expect(b.latest).toBe(1);
    expect(b.changed).toEqual([]);
    expect(b.revisions).toEqual([expect.objectContaining({ revision: 1, changed: [], note: 'First issue to the kitchen', signedBy: null })]);
    expect(b.revisions[0].issuedBy).not.toBe('');
    const again = await code(call('POST', B(ev.raza.id, '/issue'), desk, {}), 409, 'BEO_UNCHANGED');
    expect(again.revision).toBe(1);
    expect((await ok(call('GET', E(`/${ev.raza.id}`), desk))).beo).toMatchObject({ revision: 1, signedBy: null });
    const log = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', ev.raza.id).where('action', '=', 'event.beo.issue').execute();
    expect(log).toHaveLength(1);
  });

  it('a later revision names the sections that changed; what was issued stays as it was', async () => {
    const e = await ok(call('GET', E(`/${ev.raza.id}`), desk));
    const dinner = e.fnb[0];
    await ok(call('PATCH', E(`/${ev.raza.id}/fnb/${dinner.id}`), desk, { quantity: 140, version: dinner.version }));
    await ok(call('POST', I(ev.raza.id), desk, { department: 'DECOR', body: 'Marigold garlands at the entrance' }), 201);
    let b = await ok(call('GET', B(ev.raza.id), desk));
    expect(b.changed).toEqual(['fnb', 'instructions', 'charges']);
    b = await ok(call('POST', B(ev.raza.id, '/issue'), desk, { note: 'Dinner up to 140' }));
    expect(b.latest).toBe(2);
    expect(b.revisions.map((r: any) => [r.revision, r.changed, r.note])).toEqual([[1, [], 'First issue to the kitchen'], [2, ['fnb', 'instructions', 'charges'], 'Dinner up to 140']]);
    const r1 = await ok(call('GET', B(ev.raza.id, '/revisions/1'), acc));
    expect(r1.content.fnb[0].quantity).toBe(120);
    expect(r1.content.instructions).toHaveLength(3);
    expect((await ok(call('GET', B(ev.raza.id, '/revisions/2'), acc))).content.fnb[0].quantity).toBe(140);
    await code(call('GET', B(ev.raza.id, '/revisions/9'), desk), 404, 'NOT_FOUND');
    // what was issued cannot be rewritten, even at the database
    await expect(sql`UPDATE event_beo SET content = '{}'::jsonb WHERE event_id = ${ev.raza.id} AND revision = 1`.execute(adminDb)).rejects.toThrow(/cannot be changed/);
  });

  it('serving the food and completing the function do not change the BEO; making the event definite does', async () => {
    at('2026-11-20', '19:30'); await bd('2026-11-20');
    await ok(call('POST', S(`/bookings/${ev.mehndi.id}/complete`), desk));
    expect((await ok(call('GET', B(ev.raza.id), desk))).changed).toEqual([]);
    await ok(call('PUT', E(`/${ev.raza.id}/status`), desk, { status: 'DEFINITE' }));
    expect((await ok(call('GET', B(ev.raza.id), desk))).changed).toEqual(['event']);
    at('2026-11-02', '12:00'); await bd('2026-11-02');
  });

  it('the client signs the latest revision, once, on a day from its issue to today', async () => {
    const r1 = await code(call('POST', B(ev.raza.id, '/revisions/1/sign'), desk, { signedBy: 'Mr Raza', signedOn: '2026-11-02' }), 409, 'BEO_SUPERSEDED');
    expect(r1.revision).toBe(2);
    await code(call('POST', B(ev.raza.id, '/revisions/2/sign'), acc, { signedBy: 'Mr Raza', signedOn: '2026-11-02' }), 403, 'PERMISSION_DENIED');
    await code(call('POST', B(ev.raza.id, '/revisions/2/sign'), desk, { signedBy: 'Mr Raza', signedOn: '2026-11-03' }), 422, 'SIGNED_LATER');
    const early = await code(call('POST', B(ev.raza.id, '/revisions/2/sign'), desk, { signedBy: 'Mr Raza', signedOn: '2026-11-01' }), 422, 'SIGNED_BEFORE_ISSUE');
    expect(early.date).toBe('2026-11-02');
    await code(call('POST', B(ev.raza.id, '/revisions/7/sign'), desk, { signedBy: 'Mr Raza', signedOn: '2026-11-02' }), 404, 'NOT_FOUND');
    const b = await ok(call('POST', B(ev.raza.id, '/revisions/2/sign'), desk, { signedBy: 'Mr Imran Raza', signedOn: '2026-11-02' }));
    expect(b.revisions[1]).toMatchObject({ revision: 2, signedBy: 'Mr Imran Raza', signedOn: '2026-11-02' });
    expect(b.revisions[1].signRecordedBy).toBeTruthy();
    const twice = await code(call('POST', B(ev.raza.id, '/revisions/2/sign'), desk, { signedBy: 'Someone else', signedOn: '2026-11-02' }), 409, 'BEO_SIGNED');
    expect(twice.detail).toContain('Mr Imran Raza');
    expect((await ok(call('GET', E(`/${ev.raza.id}`), desk))).beo).toMatchObject({ revision: 2, signedBy: 'Mr Imran Raza', signedOn: '2026-11-02' });
    await expect(sql`UPDATE event_beo SET signed_by = 'Nobody' WHERE event_id = ${ev.raza.id} AND revision = 2`.execute(adminDb)).rejects.toThrow(/recorded once/);
  });

  it('an event sold on a package shows the package and its share per person; a cancelled event keeps its BEO but issues no more', async () => {
    const pk = await ok(call('POST', u(w, 'event-packages'), O(), { name: 'Gold wedding', parts: [{ kind: 'HALL', name: 'Hall and decor', price: '1000' }, { kind: 'MENU', menuId: m.dinner.id, price: '2500' }] }), 201);
    const khan = await mkEvent({ name: 'Khan wedding', firstDate: '2026-11-28', lastDate: '2026-11-28', expectedGuests: 200 });
    await ok(call('PUT', E(`/${khan.id}/package`), desk, { packageId: pk.id, guests: 200 }));
    await fn(khan.id, { title: 'Baraat', date: '2026-11-28' });
    let b = await ok(call('GET', B(khan.id), desk));
    expect(b.current.package).toEqual({ name: 'Gold wedding', guests: 200, perHead: { amount: '3500.00', currency: 'PKR' },
      lines: [{ kind: 'HALL', name: 'Hall and decor', price: { amount: '1000.00', currency: 'PKR' } }, { kind: 'MENU', name: 'Wedding dinner A', price: { amount: '2500.00', currency: 'PKR' } }] });
    expect(b.current.functions[0]).toMatchObject({ title: 'Baraat', inPackage: true, amount: { amount: '0.00' } });
    expect(b.current.fnb[0]).toMatchObject({ name: 'Wedding dinner A', quantity: 200, inPackage: true, unitPrice: { amount: '0.00' } });
    expect(b.current.charges).toMatchObject({ halls: { amount: '0.00' }, fnb: { amount: '0.00' }, package: { amount: '700000.00' }, total: { amount: '700000.00' } });
    await ok(call('POST', B(khan.id, '/issue'), desk, {}));
    await ok(call('POST', E(`/${khan.id}/cancel`), desk, { reason: 'Guests fell out' }));
    await code(call('POST', B(khan.id, '/issue'), desk, {}), 409, 'EVENT_CANCELLED');
    await code(call('POST', I(khan.id), desk, { department: 'AV', body: 'Microphones' }), 409, 'EVENT_CANCELLED');
    b = await ok(call('GET', B(khan.id), desk));
    expect(b.latest).toBe(1);
    expect(b.current.functions).toEqual([]);
  });
});
