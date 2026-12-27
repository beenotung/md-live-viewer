// The package has no exports map; `.js` is explicit so Node's ESM resolver
// works under `node --test` as well as esbuild (which bundles only csv.js).
import { from_csv } from '@beenotung/tslib/csv.js'

export const CSV_MAX_ROWS = 1000
export const CSV_MAX_COLUMNS = 200
export const CSV_TABLE_MAX_BYTES = 5 * 1024 * 1024

function pathExtension(filePath: string): string {
  let slash = filePath.lastIndexOf('/')
  let dot = filePath.lastIndexOf('.')
  return dot > slash ? filePath.slice(dot + 1).toLowerCase() : ''
}

export function isCsvPath(filePath: string): boolean {
  let ext = pathExtension(filePath)
  return ext === 'csv' || ext === 'tsv'
}

/** `.tsv` is always tab-delimited; `.csv` sniffs the first line when it has no comma. */
export function csvSeparatorForPath(filePath: string, text: string): string {
  if (pathExtension(filePath) === 'tsv') return '\t'
  let lineEnd = text.indexOf('\n')
  let firstLine = lineEnd === -1 ? text : text.slice(0, lineEnd)
  if (firstLine.includes(',')) return ','
  if (firstLine.includes('\t')) return '\t'
  if (firstLine.includes(';')) return ';'
  return ','
}

export function parseCsv(text: string, separator = ','): string[][] {
  // from_csv trims the whole input (dropping BOM and outer whitespace) and only
  // opens a quoted field when the quote is the field's first character.
  return from_csv(text, separator)
}

/** Trim/truncate every row to `columns` cells, padding short rows with ''. */
export function padCsvRows(rows: string[][], columns: number): string[][] {
  return rows.map(row => {
    let padded = row.slice(0, columns)
    while (padded.length < columns) padded.push('')
    return padded
  })
}

export type CsvTable = {
  header: string[] | null
  rows: string[][]
  columns: number
  totalRows: number
  totalColumns: number
  truncatedRows: boolean
  truncatedColumns: boolean
}

export function buildCsvTable(
  rows: string[][],
  options: {
    hasHeader?: boolean
    maxRows?: number
    maxColumns?: number
  } = {},
): CsvTable {
  let hasHeader = options.hasHeader ?? true
  let maxRows = options.maxRows ?? CSV_MAX_ROWS
  let maxColumns = options.maxColumns ?? CSV_MAX_COLUMNS

  let totalColumns = 0
  for (let row of rows) {
    if (row.length > totalColumns) totalColumns = row.length
  }
  let columns = Math.min(totalColumns, maxColumns)
  let truncatedColumns = totalColumns > maxColumns

  let headerRow = hasHeader ? rows[0] : undefined
  let dataRows = hasHeader ? rows.slice(1) : rows
  let totalRows = dataRows.length
  let truncatedRows = totalRows > maxRows

  let header = headerRow ? padCsvRows([headerRow], columns)[0] : null
  let tableRows = padCsvRows(dataRows.slice(0, maxRows), columns)

  return {
    header,
    rows: tableRows,
    columns,
    totalRows,
    totalColumns,
    truncatedRows,
    truncatedColumns,
  }
}

export function csvTruncationNote(table: CsvTable): string {
  let parts: string[] = []
  if (table.truncatedRows) {
    parts.push(`the first ${table.rows.length} of ${table.totalRows} rows`)
  }
  if (table.truncatedColumns) {
    parts.push(`the first ${table.columns} of ${table.totalColumns} columns`)
  }
  if (parts.length === 0) return ''
  return `Showing ${parts.join(' and ')} — Download for the full file`
}
