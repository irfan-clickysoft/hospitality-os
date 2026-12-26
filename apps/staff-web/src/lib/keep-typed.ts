/**
 * A record that arrives again while its form is open (after a Save, a change made elsewhere, the periodic refresh): `was` is what the form last took from the server, `now` is what it shows,
 * `next` is what just arrived. A field the person has left as it was takes the new value; a field they changed keeps what they typed, so a late load never undoes typing.
 */
export function keepTyped<F extends Record<string, unknown>>(now: F, was: F, next: F): F {
  const out = { ...next };
  for (const k of Object.keys(next) as Array<keyof F>) if (!same(now[k], was[k])) out[k] = now[k];
  return out;
}

// the fields are text, numbers, yes/no and short lists of them
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
