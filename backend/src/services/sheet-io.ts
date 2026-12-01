/** Reading uploaded CSV/Excel sheets and writing small sample sheets (CSV and .xlsx) for bulk imports. */
import JSZip from 'jszip';
import { parse } from 'csv-parse/sync';
import readXlsxFile from 'read-excel-file/node';
import { BadRequest } from '../core/errors.js';

const text = (cell: unknown) => (cell instanceof Date ? cell.toISOString().slice(0, 10) : String(cell ?? '').trim());

/** Rows of trimmed text cells, blank rows dropped. Excel dates become YYYY-MM-DD. */
export async function readTable(file: { originalname: string; buffer: Buffer }, maxRows: number): Promise<string[][]> {
  const isExcel = /\.xlsx$/i.test(file.originalname) || (file.buffer[0] === 0x50 && file.buffer[1] === 0x4b);
  let table: string[][];
  try {
    if (isExcel) table = (await readXlsxFile(file.buffer)).map((row) => row.map(text));
    else {
      const source = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
      table = (parse(source, { bom: true, skip_empty_lines: true, relax_column_count: true, to: maxRows + 2 }) as string[][]).map((row) => row.map(text));
    }
  } catch {
    throw BadRequest('VALIDATION_FAILED', 'Upload a CSV (UTF-8) or Excel (.xlsx) file with a header row.');
  }
  return table.filter((row) => row.some(Boolean));
}

/** Header names normalised for matching ("Daily_Limit*" → "daily limit"). */
export const headerKey = (s: string) => s.toLowerCase().replace(/[_*:]/g, ' ').replace(/\s+/g, ' ').trim();

export function columnFinder(header: string[], aliases: Record<string, string[]>) {
  const keys = header.map(headerKey);
  return Object.fromEntries(Object.entries(aliases).map(([field, names]) => [field, keys.findIndex((k) => names.includes(k))])) as Record<string, number>;
}

const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
export const toCsv = (rows: string[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\n') + '\n';

const xml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const colName = (i: number) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

/** A one-sheet .xlsx with text cells and a bold header row. */
export async function toXlsx(sheetName: string, rows: string[][]): Promise<Buffer> {
  const sheetRows = rows.map((row, r) => `<row r="${r + 1}">${row.map((v, c) =>
    `<c r="${colName(c)}${r + 1}" t="inlineStr"${r === 0 ? ' s="1"' : ''}><is><t>${xml(v)}</t></is></c>`).join('')}</row>`).join('');
  const widths = rows[0].map((_, c) => Math.min(60, Math.max(12, ...rows.map((row) => (row[c] ?? '').length + 2))));
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  zip.file('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${sheetRows}</sheetData></worksheet>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export type SheetFormat = 'csv' | 'xlsx';
export async function sampleFile(name: string, sheetName: string, rows: string[][], format: SheetFormat) {
  return format === 'xlsx'
    ? { filename: `${name}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: await toXlsx(sheetName, rows) }
    : { filename: `${name}.csv`, contentType: 'text/csv; charset=utf-8', body: toCsv(rows) };
}
