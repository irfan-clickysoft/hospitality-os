import { describe, expect, it } from 'vitest';
import { rulesFromText, signed, SIGNS, splitRule } from './house-rules.js';

const sign = (line: string) => { const s = signed(splitRule(line)); return `${s.no ? 'no ' : ''}${s.sign}`; };
describe('house rules', () => {
  it('take their sign from the words', () => {
    expect(sign('No smoking in rooms.')).toBe('no smoke'); expect(sign('Pets: not allowed anywhere in the building.')).toBe('no paw'); expect(sign('Alcohol and drugs are strictly prohibited.')).toBe('no bottle');
    expect(sign('Original CNIC or passport is required at check-in')).toBe('id'); expect(sign('Check-out is at 12 noon.')).toBe('clock'); expect(sign('Quiet hours are from 11 PM to 7 AM.')).toBe('moon'); expect(sign('Smile')).toBe('info');
  });
  it('do not take a limit or a disclaimer for a ban', () => {
    expect(sign('Visitors are not allowed after 10 PM')).toBe('people'); expect(sign('The hotel is not responsible for valuables left in the room')).toBe('safe'); expect(sign('No-show bookings are charged one night')).not.toMatch(/^no /); expect(sign('No outside guests without registration')).not.toMatch(/^no /);
  });
  it('keep what somebody chose, and ignore a sign that is not there', () => {
    expect(signed({ sign: 'heart', no: true, title: 'No smoking', text: '' })).toMatchObject({ sign: 'heart', no: true }); expect(signed({ sign: null, no: false, title: 'No smoking', text: '' }).no).toBe(false); expect(signed({ sign: 'nothing', no: null, title: 'No pets', text: '' }).sign).toBe('paw');
    expect(new Set(SIGNS).size).toBe(SIGNS.length);
  });
  it('split a line into its title and details, and not at "Rs." or a time', () => {
    expect(splitRule('Smoking: not in the rooms')).toMatchObject({ title: 'Smoking', text: 'not in the rooms' }); expect(splitRule('No pets. They are not allowed inside.')).toMatchObject({ title: 'No pets', text: 'They are not allowed inside.' });
    expect(splitRule('A fine of Rs. 5,000 applies')).toMatchObject({ title: 'A fine of Rs. 5,000 applies', text: '' }); expect(splitRule('Gate closes at 11:30 PM sharp')).toMatchObject({ title: 'Gate closes at 11:30 PM sharp', text: '' });
    const long = `${'word '.repeat(40)}end`; expect(splitRule(long)).toMatchObject({ title: '', text: long });
  });
  it('read fifteen numbered rules with titles as fifteen, with everything under them', () => {
    const raw = Array.from({ length: 15 }, (_, k) => `${k + 1}. Rule name ${k + 1}\nWhat it says ${k + 1}.\n- first\n- second`).join('\n\n'); const r = rulesFromText(raw);
    expect(r).toHaveLength(15); expect(r[14]).toMatchObject({ title: 'Rule name 15', text: 'What it says 15.\nfirst\nsecond' });
    expect(rulesFromText('No smoking in rooms.\nVisitors until 10 pm.')).toHaveLength(2); expect(rulesFromText('- One\n• Two\n* Three')).toHaveLength(3); expect(rulesFromText('1. No smoking.\nA fine applies.\n2. No pets.')).toMatchObject([{ title: 'No smoking.', text: 'A fine applies.' }, { title: 'No pets.' }]); expect(rulesFromText(' \n')).toEqual([]);
  });
});
