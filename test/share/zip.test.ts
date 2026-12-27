import { strict as assert } from 'node:assert'
import { Readable } from 'node:stream'
import test from 'node:test'
import {
  crc32,
  createCrc32,
  sanitizeZipEntryName,
  zipStream,
} from '../../src/share/zip.ts'
import type { ZipSource } from '../../src/share/zip.ts'

type ParsedEntry = {
  name: string
  flags: number
  versionMadeBy: number
  externalAttrs: number
  method: number
  crc: number
  data: Buffer
  localFlags: number
  localCrc: number
  localCompressedSize: number
  localUncompressedSize: number
  hasDescriptor: boolean
  dosTime: number
  dosDate: number
}

function sourceFrom(name: string, content: Buffer, mtime?: Date): ZipSource {
  return {
    name,
    size: content.length,
    mtime,
    open: () =>
      Readable.from(
        content.length === 0
          ? []
          : content
              .toString('binary')
              .match(/.{1,2}/gs)!
              .map(part => Buffer.from(part, 'binary')),
      ),
  }
}

async function collectZip(sources: ZipSource[]): Promise<Buffer> {
  let chunks: Buffer[] = []
  for await (let chunk of zipStream(sources)) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function parseZip(archive: Buffer): ParsedEntry[] {
  let eocdSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06])
  let eocdOffset = archive.lastIndexOf(eocdSignature)
  assert.ok(eocdOffset >= 0, 'EOCD signature is present')
  let entryCount = archive.readUInt16LE(eocdOffset + 10)
  let centralOffset = archive.readUInt32LE(eocdOffset + 16)
  let entries: ParsedEntry[] = []
  let cursor = centralOffset
  for (let index = 0; index < entryCount; index++) {
    assert.equal(archive.readUInt32LE(cursor), 0x02014b50)
    let versionMadeBy = archive.readUInt16LE(cursor + 4)
    let flags = archive.readUInt16LE(cursor + 8)
    let method = archive.readUInt16LE(cursor + 10)
    let dosTime = archive.readUInt16LE(cursor + 12)
    let dosDate = archive.readUInt16LE(cursor + 14)
    let crc = archive.readUInt32LE(cursor + 16)
    let compressedSize = archive.readUInt32LE(cursor + 20)
    let uncompressedSize = archive.readUInt32LE(cursor + 24)
    let nameLength = archive.readUInt16LE(cursor + 28)
    let extraLength = archive.readUInt16LE(cursor + 30)
    let commentLength = archive.readUInt16LE(cursor + 32)
    let externalAttrs = archive.readUInt32LE(cursor + 38)
    let localOffset = archive.readUInt32LE(cursor + 42)
    let name = archive
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength

    assert.equal(archive.readUInt32LE(localOffset), 0x04034b50)
    let localFlags = archive.readUInt16LE(localOffset + 6)
    let localCrc = archive.readUInt32LE(localOffset + 14)
    let localCompressedSize = archive.readUInt32LE(localOffset + 18)
    let localUncompressedSize = archive.readUInt32LE(localOffset + 22)
    let localNameLength = archive.readUInt16LE(localOffset + 26)
    let localExtraLength = archive.readUInt16LE(localOffset + 28)
    let dataStart = localOffset + 30 + localNameLength + localExtraLength
    let data = archive.subarray(dataStart, dataStart + compressedSize)
    let descriptorOffset = dataStart + compressedSize
    let hasDescriptor =
      archive.readUInt32LE(descriptorOffset) === 0x08074b50 &&
      archive.readUInt32LE(descriptorOffset + 4) === crc &&
      archive.readUInt32LE(descriptorOffset + 8) === compressedSize &&
      archive.readUInt32LE(descriptorOffset + 12) === uncompressedSize
    entries.push({
      name,
      flags,
      versionMadeBy,
      externalAttrs,
      method,
      crc,
      data,
      localFlags,
      localCrc,
      localCompressedSize,
      localUncompressedSize,
      hasDescriptor,
      dosTime,
      dosDate,
    })
  }
  return entries
}

test('crc32 matches the standard check vector, incrementally too', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  assert.equal(crc32(new Uint8Array(0)), 0)
  let incremental = createCrc32()
  incremental.update(Buffer.from('1234'))
  incremental.update(Buffer.from('56789'))
  assert.equal(incremental.digest(), 0xcbf43926)
})

test('zip stream stores text and binary entries with valid headers and descriptors', async () => {
  let text = Buffer.from('# Hello\n\nBody\n')
  let binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0a, 0x0d])
  let archive = await collectZip([
    sourceFrom('index.md', text),
    sourceFrom('pic.png', binary),
  ])

  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    ['index.md', 'pic.png'],
  )
  assert.deepEqual(entries[0].data, text)
  assert.deepEqual(entries[1].data, binary)
  for (let entry of entries) {
    assert.equal(entry.method, 0)
    assert.equal(entry.flags & 0x0008, 0x0008)
    assert.equal(entry.flags & 0x0800, 0x0800)
    assert.equal(entry.localFlags & 0x0008, 0x0008)
    assert.equal(entry.localCrc, 0)
    assert.equal(entry.localCompressedSize, 0)
    assert.equal(entry.localUncompressedSize, 0)
    assert.ok(entry.hasDescriptor)
    assert.equal(entry.crc, crc32(entry.data))
  }
})

test('zip stream clamps pre-1980 and far-future timestamps to the DOS range', async () => {
  let oldDate = new Date(1970, 0, 2, 3, 4, 5)
  let futureDate = new Date(2200, 5, 15, 12, 30, 40)
  let veryFutureDate = new Date(9999, 11, 31, 23, 59, 58)
  let archive = await collectZip([
    sourceFrom('old.txt', Buffer.from('old'), oldDate),
    sourceFrom('future.txt', Buffer.from('future'), futureDate),
    sourceFrom('far.txt', Buffer.from('far'), veryFutureDate),
  ])
  let entries = parseZip(archive)
  let decode = (entry: ParsedEntry) => ({
    year: 1980 + (entry.dosDate >> 9),
    month: (entry.dosDate >> 5) & 0x0f,
    day: entry.dosDate & 0x1f,
    hours: entry.dosTime >> 11,
    minutes: (entry.dosTime >> 5) & 0x3f,
    seconds: (entry.dosTime & 0x1f) * 2,
  })
  assert.deepEqual(decode(entries[0]), {
    year: 1980,
    month: 1,
    day: 2,
    hours: 3,
    minutes: 4,
    seconds: 4,
  })
  assert.deepEqual(decode(entries[1]), {
    year: 2107,
    month: 6,
    day: 15,
    hours: 12,
    minutes: 30,
    seconds: 40,
  })
  assert.deepEqual(decode(entries[2]), {
    year: 2107,
    month: 12,
    day: 31,
    hours: 23,
    minutes: 59,
    seconds: 58,
  })
})

test('a 0-byte zip entry round-trips as an empty file', async () => {
  let archive = await collectZip([sourceFrom('empty.txt', Buffer.alloc(0))])
  let entries = parseZip(archive)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'empty.txt')
  assert.equal(entries[0].data.length, 0)
  assert.equal(entries[0].crc, 0)
  assert.equal(entries[0].localUncompressedSize, 0)
  assert.ok(entries[0].hasDescriptor)
})

test('zip stream of zero entries is a valid empty archive', async () => {
  let archive = await collectZip([])
  assert.equal(archive.length, 22)
  assert.equal(archive.readUInt32LE(0), 0x06054b50)
  assert.deepEqual(parseZip(archive), [])
})

test('zip stream rejects more than 65 535 entries before opening any source', async () => {
  let opened = 0
  let sources = Array.from(
    { length: 65536 },
    (_, index): ZipSource => ({
      name: `${index}.txt`,
      size: 0,
      open: () => {
        opened++
        return Readable.from([])
      },
    }),
  )
  await assert.rejects(async () => {
    for await (let chunk of zipStream(sources)) {
      void chunk
    }
  }, /too many entries/)
  assert.equal(opened, 0)
})

test('zip stream rejects a declared entry size over 4 GB before opening it', async () => {
  let opened = false
  let huge: ZipSource = {
    name: 'huge.bin',
    size: 0x100000000,
    open: () => {
      opened = true
      return Readable.from([])
    },
  }
  await assert.rejects(async () => {
    for await (let chunk of zipStream([huge])) {
      void chunk
    }
  }, /32-bit size limit/)
  assert.equal(opened, false)
})

test('zip stream rejects a combined declared size over 4 GB before opening any source', async () => {
  let opened = 0
  let big = (name: string): ZipSource => ({
    name,
    size: 0x80000000,
    open: () => {
      opened++
      return Readable.from([])
    },
  })
  await assert.rejects(async () => {
    for await (let chunk of zipStream([big('a.bin'), big('b.bin')])) {
      void chunk
    }
  }, /32-bit size limit/)
  assert.equal(opened, 0)
})

test('zip stream destroys a failing member stream and stops before the next entry', async () => {
  let destroyed = false
  let secondOpened = false
  let brokenStream = {
    destroyed: false,
    [Symbol.asyncIterator]() {
      let yielded = false
      return {
        async next(): Promise<IteratorResult<Buffer>> {
          if (!yielded) {
            yielded = true
            return { value: Buffer.from('x'), done: false }
          }
          throw new Error('blob vanished')
        },
      }
    },
    destroy() {
      destroyed = true
      brokenStream.destroyed = true
    },
  }
  let broken: ZipSource = {
    name: 'broken.txt',
    size: 10,
    open: () => brokenStream as unknown as Readable,
  }
  let next: ZipSource = {
    name: 'next.txt',
    size: 1,
    open: () => {
      secondOpened = true
      return Readable.from([Buffer.from('y')])
    },
  }
  await assert.rejects(async () => {
    for await (let chunk of zipStream([broken, next])) {
      void chunk
    }
  }, /blob vanished/)
  assert.equal(destroyed, true)
  assert.equal(secondOpened, false)
})

test('zip stream rejects a source whose bytes do not match its declared size', async () => {
  let mismatched: ZipSource = {
    name: 'short.txt',
    size: 10,
    open: () => Readable.from([Buffer.from('abc')]),
  }
  let chunks: Buffer[] = []
  await assert.rejects(async () => {
    for await (let chunk of zipStream([mismatched])) {
      chunks.push(chunk)
    }
  }, /size mismatch/)
})

test('zip entry names are reduced to a safe basename', () => {
  assert.equal(sanitizeZipEntryName('../../evil.md'), 'evil.md')
  assert.equal(sanitizeZipEntryName('sub/dir/file.md'), 'file.md')
  assert.equal(sanitizeZipEntryName('a\\b.md'), 'b.md')
  assert.equal(sanitizeZipEntryName('/etc/passwd.md'), 'passwd.md')
  assert.equal(sanitizeZipEntryName('nul\0ctrl\x07.md'), 'nulctrl.md')
  assert.equal(sanitizeZipEntryName('..'), '')
  assert.equal(sanitizeZipEntryName('.'), '')
  assert.equal(sanitizeZipEntryName('dir/'), '')
  assert.equal(sanitizeZipEntryName('遊戲.md'), '遊戲.md')
  assert.equal(sanitizeZipEntryName('a b#c%.md'), 'a b#c%.md')
})

test('zip entry names replace Windows-invalid characters with lookalikes and drop controls', () => {
  let lookalikes: [string, string][] = [
    ['<', '⟨'],
    ['>', '⟩'],
    [':', '꞉'],
    ['"', '”'],
    ['|', '∣'],
    ['?', '？'],
    ['*', '＊'],
  ]
  for (let [char, lookalike] of lookalikes) {
    assert.equal(sanitizeZipEntryName(`a${char}b.md`), `a${lookalike}b.md`)
  }
  assert.equal(sanitizeZipEntryName('a<b>.md'), 'a⟨b⟩.md')
  assert.equal(sanitizeZipEntryName('notes: v2.md'), 'notes꞉ v2.md')
  assert.equal(sanitizeZipEntryName('q?"x".md'), 'q？“x”.md')
  assert.equal(
    sanitizeZipEntryName('a<b>c:d"e|f?g*h.md'),
    'a⟨b⟩c꞉d”e∣f？g＊h.md',
  )
  assert.equal(sanitizeZipEntryName('nul\0ctrl\x07.md'), 'nulctrl.md')
  assert.equal(sanitizeZipEntryName('a\x00b\x1fc.md'), 'abc.md')
  assert.equal(sanitizeZipEntryName('a\x7fb.md'), 'ab.md')
})

test('zip entry names pick smart-quote direction from the preceding character', () => {
  assert.equal(sanitizeZipEntryName('"start".md'), '“start”.md')
  assert.equal(sanitizeZipEntryName('say "hi".txt'), 'say “hi”.txt')
  assert.equal(sanitizeZipEntryName('word"x".txt'), 'word”x”.txt')
  assert.equal(sanitizeZipEntryName('("quoted").txt'), '(“quoted”).txt')
  assert.equal(sanitizeZipEntryName('5".txt'), '5”.txt')
})

test('zip entry names trim trailing dots and spaces, and then deduplicate', async () => {
  assert.equal(sanitizeZipEntryName('report.md.'), 'report.md')
  assert.equal(sanitizeZipEntryName('notes . . '), 'notes')
  let archive = await collectZip([
    sourceFrom('report.md', Buffer.from('plain')),
    sourceFrom('report.md.', Buffer.from('dotted')),
    sourceFrom('report.md ', Buffer.from('space')),
    sourceFrom('report.md. ', Buffer.from('both')),
  ])
  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    ['report.md', 'report (2).md', 'report (3).md', 'report (4).md'],
  )
  assert.deepEqual(
    entries.map(entry => entry.data.toString()),
    ['plain', 'dotted', 'space', 'both'],
  )
})

test('Windows reserved device names are escaped without touching normal names', () => {
  for (let name of ['CON', 'CON.md', 'nul.txt', 'COM1', 'LPT9.log', 'prn', 'aux']) {
    assert.equal(sanitizeZipEntryName(name), `_${name}`)
  }
  assert.equal(sanitizeZipEntryName('console.md'), 'console.md')
  assert.equal(sanitizeZipEntryName('COM10.txt'), 'COM10.txt')
  assert.equal(sanitizeZipEntryName('my-nul.txt'), 'my-nul.txt')
})

test('case-insensitive entry name collisions are suffixed while preserving casing', async () => {
  let archive = await collectZip([
    sourceFrom('Index.md', Buffer.from('upper')),
    sourceFrom('index.md', Buffer.from('lower')),
    sourceFrom('INDEX.MD', Buffer.from('caps')),
  ])
  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    ['Index.md', 'index (2).md', 'INDEX (3).MD'],
  )
  assert.deepEqual(
    entries.map(entry => entry.data.toString()),
    ['upper', 'lower', 'caps'],
  )
})

test('zip entry names are capped at 255 bytes preserving the extension and UTF-8', async () => {
  let longAscii = `${'a'.repeat(300)}.txt`
  let cappedAscii = sanitizeZipEntryName(longAscii)
  assert.equal(cappedAscii, `${'a'.repeat(251)}.txt`)
  assert.ok(Buffer.byteLength(cappedAscii, 'utf8') <= 255)

  let longCjk = `a${'遊'.repeat(100)}.md`
  let cappedCjk = sanitizeZipEntryName(longCjk)
  assert.equal(cappedCjk, `a${'遊'.repeat(83)}.md`)
  assert.ok(Buffer.byteLength(cappedCjk, 'utf8') <= 255)
  assert.equal(Buffer.from(cappedCjk, 'utf8').toString('utf8'), cappedCjk)

  let longEmoji = `${'😀'.repeat(100)}.png`
  let cappedEmoji = sanitizeZipEntryName(longEmoji)
  assert.ok(Buffer.byteLength(cappedEmoji, 'utf8') <= 255)
  assert.ok(cappedEmoji.endsWith('.png'))
  assert.equal(Buffer.from(cappedEmoji, 'utf8').toString('utf8'), cappedEmoji)

  let archive = await collectZip([
    sourceFrom(longAscii, Buffer.from('long-body')),
  ])
  let entries = parseZip(archive)
  assert.equal(entries[0].name, cappedAscii)
  assert.equal(entries[0].data.toString(), 'long-body')
})

test('dots-only entry names leave nothing usable', () => {
  assert.equal(sanitizeZipEntryName('...'), '')
  assert.equal(sanitizeZipEntryName(' . . '), '')
  assert.equal(sanitizeZipEntryName('name...   '), 'name')
})

test('zip stream sanitises entry names that could escape the extraction folder', async () => {
  let archive = await collectZip([
    sourceFrom('../../evil.md', Buffer.from('evil')),
    sourceFrom('sub/dir/file.md', Buffer.from('nested')),
    sourceFrom('a\\b.md', Buffer.from('backslash')),
    sourceFrom('/etc/passwd.md', Buffer.from('passwd')),
    sourceFrom('nul\0ctrl\x07.md', Buffer.from('ctrl')),
  ])
  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    ['evil.md', 'sub/dir/file.md', 'a/b.md', 'etc/passwd.md', 'nulctrl.md'],
  )
  for (let entry of entries) {
    assert.doesNotMatch(entry.name, /[\\\u0000-\u001f\u007f]/)
    for (let segment of entry.name.split('/')) {
      assert.notEqual(segment, '')
      assert.notEqual(segment, '.')
      assert.notEqual(segment, '..')
    }
  }
})

test('zip stream rejects an entry name with nothing safe left', async () => {
  await assert.rejects(
    collectZip([sourceFrom('..', Buffer.from('escape'))]),
    /unsafe|empty|name/i,
  )
})

test('duplicate entry names are suffixed and keep their own data', async () => {
  let archive = await collectZip([
    sourceFrom('index.md', Buffer.from('first')),
    sourceFrom('index.md', Buffer.from('second')),
    sourceFrom('index.md', Buffer.from('third')),
    sourceFrom('sub/index.md', Buffer.from('nested')),
  ])
  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    ['index.md', 'index (2).md', 'index (3).md', 'sub/index.md'],
  )
  assert.deepEqual(
    entries.map(entry => entry.data.toString()),
    ['first', 'second', 'third', 'nested'],
  )
})

test('duplicate nested entry paths are suffixed inside their folder', async () => {
  let archive = await collectZip([
    sourceFrom('notes/index.md', Buffer.from('first')),
    sourceFrom('notes/index.md', Buffer.from('second')),
  ])
  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    ['notes/index.md', 'notes/index (2).md'],
  )
  assert.deepEqual(
    entries.map(entry => entry.data.toString()),
    ['first', 'second'],
  )
})

test('zip stream keeps UTF-8 names and marks entries Unix files so unzip decodes them', async () => {
  let files: [string, string][] = [
    ['遊戲.md', '# 遊戲\n'],
    ['笔记.txt', '笔记内容\n'],
    ['pic.png', 'png'],
  ]
  let archive = await collectZip(
    files.map(([name, body]) => sourceFrom(name, Buffer.from(body, 'utf8'))),
  )

  let entries = parseZip(archive)
  assert.deepEqual(
    entries.map(entry => entry.name),
    files.map(([name]) => name),
  )
  for (let [index, entry] of entries.entries()) {
    assert.equal(entry.data.toString('utf8'), files[index][1])
    // bit 11 tells readers the name field is UTF-8
    assert.equal(entry.flags & 0x0800, 0x0800)
    // host 3 (Unix): Info-ZIP unzip only honours bit 11 for a Unix host,
    // otherwise it decodes the name as OEM and mangles non-ASCII names
    assert.equal(entry.versionMadeBy >> 8, 3)
    // external attributes: regular file, 0644 in the high 16 bits
    assert.equal(entry.externalAttrs >>> 16, 0o100644)
  }
})
