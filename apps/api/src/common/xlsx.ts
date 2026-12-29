import { crc32, deflateRawSync } from 'node:zlib';

/**
 * A small Excel workbook. Used where a CSV would do harm: Excel reads a long account number in a CSV as a number, drops its first zeros and rounds its last digits.
 * Text is always stored as text, so nothing typed by a person can run as a formula, and an amount is a real number that can be added up.
 */
export type XlsxCell = string | number | null | { amount: string };
export interface Sheet { name: string; widths: number[]; header: string[]; rows: XlsxCell[][]; total?: XlsxCell[] }

// eslint-disable-next-line no-control-regex
const esc = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const col = (i: number): string => (i < 26 ? '' : col(Math.floor(i / 26) - 1)) + String.fromCharCode(65 + (i % 26));
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', PKG = 'http://schemas.openxmlformats.org/package/2006';
// styles: 0 plain number, 1 text, 2 amount, 3 bold text, 4 bold amount
const STYLES = `${XML}<styleSheet xmlns="${NS}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/><xf numFmtId="4" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function sheetXml(s: Sheet): string {
  const cell = (v: XlsxCell, r: number, c: number, bold: boolean) => {
    if (v === null || v === '') return ''; const at = `${col(c)}${r}`;
    if (typeof v === 'number') return `<c r="${at}"><v>${v}</v></c>`;
    if (typeof v === 'object') { if (!/^-?\d+(\.\d+)?$/.test(v.amount)) throw new Error('not an amount'); return `<c r="${at}" s="${bold ? 4 : 2}"><v>${v.amount}</v></c>`; }
    return `<c r="${at}" s="${bold ? 3 : 1}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
  };
  const rows: Array<[XlsxCell[], boolean]> = [[s.header, true], ...s.rows.map((r): [XlsxCell[], boolean] => [r, false]), ...(s.total ? [[s.total, true] as [XlsxCell[], boolean]] : [])];
  return `${XML}<worksheet xmlns="${NS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${rows.map(([r, bold], i) => `<row r="${i + 1}">${r.map((v, c) => cell(v, i + 1, c, bold)).join('')}</row>`).join('')}</sheetData></worksheet>`;
}

function zip(files: Array<[string, string]>): Buffer {
  const parts: Buffer[] = [], dir: Buffer[] = []; let at = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text, 'utf8'), body = deflateRawSync(raw), n = Buffer.from(name, 'ascii'); const meta = Buffer.alloc(26);     // the part both headers share
    meta.writeUInt16LE(20, 0); meta.writeUInt16LE(8, 4); meta.writeUInt16LE(0x21, 8); meta.writeUInt32LE(crc32(raw), 10); meta.writeUInt32LE(body.length, 14); meta.writeUInt32LE(raw.length, 18); meta.writeUInt16LE(n.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), meta, n, body]); const tail = Buffer.alloc(14); tail.writeUInt32LE(at, 10);
    dir.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), meta, tail, n])); parts.push(local); at += local.length;
  }
  const d = Buffer.concat(dir); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(d.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, end]);
}

export function toXlsx(sheets: Sheet[]): Buffer {
  const name = (s: string) => esc(s.replace(/[[\]:*?/\\]/g, ' ').slice(0, 31));
  return zip([
    ['[Content_Types].xml', `${XML}<Types xmlns="${PKG}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `${XML}<Relationships xmlns="${PKG}/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${XML}<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets>${sheets.map((s, i) => `<sheet name="${name(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${XML}<Relationships xmlns="${PKG}/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', STYLES],
    ...sheets.map((s, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(s)]),
  ]);
}
