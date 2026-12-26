import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { crc32 } from '../../src/share/zip.ts'
import { openZip, ZipError } from '../../src/share/unzip.ts'

type RawEntry = {
  name: string
  data?: Buffer
  method?: number
  flags?: number
  crc?: number
  declaredSize?: number
  declaredCompressedSize?: number
  compressedData?: Buffer
}

function buildZip(entries: RawEntry[]): Buffer {
  let parts: Buffer[] = []
  let centralParts: Buffer[] = []
  let offset = 0

  for (let entry of entries) {
    let data = entry.data ?? Buffer.alloc(0)
    let method = entry.method ?? 0
    let payload =
      entry.compressedData ??
      (method === 8 ? deflateRawSync(data) : data)
    let size = entry.declaredSize ?? data.length
    let compressedSize = entry.declaredCompressedSize ?? payload.length
    let crc = entry.crc ?? crc32(data)
    let flags = entry.flags ?? 0x0800
    let name = Buffer.from(entry.name, 'utf8')

    let local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressedSize, 18)
    local.writeUInt32LE(size, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    let localOffset = offset
    parts.push(local, name, payload)
    offset += local.length + name.length + payload.length

    let central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(flags, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressedSize, 20)
    central.writeUInt32LE(size, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt32LE(0o100644 * 0x10000, 38)
    central.writeUInt32LE(localOffset, 42)
    centralParts.push(central, name)
  }

  let centralOffset = offset
  let central = Buffer.concat(centralParts)
  let eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...parts, central, eocd])
}

function writeZip(archive: Buffer): string {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-share-unzip-'))
  let file = path.join(dir, 'test.zip')
  fs.writeFileSync(file, archive)
  return file
}

async function readStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  let chunks: Buffer[] = []
  for await (let chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function withZip<T>(
  archive: Buffer,
  fn: (file: string) => Promise<T>,
): Promise<T> {
  let file = writeZip(archive)
  try {
    return await fn(file)
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true })
  }
}

test('openZip exposes stored entries and streams their bytes', async () => {
  let text = Buffer.from('# Notes\n\nHello\n')
  let binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
  let archive = buildZip([
    { name: 'notes/index.md', data: text },
    { name: 'notes/assets/pic.png', data: binary },
  ])
  await withZip(archive, async file => {
    let zip = await openZip(file)
    assert.deepEqual(
      zip.entries.map(entry => entry.path),
      ['notes/index.md', 'notes/assets/pic.png'],
    )
    assert.deepEqual(
      zip.entries.map(entry => [entry.method, entry.size, entry.crc32]),
      [
        [0, text.length, crc32(text)],
        [0, binary.length, crc32(binary)],
      ],
    )
    assert.deepEqual(await readStream(zip.openEntry(zip.entries[0])), text)
    assert.deepEqual(await readStream(zip.openEntry(zip.entries[1])), binary)
    await zip.close()
    await zip.close()
  })
})

test('openZip streams deflated entries', async () => {
  let text = Buffer.from('deflate me '.repeat(5000))
  let archive = buildZip([
    { name: 'notes/long.txt', data: text, method: 8 },
  ])
  await withZip(archive, async file => {
    let zip = await openZip(file)
    assert.equal(zip.entries.length, 1)
    assert.equal(zip.entries[0].method, 8)
    assert.equal(zip.entries[0].size, text.length)
    assert.ok(zip.entries[0].compressedSize < text.length)
    assert.deepEqual(await readStream(zip.openEntry(zip.entries[0])), text)
    await zip.close()
  })
})

test('openZip skips directory entries and sanitises relative entry paths', async () => {
  let archive = buildZip([
    { name: 'notes/', data: Buffer.alloc(0) },
    { name: '../escape.txt', data: Buffer.from('escape') },
    { name: '/abs/path.txt', data: Buffer.from('abs') },
    { name: 'C:\\drive\\file.txt', data: Buffer.from('drive') },
    { name: 'sub\\dir\\win.txt', data: Buffer.from('win') },
    { name: 'notes/a:b<>c?.txt', data: Buffer.from('lookalike') },
    { name: 'CON.txt', data: Buffer.from('reserved') },
    { name: 'a/../b.txt', data: Buffer.from('dotdot') },
  ])
  await withZip(archive, async file => {
    let zip = await openZip(file)
    assert.deepEqual(
      zip.entries.map(entry => entry.path),
      [
        'escape.txt',
        'abs/path.txt',
        'drive/file.txt',
        'sub/dir/win.txt',
        'notes/a꞉b⟨⟩c？.txt',
        '_CON.txt',
        'b.txt',
      ],
    )
    await zip.close()
  })
})

test('duplicate names after sanitising are suffixed case-insensitively', async () => {
  let archive = buildZip([
    { name: 'notes/report.md', data: Buffer.from('first') },
    { name: 'notes/report.md.', data: Buffer.from('second') },
    { name: 'notes/REPORT.MD', data: Buffer.from('third') },
  ])
  await withZip(archive, async file => {
    let zip = await openZip(file)
    assert.deepEqual(
      zip.entries.map(entry => entry.path),
      [
        'notes/report.md',
        'notes/report (2).md',
        'notes/REPORT (3).MD',
      ],
    )
    assert.equal(
      (await readStream(zip.openEntry(zip.entries[1]))).toString(),
      'second',
    )
    await zip.close()
  })
})

test('entry paths are capped at 255 bytes preserving the extension', async () => {
  let longPath = `folder/${'a'.repeat(300)}.txt`
  let archive = buildZip([
    { name: longPath, data: Buffer.from('long') },
  ])
  await withZip(archive, async file => {
    let zip = await openZip(file)
    assert.equal(zip.entries.length, 1)
    assert.ok(Buffer.byteLength(zip.entries[0].path, 'utf8') <= 255)
    assert.ok(zip.entries[0].path.endsWith('.txt'))
    await zip.close()
  })
})

test('empty archive and 0-byte entry are valid', async () => {
  await withZip(buildZip([]), async file => {
    let zip = await openZip(file)
    assert.deepEqual(zip.entries, [])
    await zip.close()
  })
  await withZip(
    buildZip([{ name: 'empty.txt', data: Buffer.alloc(0) }]),
    async file => {
      let zip = await openZip(file)
      assert.equal(zip.entries.length, 1)
      assert.equal(zip.entries[0].size, 0)
      assert.equal(
        (await readStream(zip.openEntry(zip.entries[0]))).length,
        0,
      )
      await zip.close()
    },
  )
})

test('a large entry is streamed in chunks', async () => {
  let data = Buffer.alloc(4 * 1024 * 1024)
  for (let index = 0; index < data.length; index += 4096) {
    data[index] = index % 251
  }
  let archive = buildZip([{ name: 'big.bin', data, method: 8 }])
  await withZip(archive, async file => {
    let zip = await openZip(file)
    let chunks: Buffer[] = []
    for await (let chunk of zip.openEntry(zip.entries[0])) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    assert.ok(chunks.length > 1)
    assert.deepEqual(Buffer.concat(chunks), data)
    await zip.close()
  })
})

test('unsupported method, encrypted flag and ZIP64 are rejected clearly', async () => {
  await withZip(
    buildZip([{ name: 'odd.txt', data: Buffer.from('x'), method: 99 }]),
    async file => {
      await assert.rejects(
        openZip(file),
        (error: unknown) =>
          error instanceof ZipError &&
          error.code === 'unsupported-method' &&
          /method 99/.test(error.message),
      )
    },
  )
  await withZip(
    buildZip([
      {
        name: 'secret.txt',
        data: Buffer.from('x'),
        flags: 0x0001,
      },
    ]),
    async file => {
      await assert.rejects(openZip(file), /encrypted/i)
    },
  )
  let valid = buildZip([{ name: 'a.txt', data: Buffer.from('a') }])
  let zip64 = Buffer.from(valid)
  zip64.writeUInt32LE(0xffffffff, zip64.length - 22 + 16)
  await withZip(zip64, async file => {
    await assert.rejects(openZip(file), /ZIP64/i)
  })
})

test('truncated and non-zip files are rejected', async () => {
  let valid = buildZip([{ name: 'a.txt', data: Buffer.from('hello') }])
  await withZip(valid.subarray(0, Math.floor(valid.length / 2)), async file => {
    await assert.rejects(openZip(file), /not a zip|truncated/i)
  })
  await withZip(Buffer.from('this is plain text, not a zip archive'), async file => {
    await assert.rejects(openZip(file), /not a zip|truncated/i)
  })
})

test('huge declared sizes are rejected before streaming', async () => {
  let archive = buildZip([
    {
      name: 'huge.bin',
      data: Buffer.from('x'),
      method: 8,
      declaredSize: 300 * 1024 * 1024,
    },
  ])
  await withZip(archive, async file => {
    await assert.rejects(
      openZip(file),
      (error: unknown) =>
        error instanceof ZipError &&
        error.code === 'size-limit' &&
        /too large/i.test(error.message),
    )
  })
  let two = buildZip([
    { name: 'one.bin', data: Buffer.from('x'), method: 8, declaredSize: 100 },
    { name: 'two.bin', data: Buffer.from('y'), method: 8, declaredSize: 100 },
  ])
  await withZip(two, async file => {
    await assert.rejects(
      openZip(file, { maxTotalSize: 150 }),
      (error: unknown) =>
        error instanceof ZipError && error.code === 'size-limit',
    )
  })
})

test('openEntry rejects a size or CRC mismatch against declared values', async () => {
  let badCrc = buildZip([
    {
      name: 'bad-crc.txt',
      data: Buffer.from('hello'),
      crc: 1234,
    },
  ])
  await withZip(badCrc, async file => {
    let zip = await openZip(file)
    await assert.rejects(
      readStream(zip.openEntry(zip.entries[0])),
      /CRC mismatch/i,
    )
    await zip.close()
  })

  let badSize = buildZip([
    {
      name: 'bad-size.txt',
      data: Buffer.from('hello'),
      method: 8,
      declaredSize: 20,
    },
  ])
  await withZip(badSize, async file => {
    let zip = await openZip(file)
    await assert.rejects(
      readStream(zip.openEntry(zip.entries[0])),
      /size mismatch/i,
    )
    await zip.close()
  })
})
