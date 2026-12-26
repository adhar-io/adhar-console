import { assertEquals } from 'jsr:@std/assert@1'
import { buildXlsx, colName, crc32, sheetName } from './export-xlsx.ts'

Deno.test('column names follow A…Z, AA…', () => {
  assertEquals([0, 25, 26, 27, 701, 702].map(colName), ['A', 'Z', 'AA', 'AB', 'ZZ', 'AAA'])
})

Deno.test('crc32 matches the reference value', () => {
  assertEquals(crc32(new TextEncoder().encode('123456789')), 0xcbf43926)
})

Deno.test('sheet names are cleaned, capped and made unique', () => {
  const taken = new Set<string>()
  assertEquals(sheetName('Velocity: last [8]', taken), 'Velocity  last  8')
  assertEquals(sheetName('velocity  last  8', taken), 'velocity  last  8 2')
  assertEquals(sheetName('x'.repeat(40), taken).length, 31)
})

Deno.test('builds a zip with the workbook parts and typed cells', () => {
  const bytes = buildXlsx([{ name: 'Report', rows: [{ date: '2026-01-02', done: 3, note: 'a & b <c>' }] }])
  assertEquals([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  const text = new TextDecoder().decode(bytes)
  for (const part of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/styles.xml']) assertEquals(text.includes(part), true, part)
  assertEquals(text.includes('<c r="B2"><v>3</v></c>'), true)
  assertEquals(text.includes('a &amp; b &lt;c&gt;'), true)
  // 2026-01-02 as an Excel serial date with the date style.
  assertEquals(text.includes('<c r="A2" s="2"><v>46024</v></c>'), true)
})
