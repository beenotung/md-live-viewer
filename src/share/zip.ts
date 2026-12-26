import type { Readable } from 'node:stream'

/**
 * Minimal streaming ZIP writer: store-only entries (method 0) with data
 * descriptors (general purpose bit 3), so each source is read once and never
 * buffered whole. 32-bit fields only; ZIP64 is rejected as an error.
 */

export type ZipSource = {
  name: string
  size: number
  mtime?: Date
  open: () => Readable
}

type CentralRecord = {
  name: Buffer
  crc: number
  size: number
  offset: number
  dosTime: number
  dosDate: number
}

let crcTable = buildCrcTable()

function buildCrcTable(): Uint32Array {
  let table = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
}

export function createCrc32(): {
  update(chunk: Uint8Array): void
  digest(): number
} {
  let state = 0xffffffff
  return {
    update(chunk: Uint8Array) {
      for (let byte of chunk) {
        state = crcTable[(state ^ byte) & 0xff] ^ (state >>> 8)
      }
    },
    digest() {
      return (state ^ 0xffffffff) >>> 0
    },
  }
}

export function crc32(data: Uint8Array): number {
  let checksum = createCrc32()
  checksum.update(data)
  return checksum.digest()
}

const MAX_ENTRY_NAME_BYTES = 255
const WINDOWS_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

// Lookalikes follow paper-title's fixWindowsFilename. Separators are already
// stripped as the basename before this runs, so they never map here.
function replaceInvalidWindowsChars(name: string): string {
  return name
    .replace(/:/g, '\uA789')
    .replace(/</g, '\u27E8')
    .replace(/>/g, '\u27E9')
    .replace(/\|/g, '\u2223')
    .replace(/\?/g, '\uFF1F')
    .replace(/\*/g, '\uFF0A')
    .replace(/"/g, (_match: string, offset: number, value: string) => {
      let prev = value[offset - 1]
      return prev && /\w/.test(prev) ? '\u201D' : '\u201C'
    })
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let result = ''
  let bytes = 0
  for (let char of value) {
    let size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    result += char
    bytes += size
  }
  return result
}

function splitZipName(name: string): { stem: string; ext: string } {
  let dot = name.lastIndexOf('.')
  if (dot <= 0) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext: name.slice(dot) }
}

function capZipEntryName(name: string): string {
  if (Buffer.byteLength(name, 'utf8') <= MAX_ENTRY_NAME_BYTES) return name
  let { stem, ext } = splitZipName(name)
  let extBytes = Buffer.byteLength(ext, 'utf8')
  if (ext && extBytes < MAX_ENTRY_NAME_BYTES) {
    let cappedStem = truncateUtf8(stem, MAX_ENTRY_NAME_BYTES - extBytes)
    if (cappedStem) return cappedStem + ext
  }
  return truncateUtf8(name, MAX_ENTRY_NAME_BYTES)
}

function suffixZipEntryName(name: string, counter: number): string {
  let suffix = ` (${counter})`
  let { stem, ext } = splitZipName(name)
  let extBytes = Buffer.byteLength(ext, 'utf8')
  let suffixBytes = Buffer.byteLength(suffix, 'utf8')
  let stemLimit = MAX_ENTRY_NAME_BYTES - extBytes - suffixBytes
  if (stemLimit >= 0) {
    let cappedStem = truncateUtf8(stem, stemLimit)
    if (cappedStem) return cappedStem + suffix + ext
  }
  return truncateUtf8(name + suffix, MAX_ENTRY_NAME_BYTES)
}

/**
 * The last path component, sanitised for Windows and POSIX filesystems: both
 * slash kinds are separators, Windows-invalid characters become readable
 * lookalikes and control characters are dropped, trailing dots/spaces are
 * trimmed, reserved device names gain a leading '_', and the UTF-8 result is
 * capped at 255 bytes preserving its extension. Returns '' when nothing usable
 * remains.
 */
export function sanitizeZipEntryName(name: string): string {
  let base = name.replace(/\\/g, '/').split('/').pop() ?? ''
  base = base.replace(WINDOWS_CONTROL_CHARS, '')
  base = replaceInvalidWindowsChars(base)
  base = base.replace(/[. ]+$/, '')
  if (base === '' || base === '.' || base === '..') return ''
  let stem = base.split('.')[0].replace(/[. ]+$/, '')
  if (WINDOWS_RESERVED_NAME.test(stem)) base = `_${base}`
  return capZipEntryName(base)
}

/**
 * Sanitise a relative path from an untrusted archive without flattening its
 * folder structure: separators are normalised, leading slashes and drive
 * letters are dropped, `..` may not climb above the root, and every segment
 * follows the same Windows-safe and 255-byte rules as a plain entry name.
 */
export function sanitizeZipEntryPath(name: string): string {
  let stack: string[] = []
  let normalized = name
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/^[a-zA-Z]:/, '')
  for (let rawSegment of normalized.split('/')) {
    if (rawSegment === '' || rawSegment === '.') continue
    if (rawSegment === '..') {
      stack.pop()
      continue
    }
    let segment = rawSegment.replace(WINDOWS_CONTROL_CHARS, '')
    segment = replaceInvalidWindowsChars(segment)
    segment = segment.replace(/[. ]+$/, '')
    if (segment === '' || segment === '.' || segment === '..') continue
    let stem = segment.split('.')[0].replace(/[. ]+$/, '')
    if (WINDOWS_RESERVED_NAME.test(stem)) segment = `_${segment}`
    stack.push(segment)
  }
  if (stack.length === 0) return ''
  return capZipEntryName(stack.join('/'))
}

/** Suffix a path already in `used` (case-insensitively), preserving its folder and extension. */
export function uniqueZipEntryPath(path: string, used: Set<string>): string {
  let candidate = path
  let counter = 2
  while (used.has(candidate.toLowerCase())) {
    let slash = path.lastIndexOf('/')
    let folder = slash === -1 ? '' : path.slice(0, slash + 1)
    let base = path.slice(slash + 1)
    candidate = capZipEntryName(folder + suffixZipEntryName(base, counter))
    counter++
  }
  used.add(candidate.toLowerCase())
  return candidate
}

function dosDateTime(date: Date): { dosTime: number; dosDate: number } {
  let year = Math.min(2107, Math.max(1980, date.getFullYear()))
  let month = date.getMonth() + 1
  let day = date.getDate()
  let hours = date.getHours()
  let minutes = date.getMinutes()
  let seconds = Math.floor(date.getSeconds() / 2)
  return {
    dosTime: (hours << 11) | (minutes << 5) | seconds,
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
  }
}

function localFileHeader(
  name: Buffer,
  dosTime: number,
  dosDate: number,
): Buffer {
  let header = Buffer.alloc(30)
  header.writeUInt32LE(0x04034b50, 0)
  header.writeUInt16LE(20, 4)
  header.writeUInt16LE(0x0808, 6)
  header.writeUInt16LE(0, 8)
  header.writeUInt16LE(dosTime, 10)
  header.writeUInt16LE(dosDate, 12)
  header.writeUInt32LE(0, 14)
  header.writeUInt32LE(0, 18)
  header.writeUInt32LE(0, 22)
  header.writeUInt16LE(name.length, 26)
  header.writeUInt16LE(0, 28)
  return Buffer.concat([header, name])
}

function dataDescriptor(
  crc: number,
  compressedSize: number,
  uncompressedSize: number,
): Buffer {
  let descriptor = Buffer.alloc(16)
  descriptor.writeUInt32LE(0x08074b50, 0)
  descriptor.writeUInt32LE(crc, 4)
  descriptor.writeUInt32LE(compressedSize, 8)
  descriptor.writeUInt32LE(uncompressedSize, 12)
  return descriptor
}

function centralDirectoryHeader(record: CentralRecord): Buffer {
  let header = Buffer.alloc(46)
  header.writeUInt32LE(0x02014b50, 0)
  // version made by: host 3 = Unix, so Info-ZIP unzip honours the UTF-8 name
  // flag (bit 11) instead of decoding the bytes as OEM, and reads the mode
  // from external attributes below
  header.writeUInt16LE((3 << 8) | 20, 4)
  header.writeUInt16LE(20, 6)
  header.writeUInt16LE(0x0808, 8)
  header.writeUInt16LE(0, 10)
  header.writeUInt16LE(record.dosTime, 12)
  header.writeUInt16LE(record.dosDate, 14)
  header.writeUInt32LE(record.crc, 16)
  header.writeUInt32LE(record.size, 20)
  header.writeUInt32LE(record.size, 24)
  header.writeUInt16LE(record.name.length, 28)
  header.writeUInt16LE(0, 30)
  header.writeUInt16LE(0, 32)
  header.writeUInt16LE(0, 34)
  header.writeUInt16LE(0, 36)
  // external attributes: regular file 0644 in Unix mode (high 16 bits)
  header.writeUInt32LE(0o100644 * 0x10000, 38)
  header.writeUInt32LE(record.offset, 42)
  return Buffer.concat([header, record.name])
}

function endOfCentralDirectory(
  entryCount: number,
  centralSize: number,
  centralOffset: number,
): Buffer {
  let eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entryCount, 8)
  eocd.writeUInt16LE(entryCount, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(centralOffset, 16)
  eocd.writeUInt16LE(0, 20)
  return eocd
}

export async function* zipStream(
  sources: readonly ZipSource[],
): AsyncGenerator<Buffer> {
  if (sources.length > 0xffff) {
    throw new Error('zip archive has too many entries')
  }
  let planned: { source: ZipSource; name: Buffer; label: string }[] = []
  let usedNames = new Set<string>()
  let projectedSize = 22
  for (let source of sources) {
    let safeName = sanitizeZipEntryName(source.name)
    if (!safeName) {
      throw new Error(`zip entry name is empty after sanitisation: ${source.name}`)
    }
    let entryName = safeName
    if (usedNames.has(entryName.toLowerCase())) {
      let counter = 2
      do {
        entryName = suffixZipEntryName(safeName, counter)
        counter++
      } while (usedNames.has(entryName.toLowerCase()))
    }
    usedNames.add(entryName.toLowerCase())
    if (!Number.isSafeInteger(source.size) || source.size < 0) {
      throw new Error(`zip entry has invalid size: ${entryName}`)
    }
    if (source.size > 0xffffffff) {
      throw new Error(`zip entry exceeds 32-bit size limit: ${entryName}`)
    }
    let name = Buffer.from(entryName, 'utf8')
    // Local header + data + descriptor + central header, plus the EOCD above.
    projectedSize += 30 + name.length + source.size + 16 + 46 + name.length
    if (projectedSize > 0xffffffff) {
      throw new Error('zip archive exceeds 32-bit size limit')
    }
    planned.push({ source, name, label: entryName })
  }

  let offset = 0
  let records: CentralRecord[] = []
  for (let { source, name, label } of planned) {
    let { dosTime, dosDate } = dosDateTime(source.mtime ?? new Date())
    let localOffset = offset

    let header = localFileHeader(name, dosTime, dosDate)
    yield header
    offset += header.length

    let checksum = createCrc32()
    let written = 0
    let stream = source.open()
    try {
      for await (let chunk of stream) {
        let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        checksum.update(buffer)
        written += buffer.length
        if (written > 0xffffffff || offset + buffer.length > 0xffffffff) {
          throw new Error('zip archive exceeds 32-bit size limit')
        }
        offset += buffer.length
        yield buffer
      }
    } finally {
      if (!stream.destroyed) stream.destroy()
    }
    if (written !== source.size) {
      throw new Error(`zip entry size mismatch for ${label}`)
    }

    let crc = checksum.digest()
    let descriptor = dataDescriptor(crc, written, written)
    yield descriptor
    offset += descriptor.length
    records.push({
      name,
      crc,
      size: written,
      offset: localOffset,
      dosTime,
      dosDate,
    })
  }

  let centralOffset = offset
  if (centralOffset > 0xffffffff) {
    throw new Error('zip archive exceeds 32-bit size limit')
  }
  let centralSize = 0
  for (let record of records) {
    let header = centralDirectoryHeader(record)
    yield header
    centralSize += header.length
  }
  yield endOfCentralDirectory(records.length, centralSize, centralOffset)
}
