import fs from 'node:fs'
import { Readable, type Transform } from 'node:stream'
import { createInflateRaw } from 'node:zlib'
import {
  createCrc32,
  sanitizeZipEntryPath,
  uniqueZipEntryPath,
} from './zip.ts'

/**
 * Streaming ZIP reader for a zip file on disk. The central directory is read
 * from the end of the file and entries are exposed without decompressing them;
 * `openEntry` streams one entry's bytes and verifies its declared size and CRC.
 * Store (0) and deflate (8) are supported; ZIP64, encryption and multi-disk
 * archives are rejected explicitly.
 */

export type ZipEntry = {
  path: string
  size: number
  compressedSize: number
  method: number
  crc32: number
  /** Offset of this entry's local file header in the archive. */
  offset: number
}

export type ZipArchive = {
  entries: ZipEntry[]
  openEntry(entry: ZipEntry): Readable
  close(): Promise<void> | void
}

export type ZipOpenOptions = {
  /** Default 65 535, matching the writer. */
  maxEntries?: number
  /** Default 256 MiB. */
  maxEntrySize?: number
  /** Default 512 MiB. */
  maxTotalSize?: number
}

export type ZipErrorCode =
  | 'not-zip'
  | 'truncated'
  | 'corrupt'
  | 'zip64'
  | 'encrypted'
  | 'multi-disk'
  | 'unsupported-method'
  | 'too-many-entries'
  | 'size-limit'
  | 'size-mismatch'
  | 'crc-mismatch'

export class ZipError extends Error {
  code: ZipErrorCode
  constructor(code: ZipErrorCode, message: string) {
    super(message)
    this.name = 'ZipError'
    this.code = code
  }
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const MAX_EOCD_SEARCH = 22 + 0xffff
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 0xffff
const DEFAULT_MAX_ENTRY_SIZE = 256 * 1024 * 1024
const DEFAULT_MAX_TOTAL_SIZE = 512 * 1024 * 1024

type FileHandle = fs.promises.FileHandle

async function readAt(
  handle: FileHandle,
  length: number,
  position: number,
): Promise<Buffer> {
  let buffer = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    let { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      position + filled,
    )
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return filled === length ? buffer : buffer.subarray(0, filled)
}

function hasZip64Extra(extra: Buffer): boolean {
  let offset = 0
  while (offset + 4 <= extra.length) {
    let id = extra.readUInt16LE(offset)
    let size = extra.readUInt16LE(offset + 2)
    if (id === 0x0001) return true
    offset += 4 + size
  }
  return false
}

export async function openZip(
  filePath: string,
  options: ZipOpenOptions = {},
): Promise<ZipArchive> {
  let maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
  let maxEntrySize = options.maxEntrySize ?? DEFAULT_MAX_ENTRY_SIZE
  let maxTotalSize = options.maxTotalSize ?? DEFAULT_MAX_TOTAL_SIZE

  let handle = await fs.promises.open(filePath, 'r')
  try {
    let stats = await handle.stat()
    let fileSize = stats.size
    if (fileSize < 22) {
      throw new ZipError(
        'not-zip',
        'Not a zip archive (or truncated: end of central directory not found)',
      )
    }

    let tailLength = Math.min(fileSize, MAX_EOCD_SEARCH)
    let tailStart = fileSize - tailLength
    let tail = await readAt(handle, tailLength, tailStart)
    let eocdOffset = -1
    for (let index = tail.length - 22; index >= 0; index--) {
      if (tail.readUInt32LE(index) !== EOCD_SIGNATURE) continue
      let commentLength = tail.readUInt16LE(index + 20)
      if (index + 22 + commentLength === tail.length) {
        eocdOffset = tailStart + index
        break
      }
    }
    if (eocdOffset === -1) {
      throw new ZipError(
        'not-zip',
        'Not a zip archive (or truncated: end of central directory not found)',
      )
    }

    let eocd = await readAt(handle, 22, eocdOffset)
    let diskNumber = eocd.readUInt16LE(4)
    let centralDisk = eocd.readUInt16LE(6)
    let entriesOnDisk = eocd.readUInt16LE(8)
    let totalEntries = eocd.readUInt16LE(10)
    let centralSize = eocd.readUInt32LE(12)
    let centralOffset = eocd.readUInt32LE(16)

    let zip64Locator =
      eocdOffset >= 20 &&
      (await readAt(handle, 4, eocdOffset - 20)).readUInt32LE(0) ===
        ZIP64_LOCATOR_SIGNATURE
    if (
      zip64Locator ||
      totalEntries === 0xffff ||
      entriesOnDisk === 0xffff ||
      centralSize === 0xffffffff ||
      centralOffset === 0xffffffff
    ) {
      throw new ZipError('zip64', 'ZIP64 archives are not supported')
    }
    if (
      diskNumber !== 0 ||
      centralDisk !== 0 ||
      entriesOnDisk !== totalEntries
    ) {
      throw new ZipError(
        'multi-disk',
        'Multi-disk zip archives are not supported',
      )
    }
    if (totalEntries > maxEntries) {
      throw new ZipError(
        'too-many-entries',
        `Zip archive has too many entries: ${totalEntries} (limit ${maxEntries})`,
      )
    }
    if (
      centralSize > MAX_CENTRAL_DIRECTORY_BYTES ||
      centralOffset > eocdOffset ||
      centralSize > eocdOffset - centralOffset
    ) {
      throw new ZipError(
        'truncated',
        'Truncated zip archive: central directory is out of bounds',
      )
    }
    if (centralSize === 0 && totalEntries > 0) {
      throw new ZipError('corrupt', 'Invalid zip central directory')
    }

    let central =
      centralSize > 0
        ? await readAt(handle, centralSize, centralOffset)
        : Buffer.alloc(0)
    let entries: ZipEntry[] = []
    let dataStarts = new Map<ZipEntry, number>()
    let usedNames = new Set<string>()
    let totalSize = 0
    let cursor = 0

    for (let index = 0; index < totalEntries; index++) {
      if (
        cursor + 46 > central.length ||
        central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE
      ) {
        throw new ZipError(
          'corrupt',
          'Invalid zip central directory entry',
        )
      }
      let flags = central.readUInt16LE(cursor + 8)
      let method = central.readUInt16LE(cursor + 10)
      let crc = central.readUInt32LE(cursor + 16)
      let compressedSize = central.readUInt32LE(cursor + 20)
      let size = central.readUInt32LE(cursor + 24)
      let nameLength = central.readUInt16LE(cursor + 28)
      let extraLength = central.readUInt16LE(cursor + 30)
      let commentLength = central.readUInt16LE(cursor + 32)
      let diskStart = central.readUInt16LE(cursor + 34)
      let localOffset = central.readUInt32LE(cursor + 42)
      let recordEnd =
        cursor + 46 + nameLength + extraLength + commentLength
      if (recordEnd > central.length) {
        throw new ZipError(
          'truncated',
          'Truncated zip archive: central directory entry is out of bounds',
        )
      }
      let rawName = central
        .subarray(cursor + 46, cursor + 46 + nameLength)
        .toString('utf8')
      let extra = central.subarray(
        cursor + 46 + nameLength,
        cursor + 46 + nameLength + extraLength,
      )
      cursor = recordEnd

      if (
        size === 0xffffffff ||
        compressedSize === 0xffffffff ||
        localOffset === 0xffffffff ||
        hasZip64Extra(extra)
      ) {
        throw new ZipError('zip64', 'ZIP64 archives are not supported')
      }
      if (diskStart !== 0) {
        throw new ZipError(
          'multi-disk',
          'Multi-disk zip archives are not supported',
        )
      }
      if (flags & (0x0001 | 0x0040 | 0x2000)) {
        throw new ZipError(
          'encrypted',
          `Encrypted zip entries are not supported: ${rawName}`,
        )
      }
      if (method !== 0 && method !== 8) {
        throw new ZipError(
          'unsupported-method',
          `Unsupported zip compression method ${method} for ${rawName} (only store 0 and deflate 8 are supported)`,
        )
      }

      let isDirectory =
        rawName.endsWith('/') || rawName.endsWith('\\')
      if (isDirectory) continue
      let sanitised = sanitizeZipEntryPath(rawName)
      if (!sanitised) continue
      let entryPath = uniqueZipEntryPath(sanitised, usedNames)

      if (method === 0 && compressedSize !== size) {
        throw new ZipError(
          'corrupt',
          `Stored zip entry size mismatch for ${entryPath}`,
        )
      }
      if (size > maxEntrySize) {
        throw new ZipError(
          'size-limit',
          `Zip entry ${entryPath} is too large: ${size} bytes (limit ${maxEntrySize})`,
        )
      }
      totalSize += size
      if (totalSize > maxTotalSize) {
        throw new ZipError(
          'size-limit',
          `Zip archive expands to more than ${maxTotalSize} bytes`,
        )
      }

      if (localOffset + 30 > eocdOffset) {
        throw new ZipError(
          'truncated',
          `Truncated zip archive: local header out of bounds for ${entryPath}`,
        )
      }
      let local = await readAt(handle, 30, localOffset)
      if (
        local.length < 30 ||
        local.readUInt32LE(0) !== LOCAL_SIGNATURE
      ) {
        throw new ZipError(
          'corrupt',
          `Invalid local file header for ${entryPath}`,
        )
      }
      let localFlags = local.readUInt16LE(6)
      if (localFlags & (0x0001 | 0x0040 | 0x2000)) {
        throw new ZipError(
          'encrypted',
          `Encrypted zip entries are not supported: ${rawName}`,
        )
      }
      let localMethod = local.readUInt16LE(8)
      if (localMethod !== method) {
        throw new ZipError(
          'corrupt',
          `Local header method mismatch for ${entryPath}`,
        )
      }
      let localNameLength = local.readUInt16LE(26)
      let localExtraLength = local.readUInt16LE(28)
      let dataStart = localOffset + 30 + localNameLength + localExtraLength
      if (
        dataStart > centralOffset ||
        compressedSize > centralOffset - dataStart
      ) {
        throw new ZipError(
          'truncated',
          `Truncated zip archive: entry data out of bounds for ${entryPath}`,
        )
      }

      let entry: ZipEntry = {
        path: entryPath,
        size,
        compressedSize,
        method,
        crc32: crc,
        offset: localOffset,
      }
      entries.push(entry)
      dataStarts.set(entry, dataStart)
    }

    let closed = false
    async function close(): Promise<void> {
      if (closed) return
      closed = true
      await handle.close()
    }

    async function* streamEntry(
      entry: ZipEntry,
      dataStart: number,
    ): AsyncGenerator<Buffer> {
      let checksum = createCrc32()
      let seen = 0
      let source: Readable | null = null
      let inflate: Transform | null = null
      try {
        source =
          entry.compressedSize === 0
            ? Readable.from([])
            : fs.createReadStream(filePath, {
                start: dataStart,
                end: dataStart + entry.compressedSize - 1,
              })
        let stream: Readable = source
        if (entry.method === 8) {
          inflate = createInflateRaw()
          source.on('error', error => {
            if (inflate && !inflate.destroyed) inflate.destroy(error)
          })
          source.pipe(inflate)
          stream = inflate
        }
        for await (let chunk of stream) {
          let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          seen += buffer.length
          if (seen > entry.size) {
            throw new ZipError(
              'size-mismatch',
              `Zip entry size mismatch for ${entry.path}: declared ${entry.size} bytes, got more`,
            )
          }
          checksum.update(buffer)
          yield buffer
        }
        if (seen !== entry.size) {
          throw new ZipError(
            'size-mismatch',
            `Zip entry size mismatch for ${entry.path}: declared ${entry.size} bytes, got ${seen}`,
          )
        }
        let actual = checksum.digest()
        if (actual !== entry.crc32) {
          throw new ZipError(
            'crc-mismatch',
            `Zip entry CRC mismatch for ${entry.path}`,
          )
        }
      } finally {
        if (inflate && !inflate.destroyed) inflate.destroy()
        if (source && !source.destroyed) source.destroy()
      }
    }

    return {
      entries,
      openEntry(entry: ZipEntry): Readable {
        let dataStart = dataStarts.get(entry)
        if (dataStart === undefined) {
          throw new ZipError('corrupt', 'Unknown zip entry')
        }
        return Readable.from(streamEntry(entry, dataStart))
      },
      close,
    }
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}
