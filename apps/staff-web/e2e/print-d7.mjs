// Browser test, Phase 2 D7 slice 3: printed reports. Creek is given a look (a colour, a logo, an address and phone) on Branding. The owner opens the
// four key reports at Creek (the daily manager flash, the day review, the daily revenue summary and the occupancy and revenue forecast) and saves
// each as a PDF the way the print window does. Each PDF is checked: A4, the branch's name, address, phone and logo at the head on a rule of its
// colour, who printed it and when, the report and the page number at every page's foot, none of the screen's menus and buttons, a wide table on
// landscape paper, and white paper even when the screen is dark. Then once in Urdu. At the end Creek's look and the owner's language are put back.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASE, PASSWORD, session, setLang } from './lib.mjs';
const fail = []; const check = (name, cond) => { console.log((cond ? 'PASS ' : 'FAIL ') + name); if (!cond) fail.push(name); };
const out = process.env.SHOTS ?? mkdtempSync(join(tmpdir(), 'prn-'));
const own = await session('owner@sunset.local');
const C = (await own.get('/v1/me/properties')).items.find((p) => p.name.endsWith('Creek'));
const before = await own.get(`/v1/properties/${C.id}`);
const BRAND = [0x7a, 0x2e, 0x8e], LOGO = [0xe0, 0x7a, 0x1f];         // a purple the app never uses, and an orange logo
const restore = async () => {
  const now = await own.get(`/v1/properties/${C.id}`);
  await own.patch(`/v1/properties/${C.id}`, { address: before.address ?? null, phone: before.phone ?? null, landline: before.landline ?? null, brandColor: before.brandColor ?? null, version: now.version });
  if (!before.logoUrl && now.logoUrl) await own.call('DELETE', `/v1/properties/${C.id}/branding/logo`);
  await own.post('/v1/auth/locale', { locale: 'en' });
};
await restore();
const me = (await own.get('/v1/auth/me')).user;

// what a PDF holds: its page count and size, its text, and the colours on its first page (read from a plain PPM picture of it)
const pdfInfo = (f) => { const s = execFileSync('pdfinfo', [f]).toString(); return { pages: Number(/Pages:\s+(\d+)/.exec(s)[1]), size: /Page size:\s+([\d.]+) x ([\d.]+)/.exec(s).slice(1).map(Number) }; };
const pdfText = (f) => execFileSync('pdftotext', ['-layout', f, '-']).toString();
function firstPage(f) {
  execFileSync('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', '-singlefile', f, f.replace(/\.pdf$/, '')]);
  const ppm = readFileSync(f.replace(/\.pdf$/, '.ppm'));
  let i = 0; const word = () => { while (/\s/.test(String.fromCharCode(ppm[i]))) i++; let w = ''; while (!/\s/.test(String.fromCharCode(ppm[i]))) w += String.fromCharCode(ppm[i++]); return w; };
  word(); const w = Number(word()), h = Number(word()); word(); i++;
  const px = (x, y) => { const o = i + (y * w + x) * 3; return [ppm[o], ppm[o + 1], ppm[o + 2]]; };
  const near = (c, t) => Math.abs(c[0] - t[0]) + Math.abs(c[1] - t[1]) + Math.abs(c[2] - t[2]) < 60;
  let brand = 0, logo = 0, dark = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = px(x, y); if (near(c, BRAND)) brand++; if (near(c, LOGO)) logo++; if (c[0] + c[1] + c[2] < 90) dark++; }
  return { brand, logo, darkShare: dark / (w * h), corner: px(4, 4) };
}

const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  // Creek's look: colour, address and phone on the branch; the logo through Branding, as a manager adds it
  await own.patch(`/v1/properties/${C.id}`, { address: '14 Print Lane, Clifton', phone: '+92 21 3586 0000', landline: '021 3586 0001', brandColor: '#7a2e8e', version: (await own.get(`/v1/properties/${C.id}`)).version });
  const pic = await (await browser.newContext({ viewport: { width: 160, height: 60 } })).newPage();
  await pic.setContent('<body style="margin:0"><div style="width:160px;height:60px;background:#e07a1f"></div></body>');
  const png = await pic.screenshot({ type: 'png' });

  const ctx = await browser.newContext({ viewport: { width: 1366, height: 1000 }, colorScheme: 'dark' }); const page = await ctx.newPage(); page.setDefaultTimeout(15_000);
  page.on('pageerror', (e) => { console.log('PAGEERROR', e.message); fail.push(`pageerror ${e.message}`); });
  await page.goto(BASE);
  await page.getByLabel(/Company code/).fill('sunset'); await page.getByLabel(/^Email/).fill('owner@sunset.local'); await page.getByLabel(/^Password/).fill(PASSWORD); await page.locator('form button.primary').click();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  await page.evaluate((id) => localStorage.setItem('hos.property', id), C.id); await page.reload();
  await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();
  await page.evaluate((id) => { window.location.hash = `/admin?tab=properties&p=${id}`; }, C.id);
  await page.getByRole('button', { name: 'Add logo' }).waitFor();
  await page.locator('input[type=file][accept="image/jpeg,image/png,image/webp"]:not([multiple])').setInputFiles({ name: 'creek.png', mimeType: 'image/png', buffer: png });
  await page.getByRole('button', { name: 'Replace logo' }).waitFor();
  check('the logo is added on Branding', !!(await own.get(`/v1/properties/${C.id}`)).logoUrl);
  await page.reload(); await page.getByRole('navigation', { name: /Main navigation/ }).first().waitFor();

  const reports = [
    { id: 'flash', hash: '/reports/center?r=flash', name: 'Daily manager flash' },
    { id: 'day', hash: '/reports?tab=day', name: 'Day review' },
    { id: 'revenue-summary', hash: '/reports/center?r=revenue-summary', name: 'Daily revenue summary' },
    { id: 'forecast', hash: '/reports/center?r=forecast', name: 'Occupancy and revenue forecast' },
  ];
  for (const r of reports) {
    await page.evaluate((h) => { window.location.hash = h; }, r.hash);
    const button = page.getByRole('button', { name: 'Print or save as PDF' });
    await button.waitFor();
    await page.locator(r.id === 'day' ? '.kpis' : '.ins-table').first().waitFor();
    await page.waitForLoadState('networkidle');
    check(`${r.name}: the screen offers "Print or save as PDF"`, await button.isVisible());
    const f = `${out}/d7-print-${r.id}.pdf`;
    await page.pdf({ path: f, preferCSSPageSize: true });
    const info = pdfInfo(f); const text = pdfText(f); const look = firstPage(f);
    const cols = r.id === 'day' ? 0 : (await own.get(`/v1/properties/${C.id}/insights/${r.id}`)).columns.filter((c) => !c.hidden).length;
    const landscape = info.size[0] > info.size[1];
    check(`${r.name}: A4 paper, ${cols > 6 ? 'landscape for its ' + cols + ' columns' : 'portrait'}`, Math.round(Math.min(...info.size)) === 595 && Math.round(Math.max(...info.size)) === 842 && landscape === cols > 6);
    check(`${r.name}: the branch's name, address and phone at the head`, text.includes('Sunset BnB Creek') && text.includes('14 Print Lane, Clifton') && text.includes('+92 21 3586 0000 / 021 3586 0001'));
    check(`${r.name}: who printed it and when`, new RegExp(`Printed .*\\d{4}.* by ${me.fullName}`).test(text.replace(/\s+/g, ' ')));
    const feet = [...text.matchAll(/(\d+) ?\/ ?(\d+)/g)].filter((m) => Number(m[2]) === info.pages).map((m) => Number(m[1]));
    check(`${r.name}: every one of its ${info.pages} page(s) is numbered "n / ${info.pages}" and names the branch and report at its foot`, info.pages >= 1 && Array.from({ length: info.pages }, (_, i) => i + 1).every((n) => feet.includes(n))
      && text.split('\f').filter((p) => p.trim()).every((p) => p.replace(/\s+/g, ' ').includes(`Sunset BnB Creek · ${r.id === 'day' ? 'Day review' : r.name}`)));
    check(`${r.name}: the report itself is there`, text.includes(r.name));
    check(`${r.name}: none of the screen's menus, search or buttons`, !['Print or save as PDF', 'Ctrl K', 'Download CSV', 'Copy link', 'All reports', 'Revenue Protect', 'Administration'].some((s) => text.includes(s)));
    check(`${r.name}: the logo and the branch's colour are printed`, look.logo > 200 && look.brand > 50);
    check(`${r.name}: white paper although the screen is dark`, look.corner.every((v) => v > 245) && look.darkShare < 0.1);
  }
  // a long table: its headings again at the top of the next page
  const fc = pdfText(`${out}/d7-print-forecast.pdf`).split('\f').filter((p) => p.trim());
  if (fc.length > 1) check('the forecast\'s column headings repeat at the top of each page', fc.every((p) => /Stay date|Date/.test(p)));

  // in Urdu the head reads right to left in Urdu, the numbers stay as they are
  await setLang(page, 'ur');
  await page.evaluate((h) => { window.location.hash = h; }, '/reports/center?r=flash');
  await page.getByRole('button', { name: 'پرنٹ کریں یا PDF میں محفوظ کریں' }).waitFor().catch(async (e) => { await page.screenshot({ path: `${out}/d7-print-ur-stuck.png` }); throw e; }); await page.locator('.ins-table').first().waitFor(); await page.waitForLoadState('networkidle');
  await page.pdf({ path: `${out}/d7-print-flash-ur.pdf`, preferCSSPageSize: true });
  const ut = pdfText(`${out}/d7-print-flash-ur.pdf`); const ui = pdfInfo(`${out}/d7-print-flash-ur.pdf`);
  check('in Urdu: the head and page numbers are there and the screen\'s buttons are not', ut.includes('Sunset BnB Creek') && new RegExp(`1 ?/ ?${ui.pages}`).test(ut) && !ut.includes('Ctrl K'));
  if (process.env.SHOTS) firstPage(`${out}/d7-print-flash-ur.pdf`);
  check('pages render without errors', !fail.some((f) => f.startsWith('pageerror')));
} finally {
  await browser.close(); await restore();
}
const after = await own.get(`/v1/properties/${C.id}`);
check("Creek's look is as it was before the test", (after.brandColor ?? null) === (before.brandColor ?? null) && (after.address ?? null) === (before.address ?? null) && (!!after.logoUrl) === (!!before.logoUrl));
console.log(fail.length ? `FAILED ${fail.length}` : 'ALL PASSED'); console.log(`PDFs in ${out}`);
process.exit(fail.length ? 1 : 0);
