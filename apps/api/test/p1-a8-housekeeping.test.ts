import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';
import { addUser, as, assignRole } from './harness.js';

/** Phase 1 A8: housekeeping tasks shared out by credits, floor and skill (12.05); rooms where housekeeping and the front desk disagree (12.14). */
const K = p1Kit('hka');
const { call, ok, code, hotel, u, setBd, at, book, checkIn, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);

async function person(w: { pid: string }, role: string, name: string) {
  const id = await addUser(K.k.T.tenantId, `${name}@hka.test`);
  await assignRole(K.k.T.tenantId, id, role, 'PROPERTY', w.pid);
  return { id, h: as(K.k.T.tenantId, id) };
}

describe('sharing out the day’s housekeeping', () => {
  it('balances credits, keeps people on their floors, respects skills and a full shift, and lets the supervisor change the plan', async () => {
    const w = await hotel({ rooms: 8 });
    const f1 = (await ok(call('POST', `/v1/properties/${w.pid}/floors`, K.k.O, { name: 'First', sortOrder: 1 }), 201)).id as string;
    const f2 = (await ok(call('POST', `/v1/properties/${w.pid}/floors`, K.k.O, { name: 'Second', sortOrder: 2 }), 201)).id as string;
    for (const n of ['101', '102', '103', '104']) await adminDb.updateTable('room').set({ floor_id: f1 }).where('id', '=', w.room[n]!).execute();
    for (const n of ['105', '106', '107', '108']) await adminDb.updateTable('room').set({ floor_id: f2 }).where('id', '=', w.room[n]!).execute();
    const sup = await person(w, 'housekeeping_supervisor', 'hka-sup');
    const A = await person(w, 'housekeeper', 'hka-amna'); const B = await person(w, 'housekeeper', 'hka-bilal'); const C = await person(w, 'housekeeper', 'hka-chand');
    const desk = await person(w, 'maintenance_technician', 'hka-tech');           // not a housekeeping role

    // profiles: Amna works the first floor, Bilal the second and does no deep cleans, Chand does a short shift
    await ok(call('PUT', u(w, `housekeeping/team/${A.id}`), sup.h, { skills: ['CHECKOUT_CLEAN', 'STAYOVER', 'ARRIVAL_PREP', 'DEEP_CLEAN', 'ON_DEMAND'], floorIds: [f1], maxCredits: 10 }));
    await ok(call('PUT', u(w, `housekeeping/team/${B.id}`), sup.h, { skills: ['CHECKOUT_CLEAN', 'STAYOVER', 'ARRIVAL_PREP', 'ON_DEMAND'], floorIds: [f2], maxCredits: 10 }));
    await ok(call('PUT', u(w, `housekeeping/team/${C.id}`), sup.h, { skills: ['ON_DEMAND', 'DEEP_CLEAN'], maxCredits: 2 }));
    const other = await hotel({ rooms: 1 });
    const fx = (await ok(call('POST', `/v1/properties/${other.pid}/floors`, K.k.O, { name: 'Elsewhere' }), 201)).id as string;
    await code(call('PUT', u(w, `housekeeping/team/${A.id}`), sup.h, { skills: ['ON_DEMAND'], floorIds: [fx], maxCredits: 8 }), 422, 'REFERENCE_INVALID');
    await code(call('PUT', u(w, `housekeeping/team/${desk.id}`), sup.h, { skills: ['ON_DEMAND'], maxCredits: 8 }), 422, 'NOT_AN_ATTENDANT');
    await code(call('GET', u(w, 'housekeeping/team'), A.h), 403, 'PERMISSION_DENIED');

    // the day's work: a deep clean on 105 (2 credits) and seven quick jobs (half a credit each)
    const task: Record<string, string> = {};
    task['105'] = (await ok(call('POST', u(w, 'housekeeping/tasks'), sup.h, { roomId: w.room['105'], taskType: 'DEEP_CLEAN' }), 201)).id;
    for (const n of ['101', '102', '103', '104', '106', '107', '108']) task[n] = (await ok(call('POST', u(w, 'housekeeping/tasks'), sup.h, { roomId: w.room[n] }), 201)).id;
    const room = (plan: any[], n: string) => plan.find((x) => x.taskId === task[n]);

    const p = await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id] }));
    expect(p).toMatchObject({ applied: false, changed: 0, target: 2.75 });
    for (const n of ['101', '102', '103', '104']) expect(room(p.plan, n)).toMatchObject({ assignee: { id: A.id }, why: 'FLOOR', floor: 'First' });
    for (const n of ['106', '107', '108']) expect(room(p.plan, n)).toMatchObject({ assignee: { id: B.id }, why: 'FLOOR' });
    expect(room(p.plan, '105')).toMatchObject({ assignee: { id: A.id }, why: 'BALANCE' });                   // Bilal does no deep cleans
    expect(p.attendants).toEqual(expect.arrayContaining([expect.objectContaining({ id: A.id, before: 0, after: 4, tasks: 5 }), expect.objectContaining({ id: B.id, after: 1.5, tasks: 3 })]));
    expect((await ok(call('GET', u(w, 'housekeeping/board'), sup.h))).summary.unassigned).toBe(8);          // a preview changes nothing

    const noSkill = await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [B.id] }));
    expect(noSkill.leftover).toEqual([expect.objectContaining({ taskId: task['105'], reason: 'NO_SKILL' })]);
    const full = await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [C.id] }));
    expect(full.attendants[0]).toMatchObject({ after: 2, tasks: 4 });                                        // a short shift is never overfilled
    expect(full.leftover.map((x: any) => x.reason)).toEqual(['FULL', 'FULL', 'FULL', 'FULL']);

    await code(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, desk.id] }), 422, 'NOT_AN_ATTENDANT');
    await code(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id], moves: [{ taskId: task['105'], assigneeId: C.id }] }), 422, 'NOT_ON_DUTY');
    await code(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id], moves: [{ taskId: w.room['101'], assigneeId: A.id }] }), 422, 'TASK_NOT_IN_PLAN');
    await code(call('POST', u(w, 'housekeeping/allocate'), A.h, { attendantIds: [A.id] }), 403, 'PERMISSION_DENIED');

    // the supervisor gives the deep clean to Bilal after all, and applies the plan
    const done = await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id], apply: true, moves: [{ taskId: task['105'], assigneeId: B.id }] }));
    expect(done).toMatchObject({ applied: true, changed: 8 });
    expect(room(done.plan, '105')).toMatchObject({ assignee: { id: B.id }, why: 'SUPERVISOR' });
    const board = await ok(call('GET', u(w, 'housekeeping/board'), sup.h));
    expect(board.summary.unassigned).toBe(0);
    expect(board.workload).toEqual(expect.arrayContaining([expect.objectContaining({ userId: A.id, credits: 2 }), expect.objectContaining({ userId: B.id, credits: 3.5 })]));
    const team = await ok(call('GET', u(w, 'housekeeping/team'), sup.h));
    expect(team.items.find((x: any) => x.id === A.id)).toMatchObject({ onDuty: true, credits: 2, floorIds: [f1] });
    expect(team.items.find((x: any) => x.id === C.id)).toMatchObject({ onDuty: false, maxCredits: 2, skills: ['DEEP_CLEAN', 'ON_DEMAND'] });
    expect(team.floors.map((f: any) => f.name)).toEqual(['First', 'Second']);
    expect((await ok(call('GET', u(w, 'housekeeping/my-tasks'), B.h))).items.map((x: any) => x.roomNumber).sort()).toEqual(['105', '106', '107', '108']);

    // nothing left to share; a rebalance moves rooms not yet started, never one being cleaned
    expect((await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id, C.id], apply: true }))).plan).toEqual([]);
    await ok(call('POST', u(w, `housekeeping/tasks/${task['101']}/start`), A.h, {}));
    const re = await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id, C.id], rebalance: true }));
    expect(room(re.plan, '101')).toBeUndefined();
    expect(re.attendants.find((x: any) => x.id === A.id).before).toBe(0.5);
    expect(room(re.plan, '105').assignee.id).not.toBe(B.id);
    expect(re.attendants.find((x: any) => x.id === C.id).after).toBeGreaterThan(0);
    expect(re.attendants.reduce((s: number, x: any) => s + x.after, 0)).toBe(5.5);
    for (const a of re.attendants) expect(a.after).toBeLessThanOrEqual(a.maxCredits);
    expect(room(re.plan, '106').previous).toMatchObject({ id: B.id });
  });
});

describe('keeping room for each person’s own floor', () => {
  it('gives rooms on other floors to someone else first, so a short shift still covers its own floor', async () => {
    const w = await hotel({ rooms: 4 });
    const g = (await ok(call('POST', `/v1/properties/${w.pid}/floors`, K.k.O, { name: 'Ground', sortOrder: 1 }), 201)).id as string;
    const up = (await ok(call('POST', `/v1/properties/${w.pid}/floors`, K.k.O, { name: 'Upper', sortOrder: 2 }), 201)).id as string;
    for (const n of ['101', '102', '103']) await adminDb.updateTable('room').set({ floor_id: g }).where('id', '=', w.room[n]!).execute();
    await adminDb.updateTable('room').set({ floor_id: up }).where('id', '=', w.room['104']!).execute();
    const sup = await person(w, 'housekeeping_supervisor', 'hka-sup3');
    const A = await person(w, 'housekeeper', 'hka-a-upper'); const B = await person(w, 'housekeeper', 'hka-b-any');
    await ok(call('PUT', u(w, `housekeeping/team/${A.id}`), sup.h, { skills: ['ON_DEMAND', 'DEEP_CLEAN'], floorIds: [up], maxCredits: 2 }));
    const ids: Record<string, string> = {};
    for (const n of ['101', '102', '103']) ids[n] = (await ok(call('POST', u(w, 'housekeeping/tasks'), sup.h, { roomId: w.room[n] }), 201)).id;
    ids['104'] = (await ok(call('POST', u(w, 'housekeeping/tasks'), sup.h, { roomId: w.room['104'], taskType: 'DEEP_CLEAN' }), 201)).id;
    const p = await ok(call('POST', u(w, 'housekeeping/allocate'), sup.h, { attendantIds: [A.id, B.id] }));
    expect(p.plan.find((x: any) => x.taskId === ids['104'])).toMatchObject({ assignee: { id: A.id }, why: 'FLOOR' });
    for (const n of ['101', '102', '103']) expect(p.plan.find((x: any) => x.taskId === ids[n]).assignee.id).toBe(B.id);
    expect(p.leftover).toEqual([]);
  });
});

describe('rooms where housekeeping and the front desk disagree', () => {
  it('lists sleeps and skips until resolved, and drops them when the desk catches up', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    const sup = await person(w, 'housekeeping_supervisor', 'hka-sup2'); const A = await person(w, 'housekeeper', 'hka-dua');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, r, w.room['106']!);
    const found = (n: string, f: 'OCCUPIED' | 'VACANT') => ok(call('POST', u(w, `housekeeping/rooms/${w.room[n]}/occupancy`), A.h, { found: f }), 201);

    expect(await found('106', 'VACANT')).toMatchObject({ found: 'VACANT', deskStatus: 'OCCUPIED', discrepancy: 'SKIP' });
    expect(await found('103', 'OCCUPIED')).toMatchObject({ deskStatus: 'VACANT', discrepancy: 'SLEEP' });
    expect(await found('104', 'VACANT')).toMatchObject({ discrepancy: null });
    await found('102', 'OCCUPIED');
    let list = (await ok(call('GET', u(w, 'housekeeping/discrepancies'), sup.h))).items;
    expect(list.map((x: any) => `${x.roomNumber}:${x.kind}`)).toEqual(['102:SLEEP', '103:SLEEP', '106:SKIP']);
    const skip = list.find((x: any) => x.kind === 'SKIP');
    expect(skip.stay).toMatchObject({ reservationId: r.id, confirmationNo: r.confirmationNo, departure: '2026-11-07' });
    expect(skip.checkedBy).toBe('hka-dua@hka.test');
    const board = await ok(call('GET', u(w, 'housekeeping/board'), sup.h));
    expect(board.summary.discrepancies).toBe(3);
    expect(board.rooms.find((x: any) => x.number === '106').found).toEqual({ status: 'VACANT', discrepancy: 'SKIP' });
    expect(board.rooms.find((x: any) => x.number === '104').found).toEqual({ status: 'VACANT', discrepancy: null });

    // a second look that agrees with the desk clears the room; so does the desk catching up
    await found('103', 'VACANT');
    const r2 = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' }); await checkIn(w, r2, w.room['102']!);
    list = (await ok(call('GET', u(w, 'housekeeping/discrepancies'), sup.h))).items;
    expect(list.map((x: any) => x.roomNumber)).toEqual(['106']);

    await code(call('POST', u(w, `housekeeping/discrepancies/${skip.id}/resolve`), A.h, { note: 'Guest out for the day' }), 403, 'PERMISSION_DENIED');
    await code(call('POST', u(w, `housekeeping/discrepancies/${skip.id}/resolve`), sup.h, { note: 'x' }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', u(w, `housekeeping/discrepancies/${skip.id}/resolve`), sup.h, { note: 'Called the guest: out for the day, luggage in the room' }));
    await code(call('POST', u(w, `housekeeping/discrepancies/${skip.id}/resolve`), sup.h, { note: 'Again' }), 409, 'NOT_OPEN');
    expect((await ok(call('GET', u(w, 'housekeeping/discrepancies'), sup.h))).items).toEqual([]);
    expect((await ok(call('GET', u(w, 'housekeeping/board'), sup.h))).summary.discrepancies).toBe(0);
    const audit = await adminDb.selectFrom('audit_log').select('action').where('property_id', '=', w.pid).where('action', 'like', 'housekeeping.discrepancy%').execute();
    expect(audit.map((x) => x.action).sort()).toEqual(['housekeeping.discrepancy', 'housekeeping.discrepancy', 'housekeeping.discrepancy', 'housekeeping.discrepancy_resolve']);
  });
});
