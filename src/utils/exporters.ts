import * as XLSX from 'xlsx';

export interface ExportColumn<T> {
  header: string;
  accessor: (row: T) => string | number | boolean | null | undefined;
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Exports structured rows to UTF-8 CSV (with BOM so Excel renders Arabic text cleanly).
 */
export function exportToCsv<T>(
  filename: string,
  rows: T[],
  columns: ExportColumn<T>[]
): void {
  const headerLine = columns.map((c) => escapeCsvCell(c.header)).join(',');
  const dataLines = rows.map((row) =>
    columns.map((c) => escapeCsvCell(c.accessor(row))).join(',')
  );
  const csvContent = '\uFEFF' + [headerLine, ...dataLines].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  triggerBlobDownload(blob, filename.endsWith('.csv') ? filename : `${filename}.csv`);
}

/**
 * Exports structured rows to an authentic Excel (.xlsx) workbook using SheetJS.
 */
export function exportToExcel<T>(
  filename: string,
  sheetName: string,
  rows: T[],
  columns: ExportColumn<T>[]
): void {
  const sheetData = rows.map((row) => {
    const obj: Record<string, string | number | boolean> = {};
    for (const col of columns) {
      const val = col.accessor(row);
      obj[col.header] = val === null || val === undefined ? '' : val;
    }
    return obj;
  });

  const worksheet = XLSX.utils.json_to_sheet(
    sheetData.length > 0
      ? sheetData
      : [Object.fromEntries(columns.map((c) => [c.header, '']))]
  );

  // Auto-size columns reasonably
  worksheet['!cols'] = columns.map((col) => {
    const maxLen = Math.max(
      col.header.length,
      ...rows.slice(0, 100).map((r) => String(col.accessor(r) ?? '').length)
    );
    return { wch: Math.min(Math.max(maxLen + 3, 12), 42) };
  });

  const workbook = XLSX.utils.book_new();
  const safeSheetName = sheetName.replace(/[\\/?*[\]:]/g, '').slice(0, 31) || 'Report';
  XLSX.utils.book_append_sheet(workbook, worksheet, safeSheetName);

  const wbArray = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([wbArray], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  triggerBlobDownload(blob, filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`);
}
