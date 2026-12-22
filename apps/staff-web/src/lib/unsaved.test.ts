import { afterEach, describe, expect, it, vi } from 'vitest';
import { holdUnsaved, mayLeave } from './unsaved.js';

afterEach(() => vi.unstubAllGlobals());
describe('leaving something typed but not saved', () => {
  it('asks only while something waits, and goes by the answer', () => {
    const confirm = vi.fn(() => false); vi.stubGlobal('window', { confirm });
    expect(mayLeave()).toBe(true); expect(confirm).not.toHaveBeenCalled();
    const a = holdUnsaved('Leave?'); const b = holdUnsaved('Leave?');
    expect(mayLeave()).toBe(false); expect(confirm).toHaveBeenCalledTimes(1);         // one question, however many parts wait
    a(); confirm.mockReturnValue(true); expect(mayLeave()).toBe(true); expect(confirm).toHaveBeenCalledTimes(2);
    b(); expect(mayLeave()).toBe(true); expect(confirm).toHaveBeenCalledTimes(2);
  });
});
