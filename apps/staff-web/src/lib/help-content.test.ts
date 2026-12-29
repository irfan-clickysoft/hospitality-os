import { describe, expect, it } from 'vitest';
import { SECTIONS } from '../shell/sections.js';
import { FAQ, START, TOPICS, type L } from './help-content.js';
import { helpTopicFor } from '../pages/Help.js';

const words = (x: L) => x.en.trim().length >= 2 && x.ur.trim().length >= 2;
/** A guide that points at a screen that does not exist would send someone to a dead end. */
const exists = (path: string) => {
  const [p = '', q = ''] = path.split('?'); const section = p.split('/').filter(Boolean)[0];
  if (['today', 'inbox', 'feedback', 'help', 'guests'].includes(section ?? '')) return true;
  const s = SECTIONS.find((x) => x.id === section); if (!s) return false;
  const tab = new URLSearchParams(q).get('tab'); return !tab || !!s.tabs?.some((t) => t.id === tab);
};

describe('help guides', () => {
  it('are written in English and Urdu, and every link goes to a real screen', () => {
    for (const s of START) { expect(words(s.title) && words(s.text), s.id).toBe(true); expect(exists(s.path), `${s.id} -> ${s.path}`).toBe(true); }
    for (const t of TOPICS) { expect(words(t.title) && words(t.what) && t.steps.length > 0 && t.steps.every(words), t.id).toBe(true); expect(exists(t.path), `${t.id} -> ${t.path}`).toBe(true); }
    for (const f of FAQ) expect(words(f.q) && words(f.a)).toBe(true);
  });
  it('have a unique id each, and every kind of worker has steps to start with', () => {
    expect(new Set(TOPICS.map((t) => t.id)).size).toBe(TOPICS.length); expect(new Set(START.map((s) => s.id)).size).toBe(START.length);
    for (const p of ['manager', 'frontdesk', 'housekeeping', 'maintenance', 'accounts', 'staff'] as const) expect(START.filter((s) => s.personas.includes(p)).length, p).toBeGreaterThanOrEqual(3);
  });
  it('find the right guide for the screen a person is on', () => {
    const ids = new Set(TOPICS.map((t) => t.id));
    for (const [sec, tab] of [['reservations', 'callbacks'], ['admin', 'bookingpage'], ['reservations', 'groups'], ['reservations', 'cashier'], ['housekeeping', 'mine'], ['tasks', 'gate'], ['reports', 'nightaudit'], ['admin', 'staff'], ['finance', 'vouchers'], ['calendar', undefined], ['today', undefined]] as const) expect(ids.has(helpTopicFor(sec, tab)), `${sec}/${tab}`).toBe(true);
  });
});
