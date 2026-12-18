/**
 * The Stay360 logo for server-rendered documents (registration card and the like), drawn as inline SVG so it prints sharp and passes the documents'
 * content security policy (no external images, no fonts). Same artwork as the staff app's logo (apps/staff-web/src/ui/Logo.tsx), without the tagline.
 * The two words are stretched to fixed widths so they sit right whatever sans-serif font the printer's browser has, and are filled with solid colours:
 * some PDF viewers draw gradient-filled text as a solid block.
 */
export function stay360LogoSvg(height = 34, ink = '#1d2a30'): string {
  const g = 's360g';
  const font = 'font-family="Inter, \'Segoe UI\', Roboto, Arial, sans-serif" font-weight="800"';
  return `<svg class="logo" height="${height}" viewBox="0 0 1040 200" role="img" aria-label="Stay360" xmlns="http://www.w3.org/2000/svg">`
    + `<defs><linearGradient id="${g}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#19c4ff"/><stop offset="1" stop-color="#1769e0"/></linearGradient></defs>`
    + `<g transform="translate(0 6) scale(.93)" fill="${ink}"><path d="M8 124 L186 10 L304 84 L274 92 L186 44 L56 124 Z"/>`
    + '<rect x="170" y="86" width="21" height="21" rx="2"/><rect x="196" y="86" width="21" height="21" rx="2"/><rect x="170" y="112" width="21" height="21" rx="2"/><rect x="196" y="112" width="21" height="21" rx="2"/>'
    + `<path d="M6 150 C 58 122, 128 138, 190 156 C 228 166, 262 160, 296 138 C 270 178, 222 192, 170 180 C 112 168, 60 150, 6 164 Z" fill="url(#${g})"/>`
    + `<path d="M6 176 C 56 152, 120 168, 178 190 C 214 200, 250 196, 280 180 C 258 216, 212 222, 164 210 C 110 198, 58 182, 6 192 Z" fill="url(#${g})" opacity=".85"/></g>`
    + `<text x="300" y="178" font-size="168" ${font} fill="${ink}" textLength="336" lengthAdjust="spacingAndGlyphs">Stay</text>`
    + `<text x="654" y="178" font-size="168" ${font} fill="#1580e6" textLength="300" lengthAdjust="spacingAndGlyphs">360</text>`
    + `<circle cx="1002" cy="62" r="13" fill="none" stroke="#1580e6" stroke-width="9"/></svg>`;
}
