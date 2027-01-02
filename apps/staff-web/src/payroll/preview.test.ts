import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

// The forms of payroll and of lost and found show a picture from a blob: address before it is sent. The development server has no
// Content-Security-Policy, so only the live web server's config can say whether the browser will show it.
it('lets the staff app show a picture that is not sent yet', () => {
  const config = readFileSync(new URL('../../../../deploy/Caddyfile', import.meta.url), 'utf8');
  const staff = /header @notbook \{[^}]*?Content-Security-Policy "([^"]*)"/.exec(config)?.[1];
  expect(staff).toMatch(/img-src [^;]*\bblob:/);
});
