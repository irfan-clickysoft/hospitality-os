// Makes the PNG app icons from apps/staff-web/public/icon.svg, for "Add to Home Screen" and installing the app:
//   apple-touch-icon.png  180  iPhone / iPad. Square with no transparency: iOS rounds the corners itself and fills see-through parts with black.
//   icon-192.png, icon-512.png  Android and desktop ("any"): the logo as drawn, rounded corners included.
//   icon-maskable-512.png  Android adaptive icons ("maskable"): background to the edges, the picture shrunk into the middle 80% safe zone.
// Run again after changing icon.svg:  node scripts/make-app-icons.mjs   (uses the browser that Playwright drives)
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { chromium } = createRequire(import.meta.url)('playwright');
const pub = join(dirname(fileURLToPath(import.meta.url)), '..', 'apps', 'staff-web', 'public');
const svg = readFileSync(join(pub, 'icon.svg'), 'utf8');

// The background is the first <rect> (rounded); the picture is everything after it.
const bg = svg.match(/<rect width="96" height="96"[^>]*\/>/);
if (!bg) throw new Error('icon.svg: expected the 96×96 background <rect> first');
const [head, art] = svg.split(bg[0]);
const square = (scale) => `${head}<rect width="96" height="96" fill="url(#b)"/><g transform="translate(48 48) scale(${scale}) translate(-48 -48)">${art.replace('</svg>', '')}</g></svg>`;

const icons = [
  { file: 'apple-touch-icon.png', size: 180, svg: square(0.9) },
  { file: 'icon-192.png', size: 192, svg },
  { file: 'icon-512.png', size: 512, svg },
  { file: 'icon-maskable-512.png', size: 512, svg: square(0.72) },
];

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const i of icons) {
  await page.setViewportSize({ width: i.size, height: i.size });
  const sized = i.svg.replace('<svg ', `<svg width="${i.size}" height="${i.size}" `);
  await page.setContent(`<!doctype html><html><body style="margin:0;background:transparent">${sized}</body></html>`);
  await page.locator('svg').screenshot({ path: join(pub, i.file), omitBackground: true });
  console.log(`${i.file} ${i.size}×${i.size}`);
}
await browser.close();
