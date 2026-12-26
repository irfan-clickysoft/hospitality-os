import { describe, expect, it } from 'vitest';
import { inUrdu, lineOf } from './own-words.js';
import { readSheet, urduSheet } from './urdu-sheet.js';

describe('translating the hotel\'s texts all at once', () => {
  const lines = [{ code: 'a1b2c3', text: 'Quiet hours' }, { code: '0f0f0f', text: 'No pets' }];
  it('sends each line out with its code and finds it again in any order', () => {
    expect(urduSheet(lines, 'Translate.')).toBe('Translate.\n\n[a1b2c3] Quiet hours\n[0f0f0f] No pets');
    const back = readSheet('یہ رہا ترجمہ:\n\n[0f0f0f] پالتو جانور منع ہیں\n\u200f[A1B2C3] - خاموشی کے اوقات\n', new Set(lines.map((x) => x.code)));
    expect([...back.found]).toEqual([['0f0f0f', 'پالتو جانور منع ہیں'], ['a1b2c3', 'خاموشی کے اوقات']]); expect([back.unknown, back.notUrdu]).toEqual([0, 0]);
  });
  it('leaves out codes that are not on the page and English pasted back as it was', () => {
    const back = readSheet('[ffffff] کچھ اور\n[a1b2c3] Quiet hours\nno code here', new Set(lines.map((x) => x.code)));
    expect(back.found.size).toBe(0); expect([back.unknown, back.notUrdu]).toEqual([1, 1]);
  });
});

describe('a hotel text in Urdu', () => {
  it('goes line by line, keeps numbers and dashes, and leaves what has no Urdu as it was written', () => {
    expect(lineOf(' 2.  Quiet   hours ')).toBe('Quiet hours'); expect(lineOf('10% of the bill')).toBe('10% of the bill'); expect(lineOf('A quiet room')).toBe('A quiet room');
    expect(inUrdu('1. Quiet hours\n- No pets\n\nBring your ID', { 'Quiet hours': 'خاموشی کے اوقات', 'No pets': 'پالتو جانور منع ہیں' })).toBe('1. خاموشی کے اوقات\n- پالتو جانور منع ہیں\n\nBring your ID');
    expect(inUrdu('constructor', {})).toBe('constructor');
  });
});
