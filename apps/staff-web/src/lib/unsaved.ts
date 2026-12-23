/** What is typed somewhere on the screen and still waits for its Save, with the question to ask before it is left behind. */
const waiting = new Map<symbol, string>();
export const holdUnsaved = (ask: string): (() => void) => { const k = Symbol(); waiting.set(k, ask); return () => { waiting.delete(k); }; };
/** True when nothing typed would be lost, or the person agrees to lose it. */
export const mayLeave = (): boolean => { const [ask] = waiting.values(); return ask === undefined || window.confirm(ask); };
