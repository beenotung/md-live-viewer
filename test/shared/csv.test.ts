import { strict as assert } from 'node:assert'
import test from 'node:test'
import {
  CSV_MAX_COLUMNS,
  CSV_MAX_ROWS,
  buildCsvTable,
  csvSeparatorForPath,
  csvTruncationNote,
  isCsvPath,
  padCsvRows,
  parseCsv,
} from '../../src/shared/csv.ts'

test('recognises .csv and .tsv paths', () => {
  assert.equal(isCsvPath('people.csv'), true)
  assert.equal(isCsvPath('dir/people.TSV'), true)
  assert.equal(isCsvPath('notes.md'), false)
  assert.equal(isCsvPath('csv'), false)
})

test('sniffs comma, tab and semicolon separators', () => {
  assert.equal(csvSeparatorForPath('data.csv', 'a,b\n1,2'), ',')
  assert.equal(csvSeparatorForPath('data.csv', 'a\tb\n1\t2'), '\t')
  assert.equal(csvSeparatorForPath('data.csv', 'a;b\n1;2'), ';')
  assert.equal(csvSeparatorForPath('data.csv', 'a;b\tc'), '\t')
  assert.equal(csvSeparatorForPath('data.tsv', 'a,b\n1,2'), '\t')
  assert.equal(csvSeparatorForPath('data.csv', 'plain'), ',')
})

test('parses quoted commas, newlines and escaped quotes', () => {
  let rows = parseCsv(
    'name,note\n"Smith, Jane","said ""hi""\nnext line"',
  )
  assert.deepEqual(rows, [
    ['name', 'note'],
    ['Smith, Jane', 'said "hi"\nnext line'],
  ])
})

test('parses tab-delimited rows and CRLF line endings', () => {
  assert.deepEqual(parseCsv('a\tb\r\n1\t2\r\n', '\t'), [
    ['a', 'b'],
    ['1', '2'],
  ])
})

test('strips a leading BOM and handles empty input', () => {
  assert.deepEqual(parseCsv('\uFEFFname,age\nAda,36'), [
    ['name', 'age'],
    ['Ada', '36'],
  ])
  assert.deepEqual(parseCsv(''), [])
  assert.deepEqual(parseCsv('   \n'), [])
  assert.deepEqual(buildCsvTable([]), {
    header: null,
    rows: [],
    columns: 0,
    totalRows: 0,
    totalColumns: 0,
    truncatedRows: false,
    truncatedColumns: false,
  })
})

test('header toggle moves the first row between thead and tbody', () => {
  let rows = parseCsv('name,age\nAda,36\nBob,40')

  let withHeader = buildCsvTable(rows, { hasHeader: true })
  assert.deepEqual(withHeader.header, ['name', 'age'])
  assert.deepEqual(withHeader.rows, [
    ['Ada', '36'],
    ['Bob', '40'],
  ])
  assert.equal(withHeader.totalRows, 2)

  let withoutHeader = buildCsvTable(rows, { hasHeader: false })
  assert.equal(withoutHeader.header, null)
  assert.deepEqual(withoutHeader.rows, [
    ['name', 'age'],
    ['Ada', '36'],
    ['Bob', '40'],
  ])
  assert.equal(withoutHeader.totalRows, 3)
})

test('caps data rows at 1000 and columns at 200 while reporting totals', () => {
  let rows: string[][] = [['h']]
  for (let index = 0; index < 1500; index++) rows.push([String(index)])

  let table = buildCsvTable(rows)
  assert.equal(table.header?.length, 1)
  assert.equal(table.rows.length, CSV_MAX_ROWS)
  assert.equal(table.totalRows, 1500)
  assert.equal(table.truncatedRows, true)
  assert.equal(table.truncatedColumns, false)
  assert.equal(
    csvTruncationNote(table),
    'Showing the first 1000 of 1500 rows — Download for the full file',
  )

  let wide = [
    Array.from({ length: 250 }, (_, index) => `h${index}`),
    Array.from({ length: 250 }, (_, index) => `v${index}`),
  ]
  let wideTable = buildCsvTable(wide)
  assert.equal(wideTable.columns, CSV_MAX_COLUMNS)
  assert.equal(wideTable.header?.length, CSV_MAX_COLUMNS)
  assert.equal(wideTable.rows[0].length, CSV_MAX_COLUMNS)
  assert.equal(wideTable.totalColumns, 250)
  assert.equal(wideTable.truncatedColumns, true)
  assert.equal(
    csvTruncationNote(wideTable),
    'Showing the first 200 of 250 columns — Download for the full file',
  )
})

test('pads ragged rows to the widest row and pads the header too', () => {
  let table = buildCsvTable([
    ['a', 'b'],
    ['1'],
    ['x', 'y', 'z', 'w'],
  ])
  assert.deepEqual(table.header, ['a', 'b', '', ''])
  assert.deepEqual(table.rows, [
    ['1', '', '', ''],
    ['x', 'y', 'z', 'w'],
  ])
  assert.equal(table.totalColumns, 4)
})

test('padCsvRows truncates and pads to exactly the requested width', () => {
  assert.deepEqual(padCsvRows([['a'], ['a', 'b', 'c']], 2), [
    ['a', ''],
    ['a', 'b'],
  ])
})
