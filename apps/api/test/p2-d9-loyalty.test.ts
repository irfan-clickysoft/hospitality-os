import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { checkDigit, isMemberNumber, memberNumber } from '../src/loyalty/loyalty.js';
import { p1Kit } from './p1-kit.js';

// Phase 2 D9 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): one loyalty programme for the business, switched off until the owner
// switches it on; members with numbers, joined at the desk or on the booking page; tiers with benefits; a points history that is only added to;
// members recognised at every branch; and merges that keep one membership.
const K = p1Kit('d9loy');
const { call, ok, code, hotel, staff, guest, book } = K;
type W = Awaited<ReturnType<typeof hotel>>;

describe('loyalty programme', () => {
  let a: W; let b: W;
  let deskA: Record<string, string>; let deskB: Record<string, string>; let gmA: Record<string, string>;
  beforeAll(async () => {
    await K.setup(); a = await hotel(); b = await hotel();
    deskA = await staff(a, 'front_desk_agent'); deskB = await staff(b, 'front_desk_agent'); gmA = await staff(a, 'general_manager');
  });
  afterAll(() => K.teardown());
  const O = () => K.k.O; const OM = () => K.k.OM;
  const programme = () => ok(call('GET', '/v1/loyalty', deskA));
  const join = (w: W, h: Record<string, string>, guestId: string) => call('POST', `/v1/properties/${w.pid}/loyalty/members`, h, { guestId });
  const settings = (over: Record<string, unknown> = {}) => ({ name: 'Sunset Rewards', nameUr: 'سن سیٹ انعامات', active: false, numberPrefix: 'sb', guestPageJoin: false, terms: 'Points have no cash value.', ...over });

  it('member numbers carry a check digit', () => {
    expect(memberNumber('SB', 1)).toBe(`SB000001${checkDigit('000001')}`);
    expect(isMemberNumber(memberNumber('SB', 4321))).toBe(true);
    const n = memberNumber('SB', 4321); const wrong = `${n.slice(0, -1)}${(Number(n.slice(-1)) + 1) % 10}`;
    expect(isMemberNumber(wrong)).toBe(false);
  });

  it('is off until the owner sets it up and switches it on; only someone over every branch may', async () => {
    expect(await programme()).toMatchObject({ programme: null, tiers: [], members: { active: 0, closed: 0 } });
    const g = await guest();
    await code(join(a, deskA, g), 409, 'PROGRAMME_OFF');
    await code(call('PUT', '/v1/loyalty', deskA, settings()), 403, 'PERMISSION_DENIED');
    await code(call('PUT', '/v1/loyalty', gmA, settings()), 403, 'PERMISSION_DENIED');           // a branch's manager: the programme is the business's
    const set = await ok(call('PUT', '/v1/loyalty', O(), settings()));
    expect(set.programme).toMatchObject({ name: 'Sunset Rewards', active: false, numberPrefix: 'SB', guestPageJoin: false, version: 1 });
    expect(set.tiers.map((t: { code: string; rank: number }) => [t.code, t.rank])).toEqual([['MEMBER', 1], ['SILVER', 2], ['GOLD', 3]]);   // ready to rename

    const gold = set.tiers.find((t: { code: string }) => t.code === 'GOLD');
    const edited = await ok(call('PATCH', `/v1/loyalty/tiers/${gold.id}`, O(), { benefits: [{ en: 'Late check-out until 2 pm', ur: 'دوپہر 2 بجے تک چیک آؤٹ' }, { en: 'Welcome drink' }], version: gold.version }));
    expect(edited.benefits).toEqual([{ en: 'Late check-out until 2 pm', ur: 'دوپہر 2 بجے تک چیک آؤٹ' }, { en: 'Welcome drink', ur: null }]);
    await code(call('POST', '/v1/loyalty/tiers', O(), { name: 'Bronze', rank: 2 }), 409, 'RANK_TAKEN');
    await code(call('POST', '/v1/loyalty/tiers', O(), { name: 'Gold', rank: 5 }), 409, 'TIER_EXISTS');
    await code(call('POST', '/v1/loyalty/tiers', O(), { name: 'Platinum', rank: 4, benefits: Array.from({ length: 9 }, (_, i) => ({ en: `Benefit ${i}` })) }), 400, 'VALIDATION_FAILED');
    const plat = await ok(call('POST', '/v1/loyalty/tiers', O(), { name: 'Platinum', nameUr: 'پلاٹینم', rank: 4, benefits: [{ en: 'Airport pick-up' }] }), 201);
    expect(plat).toMatchObject({ code: 'PLATINUM', rank: 4, active: true });

    const on = await ok(call('PUT', '/v1/loyalty', O(), settings({ active: true, version: 1 })));
    expect(on.programme).toMatchObject({ active: true, version: 2 });
    await code(call('PUT', '/v1/loyalty', O(), settings({ active: true, version: 1 })), 409, 'VERSION_CONFLICT');
  });

  it('the desk enrols a guest at its branch; the member is known by number at every branch', async () => {
    const g = await guest({ fullName: 'Hamza Loyal' });
    const m = await ok(join(a, deskA, g), 201);
    expect(m).toMatchObject({ guestId: g, status: 'ACTIVE', points: 0, joinedVia: 'DESK', tier: { code: 'MEMBER', rank: 1 } });
    expect(m.memberNo).toMatch(/^SB[0-9]{7}$/); expect(isMemberNumber(m.memberNo)).toBe(true);
    await code(join(b, deskB, g), 409, 'ALREADY_MEMBER');
    await code(join(b, deskA, await guest()), 403, 'PERMISSION_DENIED');                         // the desk enrols at its own branch

    const card = await ok(call('GET', `/v1/guests/${g}/loyalty`, deskB));                       // the other branch's desk
    expect(card).toMatchObject({ programme: { name: 'Sunset Rewards', active: true }, member: { memberNo: m.memberNo, tier: { code: 'MEMBER' } } });
    const found = await ok(call('GET', `/v1/guests/search?q=${m.memberNo.toLowerCase()}`, deskB));
    expect(found.items.map((x: { id: string }) => x.id)).toContain(g);
    const list = await ok(call('GET', `/v1/loyalty/members?q=${m.memberNo}`, deskB));
    expect(list.items).toHaveLength(1); expect(list.items[0]).toMatchObject({ guestName: 'Hamza Loyal', points: 0, tier: { name: 'Member' } });
  });

  it('points move only by lines added to the history, by someone allowed, with a reason, never below zero', async () => {
    const g = await guest(); const m = await ok(join(a, deskA, g), 201);
    const pts = (n: number, h = OM(), note = 'Welcome points') => call('POST', `/v1/loyalty/members/${m.id}/points`, h, { points: n, note });
    await code(pts(500, deskA), 403, 'MFA_REQUIRED');                                            // a sensitive permission: second factor first
    await code(pts(500, O()), 403, 'MFA_REQUIRED');
    await code(pts(500, OM(), 'x'), 400, 'VALIDATION_FAILED');
    expect((await ok(pts(500), 201)).points).toBe(500);
    await code(pts(-600), 409, 'POINTS_BELOW_ZERO');
    expect((await ok(pts(-200, OM(), 'Given by mistake'), 201)).points).toBe(300);
    const h = await ok(call('GET', `/v1/loyalty/members/${m.id}`, deskB));
    expect(h.points.map((x: { kind: string; points: number; balance: number; note: string }) => [x.kind, x.points, x.balance, x.note])).toEqual([['ADJUST', -200, 300, 'Given by mistake'], ['ADJUST', 500, 500, 'Welcome points']]);
    expect(h.tiers).toHaveLength(1); expect(h.tiers[0]).toMatchObject({ source: 'JOINED', from: null, to: { name: 'Member' } });
    // the app may only read and add to the history: no line is ever changed or removed
    const may = await sql<{ p: string; ok: boolean }>`SELECT p, has_table_privilege('hos_app', 'loyalty_points', p) AS ok FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p`.execute(K.adminDb);
    expect(may.rows).toEqual([{ p: 'SELECT', ok: true }, { p: 'INSERT', ok: true }, { p: 'UPDATE', ok: false }, { p: 'DELETE', ok: false }]);
  });

  it('a manager moves a member to another tier or closes the membership, with a reason; tiers in use stay', async () => {
    const g = await guest(); const m = await ok(join(a, deskA, g), 201);
    const t = (await programme()).tiers as Array<{ id: string; code: string; version: number }>;
    const gold = t.find((x) => x.code === 'GOLD')!; const member = t.find((x) => x.code === 'MEMBER')!;
    await code(call('PATCH', `/v1/loyalty/members/${m.id}`, deskA, { tierId: gold.id, reason: 'Regular guest', version: m.version }), 403, 'PERMISSION_DENIED');
    const up = await ok(call('PATCH', `/v1/loyalty/members/${m.id}`, O(), { tierId: gold.id, reason: 'Regular guest', version: m.version }));
    expect(up).toMatchObject({ tier: { code: 'GOLD', benefits: [{ en: 'Late check-out until 2 pm' }, { en: 'Welcome drink' }] } });
    expect((await ok(call('GET', `/v1/loyalty/members/${m.id}`, deskA))).tiers[0]).toMatchObject({ source: 'BY_HAND', reason: 'Regular guest', from: { name: 'Member' }, to: { name: 'Gold' } });
    const goldNow = (await programme()).tiers.find((x: { code: string }) => x.code === 'GOLD');
    await code(call('PATCH', `/v1/loyalty/tiers/${gold.id}`, O(), { active: false, version: goldNow.version }), 409, 'TIER_IN_USE');
    await code(call('PATCH', `/v1/loyalty/tiers/${member.id}`, O(), { rank: 6, version: member.version }), 409, 'ENTRY_TIER_NEEDED');

    const closed = await ok(call('PATCH', `/v1/loyalty/members/${m.id}`, O(), { status: 'CLOSED', reason: 'Asked to leave the programme', version: up.version }));
    expect(closed).toMatchObject({ status: 'CLOSED', closedReason: 'Asked to leave the programme' });
    await code(join(a, deskA, g), 409, 'MEMBERSHIP_CLOSED');
    await code(call('PATCH', `/v1/loyalty/members/${m.id}`, O(), { status: 'ACTIVE', reason: 'Back', version: up.version }), 409, 'VERSION_CONFLICT');
    expect((await ok(call('PATCH', `/v1/loyalty/members/${m.id}`, O(), { status: 'ACTIVE', reason: 'Asked to come back', version: closed.version }))).status).toBe('ACTIVE');
  });

  it('the booking page shows the membership, and offers joining only where the business says so', async () => {
    const page = async (r: { id: string }) => { const tk = (await ok(call('GET', `/v1/properties/${a.pid}/reservations/${r.id}/guest-link`, O()))).token as string; return { tk, get: () => ok(call('GET', `/v1/guest/booking/${tk}`, {})) }; };
    const memberG = await guest(); const m = await ok(join(a, deskA, memberG), 201);
    const mine = await page(await book(a, { guestId: memberG }));
    expect((await mine.get()).loyalty).toMatchObject({ name: 'Sunset Rewards', member: { memberNo: m.memberNo, tier: { name: 'Member' }, points: 0 }, canJoin: false });

    const other = await page(await book(a));
    expect((await other.get()).loyalty).toBeNull();                                              // joining is not offered there yet
    await code(call('POST', `/v1/guest/booking/${other.tk}/loyalty/join`, {}, { acceptTerms: true }), 409, 'JOIN_NOT_OFFERED');
    const p = (await programme()).programme;
    await ok(call('PUT', '/v1/loyalty', O(), settings({ active: true, guestPageJoin: true, version: p.version })));
    expect((await other.get()).loyalty).toMatchObject({ member: null, canJoin: true, terms: 'Points have no cash value.' });
    await code(call('POST', `/v1/guest/booking/${other.tk}/loyalty/join`, {}, {}), 400, 'VALIDATION_FAILED');   // the terms must be accepted
    const joined = await ok(call('POST', `/v1/guest/booking/${other.tk}/loyalty/join`, {}, { acceptTerms: true }));
    expect(joined).toMatchObject({ member: { tier: { name: 'Member' }, points: 0 }, canJoin: false });
    await code(call('POST', `/v1/guest/booking/${other.tk}/loyalty/join`, {}, { acceptTerms: true }), 409, 'ALREADY_MEMBER');
    const row = await K.adminDb.selectFrom('loyalty_member').selectAll().where('member_no', '=', joined.member.memberNo).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ joined_via: 'GUEST_PAGE', joined_by: null, joined_property_id: a.pid });
  });

  it('a merge keeps one membership: the points move across and the better tier stays', async () => {
    const t = (await programme()).tiers as Array<{ id: string; code: string }>;
    const silver = t.find((x) => x.code === 'SILVER')!;
    const keep = await guest({ fullName: 'Sara Merge' }); const gone = await guest({ fullName: 'Sara Merge' });
    const mk = await ok(join(a, deskA, keep), 201); const mg = await ok(join(b, deskB, gone), 201);
    await ok(call('POST', `/v1/loyalty/members/${mk.id}/points`, OM(), { points: 100, note: 'Opening points' }), 201);
    await ok(call('POST', `/v1/loyalty/members/${mg.id}/points`, OM(), { points: 250, note: 'Opening points' }), 201);
    await ok(call('PATCH', `/v1/loyalty/members/${mg.id}`, O(), { tierId: silver.id, reason: 'Corporate guest', version: mg.version }));
    const req = await ok(call('POST', '/v1/guest-merges', deskA, { keepId: keep, mergeId: gone, reason: 'Same person, two profiles' }), 201);
    await ok(call('POST', `/v1/guest-merges/${req.id}/approve`, O(), {}));      // the two profiles have records at both branches: the approver may merge guests at each
    const card = await ok(call('GET', `/v1/guests/${keep}/loyalty`, deskA));
    expect(card.member).toMatchObject({ memberNo: mk.memberNo, points: 350, tier: { code: 'SILVER' }, status: 'ACTIVE' });
    const old = await ok(call('GET', `/v1/loyalty/members/${mg.id}`, deskA));
    expect(old.member).toMatchObject({ status: 'CLOSED', points: 0, closedReason: `Merged into ${mk.memberNo}` });
    expect(old.points[0]).toMatchObject({ kind: 'MERGE', points: -250, otherMember: mk.memberNo });

    const k2 = await guest({ fullName: 'Ali Merge' }); const g2 = await guest({ fullName: 'Ali Merge' });
    const only = await ok(join(a, deskA, g2), 201);                                                   // only the profile merged away is a member
    const r2 = await ok(call('POST', '/v1/guest-merges', deskA, { keepId: k2, mergeId: g2, reason: 'Same person, two profiles' }), 201);
    await ok(call('POST', `/v1/guest-merges/${r2.id}/approve`, O(), {}));
    expect((await ok(call('GET', `/v1/guests/${k2}/loyalty`, deskA))).member).toMatchObject({ id: only.id, memberNo: only.memberNo, status: 'ACTIVE' });
  });

  it('switched off, nobody joins and the booking page shows nothing', async () => {
    const memberG = await guest(); await ok(join(a, deskA, memberG), 201);
    const r = await book(a, { guestId: memberG });
    const tk = (await ok(call('GET', `/v1/properties/${a.pid}/reservations/${r.id}/guest-link`, O()))).token as string;
    const p = (await programme()).programme;
    await ok(call('PUT', '/v1/loyalty', O(), settings({ active: false, guestPageJoin: true, version: p.version })));
    await code(join(a, deskA, await guest()), 409, 'PROGRAMME_OFF');
    expect((await ok(call('GET', `/v1/guest/booking/${tk}`, {}))).loyalty).toBeNull();
    const audit = await K.adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', K.k.T.tenantId).where('action', 'like', 'loyalty.%').execute();
    expect(new Set(audit.map((x) => x.action))).toEqual(new Set(['loyalty.programme.create', 'loyalty.programme.switch_on', 'loyalty.programme.switch_off', 'loyalty.programme.update', 'loyalty.tier.add', 'loyalty.tier.update', 'loyalty.member.join', 'loyalty.points.adjust', 'loyalty.member.change']));
  });
});
