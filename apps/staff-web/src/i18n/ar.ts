import type { Key } from './en.js';
import { arDesk } from './ar-desk.js';
import { arErr } from './ar-err.js';
import { arErr2 } from './ar-err2.js';
import { arErr3 } from './ar-err3.js';
import { arErr4 } from './ar-err4.js';
import { arGuest } from './ar-guest.js';
import { arMore } from './ar-more.js';
import { arNav } from './ar-nav.js';
import { arShell } from './ar-shell.js';
import { arStay } from './ar-stay.js';

// Phase 2 D7 slice 2 (03.16): Arabic, area by area: what every screen shares and the whole menu, the guest's pages, the front desk and housekeeping, and the error
// messages. A text not here shows in English; scripts/export-arabic.ts lists them for a translator and scripts/import-arabic.ts brings the Arabic back.
export const ar: Partial<Record<Key, string>> = { ...arShell, ...arNav, ...arGuest, ...arDesk, ...arStay, ...arErr, ...arErr2, ...arErr3, ...arErr4, ...arMore };
