// Printed reports (Phase 2 D7, 26.07): the small rules ui/Printable.tsx and print.css follow.

/** A text as a CSS string, for the page's own margin: quotes and backslashes escaped, line breaks flattened, nothing that could end the style element. */
export const cssText = (s: string): string => `"${s.replace(/[\\"]/g, (c) => `\\${c}`).replace(/[\n\r\f]+/g, ' ').replace(/</g, '\\3c ')}"`;
/** The branch's colour, if it is a colour: anything else falls back to the receipts' default. */
export const brandColor = (c: string | null | undefined): string => (c && /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(c) ? c : '#1d4e5f');
/** A table of more than six columns prints across the page (A4 landscape); a narrower one, down it. */
export const wideTable = (columns: number): boolean => columns > 6;
