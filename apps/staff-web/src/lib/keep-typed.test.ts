import { describe, expect, it } from 'vitest';
import { keepTyped } from './keep-typed.js';

describe('a record that arrives again while its form is open', () => {
  const was = { name: 'Naan', price: '100.00', days: [1, 2, 3], special: true };
  it('fills every field the person has not touched', () => {
    expect(keepTyped({ ...was }, was, { name: 'Garlic naan', price: '110.00', days: [1, 2], special: false })).toEqual({ name: 'Garlic naan', price: '110.00', days: [1, 2], special: false });
  });
  it('keeps what the person typed, even where the server changed the same field', () => {
    expect(keepTyped({ ...was, price: '120' }, was, { ...was, price: '100.00', name: 'Garlic naan' })).toEqual({ name: 'Garlic naan', price: '120', days: [1, 2, 3], special: true });
    expect(keepTyped({ ...was, price: '120' }, was, { ...was, price: '110.00' }).price).toBe('120');
  });
  it('compares lists by what is in them, and keeps a changed list whole', () => {
    expect(keepTyped({ ...was, days: [1, 2, 3] }, was, { ...was, days: [5] }).days).toEqual([5]);
    expect(keepTyped({ ...was, days: [1, 2, 3, 4] }, was, { ...was, days: [5] }).days).toEqual([1, 2, 3, 4]);
  });
  it('after a Save, takes the server’s own form of what was saved', () => {
    const sent = { ...was, price: '120' };
    expect(keepTyped(sent, sent, { ...was, price: '120.00' }).price).toBe('120.00');
  });
});
