import * as XLSX from 'xlsx';
import { exportToExcelFile } from './excelExportHelper';

export interface ParsedImportRow {
  rowNumber: number;
  customerName: string;
  customerPhone: string;
  dailyInstallment: number;
  itemName: string;
  totalPrice: number;
  paidAmount: number;
  remainingBalance: number;
  status: 'active' | 'completed';
  isValid: boolean;
  errorReason?: string;
  hasExcessWarning?: boolean;
}

export interface ParsedImportFileResult {
  fileName: string;
  rawRows: string[][];
  detectedHasHeader: boolean;
  sheetName?: string;
}

const HEADER_KEYWORDS = [
  'الاسم',
  'اسم',
  'اسم الزبون',
  'الزبون',
  'name',
  'customer',
  'الرقم',
  'رقم',
  'الهاتف',
  'رقم الهاتف',
  'موبايل',
  'تلفون',
  'phone',
  'mobile',
  'القسط',
  'قسط',
  'القسط اليومي',
  'installment',
  'نوع المادة',
  'نوع الماده',
  'المادة',
  'الماده',
  'الصنف',
  'السلعة',
  'item',
  'product',
  'سعر البيع',
  'السعر',
  'المبلغ',
  'price',
  'total',
  'الواصل',
  'الوصل',
  'المدفوع',
  'دفعة',
  'دفعه',
  'paid',
];

/**
 * Convert Arabic-Indic & Persian digits to ASCII 0-9 and strip invisible directional marks.
 */
export function normalizeDigitsAndText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  let s = String(raw);
  // Remove BOM and bidi control characters
  s = s.replace(/[\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '');
  // Convert Arabic-Indic (٠-٩)
  s = s.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  // Convert Extended Arabic-Indic / Persian (۰-۹)
  s = s.replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
  return s.trim();
}

/**
 * Parse numeric cell safely (handles commas, spaces, Arabic thousands separators, currency labels).
 */
export function parseNumberCell(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
  }
  const normalized = normalizeDigitsAndText(raw);
  if (!normalized) return 0;

  // Strip commas, Arabic thousands separator, spaces, and common currency suffixes
  const cleaned = normalized
    .replace(/[,٬\s_]/g, '')
    .replace(/(د\.ع|دع|دينار|iqd|\$)/gi, '')
    .trim();

  if (!cleaned) return 0;
  // Extract first valid numeric token
  const match = cleaned.match(/-?\d+(?:\.\d+)?/);
  if (!match) return 0;
  const num = Number(match[0]);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.round(num));
}

/**
 * Normalize phone cell cleanly and restore leading 0 if Excel stripped it from a 10-digit Iraqi mobile (7xxxxxxxxx).
 */
export function normalizePhoneCell(raw: unknown): string {
  const normalized = normalizeDigitsAndText(raw);
  if (!normalized) return '';
  const digitsOnly = normalized.replace(/[^\d+]/g, '');
  if (/^7[3-9]\d{8}$/.test(digitsOnly)) {
    return `0${digitsOnly}`;
  }
  return normalized;
}

/**
 * Detect whether row 0 is a header row.
 */
export function isLikelyHeaderRow(cells: string[]): boolean {
  const firstSix = cells.slice(0, 6).map((c) => normalizeDigitsAndText(c).toLowerCase());
  if (firstSix.every((c) => !c)) return false;

  let keywordMatches = 0;
  for (const cell of firstSix) {
    if (!cell) continue;
    const cleaned = cell.replace(/[:\-_]/g, ' ').trim();
    if (HEADER_KEYWORDS.some((kw) => cleaned === kw || cleaned.includes(kw))) {
      keywordMatches++;
    }
  }
  if (keywordMatches >= 2) return true;

  // Also detect if numeric columns (installment col 2, price col 4) contain text headers with no digits
  const c2 = firstSix[2] || '';
  const c4 = firstSix[4] || '';
  const hasDigits = (val: string) => /\d/.test(val);
  if (c2 && !hasDigits(c2) && c4 && !hasDigits(c4)) {
    return true;
  }
  return false;
}

/**
 * Robust RFC-4180 style CSV parser supporting comma, semicolon, or tab delimiters and quoted fields.
 */
function parseCsvTextToRows(csvText: string): string[][] {
  const cleanText = csvText.replace(/^\uFEFF/, '');
  const firstLine = cleanText.split(/\r?\n/).find((line) => line.trim().length > 0) || '';

  // Auto-detect delimiter from first non-empty line (outside quotes)
  let commaCount = 0;
  let semiCount = 0;
  let tabCount = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commaCount++;
      else if (ch === ';') semiCount++;
      else if (ch === '\t') tabCount++;
    }
  }
  const delimiter = tabCount > commaCount && tabCount >= semiCount ? '\t' : semiCount > commaCount ? ';' : ',';

  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  inQuotes = false;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    const next = cleanText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        currentCell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        currentCell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        currentRow.push(currentCell);
        currentCell = '';
      } else if (ch === '\r' && next === '\n') {
        currentRow.push(currentCell);
        if (currentRow.some((c) => c.trim() !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentCell = '';
        i++;
      } else if (ch === '\n' || ch === '\r') {
        currentRow.push(currentCell);
        if (currentRow.some((c) => c.trim() !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentCell = '';
      } else {
        currentCell += ch;
      }
    }
  }

  if (currentCell !== '' || currentRow.length > 0) {
    currentRow.push(currentCell);
    if (currentRow.some((c) => c.trim() !== '')) {
      rows.push(currentRow);
    }
  }

  return rows;
}

/**
 * Decode CSV bytes cleanly (UTF-8 first, then Windows-1256 fallback for legacy Arabic Excel CSVs).
 */
function decodeCsvBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1256').decode(bytes);
    } catch {
      return new TextDecoder('utf-8').decode(bytes);
    }
  }
}

/**
 * Read and parse an uploaded .xlsx, .xls, or .csv file into normalized raw string rows.
 */
export async function parseExcelOrCsvFile(file: File): Promise<ParsedImportFileResult> {
  const fileName = file.name || 'import';
  const lowerName = fileName.toLowerCase();
  const buffer = await file.arrayBuffer();

  let rawRows: string[][] = [];
  let sheetName: string | undefined;

  if (lowerName.endsWith('.csv') || file.type === 'text/csv' || file.type === 'application/csv') {
    const csvText = decodeCsvBuffer(buffer);
    rawRows = parseCsvTextToRows(csvText);
  } else {
    const workbook = XLSX.read(new Uint8Array(buffer), {
      type: 'array',
      raw: false,
      cellText: true,
    });
    sheetName = workbook.SheetNames?.[0];
    if (sheetName) {
      const worksheet = workbook.Sheets[sheetName];
      const aoa = XLSX.utils.sheet_to_json<any[]>(worksheet, {
        header: 1,
        defval: '',
        raw: false,
        blankrows: false,
      });
      rawRows = aoa
        .map((r) => (Array.isArray(r) ? r.map((cell) => normalizeDigitsAndText(cell)) : []))
        .filter((r) => r.slice(0, 6).some((c) => c !== ''));
    }
  }

  // Normalize cells across all rows
  const cleanedRows = rawRows
    .map((r) => [
      normalizeDigitsAndText(r[0]),
      normalizeDigitsAndText(r[1]),
      normalizeDigitsAndText(r[2]),
      normalizeDigitsAndText(r[3]),
      normalizeDigitsAndText(r[4]),
      normalizeDigitsAndText(r[5]),
    ])
    .filter((r) => r.some((cell) => cell !== ''));

  const detectedHasHeader = cleanedRows.length > 0 ? isLikelyHeaderRow(cleanedRows[0]) : false;

  return {
    fileName,
    rawRows: cleanedRows,
    detectedHasHeader,
    sheetName,
  };
}

/**
 * Map raw rows to validated customer contracts with auto-calculated remaining balance.
 * Exact column order:
 *   Col 1 (0): الاسم (customerName)
 *   Col 2 (1): الرقم (customerPhone)
 *   Col 3 (2): القسط (dailyInstallment)
 *   Col 4 (3): نوع المادة (itemName)
 *   Col 5 (4): سعر البيع (totalPrice)
 *   Col 6 (5): الواصل (paidAmount -> recorded as first payment today)
 */
export function mapRawRowsToImportPreview(
  rawRows: string[][],
  skipFirstRow: boolean
): ParsedImportRow[] {
  const startIndex = skipFirstRow ? 1 : 0;
  const result: ParsedImportRow[] = [];

  for (let i = startIndex; i < rawRows.length; i++) {
    const row = rawRows[i] || [];
    const col0 = normalizeDigitsAndText(row[0]);
    const col1 = normalizePhoneCell(row[1]);
    const col2 = parseNumberCell(row[2]);
    const col3 = normalizeDigitsAndText(row[3]);
    const col4 = parseNumberCell(row[4]);
    const col5 = parseNumberCell(row[5]);

    // Skip totally empty rows
    if (!col0 && !col1 && !col3 && col2 === 0 && col4 === 0 && col5 === 0) {
      continue;
    }

    const remainingBalance = Math.max(0, col4 - col5);
    const status: 'active' | 'completed' = remainingBalance === 0 && col4 > 0 ? 'completed' : 'active';
    const isValid = col0.length > 0;

    result.push({
      rowNumber: i + 1,
      customerName: col0,
      customerPhone: col1,
      dailyInstallment: col2,
      itemName: col3,
      totalPrice: col4,
      paidAmount: col5,
      remainingBalance,
      status,
      isValid,
      errorReason: !isValid ? 'اسم الزبون مفقود' : undefined,
      hasExcessWarning: col4 > 0 && col5 > col4,
    });
  }

  return result;
}

/**
 * Download ready-to-use Excel or CSV template matching the exact 6 columns.
 */
export async function downloadImportTemplate(format: 'xlsx' | 'csv'): Promise<void> {
  const headers = ['الاسم', 'الرقم', 'القسط', 'نوع المادة', 'سعر البيع', 'الواصل'];
  const sampleRows = [
    ['أحمد علي محمد', '07701234567', 5000, 'هاتف سامسونج A55', 450000, 50000],
    ['سارة كريم حسن', '07809876543', 10000, 'ثلاجة منزلية', 600000, 100000],
  ];

  if (format === 'xlsx') {
    await exportToExcelFile({
      filename: 'نموذج_استيراد_الزبائن.xlsx',
      title: 'نموذج استيراد الزبائن والمبيعات',
      sheets: [
        {
          sheetName: 'الزبائن',
          headers,
          rows: sampleRows,
          colWidths: [24, 16, 12, 22, 14, 14],
        },
      ],
    });
    return;
  }

  const csvLines = [headers, ...sampleRows]
    .map((row) =>
      row
        .map((cell) => {
          const str = String(cell ?? '');
          return /[,"\n;]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
        })
        .join(',')
    )
    .join('\r\n');

  const blob = new Blob(['\uFEFF' + csvLines], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'نموذج_استيراد_الزبائن.csv';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  setTimeout(() => {
    try {
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
    } catch {}
  }, 1500);
}
