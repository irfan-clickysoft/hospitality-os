import { describe, expect, it } from 'vitest';
import { readTerms } from './terms.js';

const said = (raw: string) => readTerms(raw).flatMap((b) => (b.kind === 'points' ? b.items.map((x) => `${x.mark ?? '-'} ${x.text}`) : [`${b.kind === 'heading' && b.mark ? `${b.mark} ` : ''}${b.text}`]));

describe('a hotel\'s terms on the guest page', () => {
  it('reads numbered titles, their text and dashes', () => {
    expect(readTerms('1. Identity\nEvery adult shows a CNIC.\n\n2. Damage\nCharged to the guest.\n- Key card: PKR 1,000\n- Smoking: PKR 10,000')).toEqual([
      { kind: 'heading', mark: '1.', text: 'Identity' }, { kind: 'text', text: 'Every adult shows a CNIC.' }, { kind: 'heading', mark: '2.', text: 'Damage' }, { kind: 'text', text: 'Charged to the guest.' },
      { kind: 'points', items: [{ mark: null, text: 'Key card: PKR 1,000' }, { mark: null, text: 'Smoking: PKR 10,000' }] }]);
  });
  it('reads a plain numbered list as one list, with the hotel\'s own numbers', () => {
    expect(readTerms('1) No smoking.\n2) No pets.\n4) No parties.')).toEqual([{ kind: 'points', items: [{ mark: '1)', text: 'No smoking.' }, { mark: '2)', text: 'No pets.' }, { mark: '4)', text: 'No parties.' }] }]);
  });
  it('does not take a sentence that begins with a number for a point', () => {
    expect(readTerms('2 guests may share a room.\n24 hours notice is needed.')).toEqual([{ kind: 'text', text: '2 guests may share a room.' }, { kind: 'text', text: '24 hours notice is needed.' }]);
  });
  it('drops no word, whatever is typed', () => {
    const raw = 'Payment:\nCash or card\n1. One\n2. Two\n- three\n۱۔ شناختی کارڈ لازمی ہے۔\nA. Visitors until 10 PM.\nThank you';
    expect(said(raw)).toEqual(raw.split('\n'));
    expect(readTerms('  \n ')).toEqual([]);
  });
});
