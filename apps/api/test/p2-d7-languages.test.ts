import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D7 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): Arabic, and a default language for each branch. Staff can work in Arabic; each branch
// has a default language its guest page opens in, and the guest app opens in it when every branch has the same one.
const K = p1Kit('d7lang');
const { call, ok, code, hotel, u, staff, book } = K;
beforeAll(K.setup); afterAll(K.teardown);

describe('languages', () => {
  it('keeps a default language per branch, used by the guest page, and lets staff work in Arabic', async () => {
    const O = K.k.O;
    const w = await hotel(), w2 = await hotel();
    const prop = async (x: typeof w) => ok(call('GET', `/v1/properties/${x.pid}`, O));
    expect((await prop(w)).defaultLocale).toBe('en');

    // the branch's default language: Arabic; a language the system does not have is refused
    const p = await prop(w);
    expect((await call('PATCH', `/v1/properties/${w.pid}`, O, { defaultLocale: 'fr', version: p.version })).statusCode).toBe(400);
    expect((await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { defaultLocale: 'ar', version: p.version }))).defaultLocale).toBe('ar');
    const mine = (await ok(call('GET', '/v1/me/properties', O))).items as Array<{ id: string; defaultLocale: string }>;
    expect(mine.find((x) => x.id === w.pid)?.defaultLocale).toBe('ar');
    expect(mine.find((x) => x.id === w2.pid)?.defaultLocale).toBe('en');
    // only someone who manages the branch's set-up changes it
    const fd = await staff(w, 'front_desk_agent');
    await code(call('PATCH', `/v1/properties/${w.pid}`, fd, { defaultLocale: 'ur', version: (await prop(w)).version }), 403, 'PERMISSION_DENIED');

    // the guest page opens in the branch's language
    const r = await book(w);
    const token = (await ok(call('GET', `${u(w, `reservations/${r.id}/guest-link`)}`, O))).token as string;
    expect((await ok(call('GET', `/v1/guest/booking/${token}`, {}))).property.locale).toBe('ar');
    const r2 = await book(w2);
    const token2 = (await ok(call('GET', `${u(w2, `reservations/${r2.id}/guest-link`)}`, O))).token as string;
    expect((await ok(call('GET', `/v1/guest/booking/${token2}`, {}))).property.locale).toBe('en');

    // the guest app covers every branch: it has the branches' language only when they all share it
    const slug = (await ok(call('GET', '/v1/auth/me', O))).tenant?.code ?? 'd7lang';
    expect((await ok(call('GET', `/v1/guest-app/b/${slug}`, {}))).locale).toBeNull();
    for (const x of (await ok(call('GET', '/v1/me/properties', O))).items as Array<{ id: string }>) {
      const v = (await ok(call('GET', `/v1/properties/${x.id}`, O))).version;
      await ok(call('PATCH', `/v1/properties/${x.id}`, O, { defaultLocale: 'ar', version: v }));
    }
    expect((await ok(call('GET', `/v1/guest-app/b/${slug}`, {}))).locale).toBe('ar');

    // staff: a new person can start in Arabic, and anyone can switch to it
    const made = await ok(call('POST', '/v1/users', K.k.OM, { email: 'arabic.speaker@d7lang.test', fullName: 'Arabic Speaker', locale: 'ar' }), 201);
    const listed = (await ok(call('GET', '/v1/users', K.k.OM))).items.find((x: { id: string }) => x.id === made.id);
    expect(listed.locale).toBe('ar');
    expect((await call('POST', '/v1/users', K.k.OM, { email: 'french@d7lang.test', fullName: 'French Speaker', locale: 'fr' })).statusCode).toBe(400);
    expect((await call('POST', '/v1/auth/locale', fd, { locale: 'ar' })).statusCode).toBe(204);
    expect((await ok(call('GET', '/v1/auth/me', fd))).user.locale).toBe('ar');
    expect((await call('POST', '/v1/auth/locale', fd, { locale: 'de' })).statusCode).toBe(400);
  });
});
