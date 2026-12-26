import fs from 'node:fs'
import zlib from 'node:zlib'
import { Readable, Transform } from 'node:stream'
import { createCrc32 } from './zip.ts'

export type ZipEntry = {
  path: string
  size: number
  compressedSize: number
  method: number
  crc32: number
  offset: number
}

export type ZipArchive = {
  entries: ZipEntry[]
  openEntry(entry: ZipEntry): Readable
  close(): Promise<void> | void
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50

function sanitizePath(rawName: string): string | null {
  if (rawName.includes('\0')) return null
  let name = rawName.replace(/\\/g, '/')
  if (/^[A-Za-z]:/.test(name)) return null
  if (name.startsWith('/')) return null
  if (name.endsWith('/')) return null
  let segments: string[] = []
  for (let segment of name.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return null
    segments.push(segment)
  }
  if (segments.length === 0) return null
  return segments.join('/')
}

function readLocalDataStart(
  fd: number,
  fileSize: number,
  centralOffset: number,
  entry: ZipEntry,
): number {
  if (entry.offset + 30 > centralOffset || entry.offset + 30 > fileSize) {
    throw new Error('zip local header out of range')
  }
  let header = Buffer.alloc(30)
  let read = fs.readSync(fd, header, 0, 30, entry.offset)
  if (read !== 30) throw new Error('truncated zip local header')
  if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) {
    throw new Error('bad zip local header signature')
  }
  let flags = header.readUInt16LE(6)
  if (flags & 0x1 || flags & 0x40) throw new Error('encrypted zip entry')
  let method = header.readUInt16LE(8)
  if (method !== entry.method) throw new Error('zip method mismatch')
  let localCrc = header.readUInt32LE(14)
  let localCompressed = header.readUInt32LE(18)
  let localSize = header.readUInt32LE(22)
  if (!(flags & 0x8)) {
    if (
      localCompressed !== entry.compressedSize ||
      localSize !== entry.size ||
      localCrc !== entry.crc32
    ) {
      throw new Error('zip local header disagrees with central directory')
    }
  }
  let nameLength = header.readUInt16LE(26)
  let extraLength = header.readUInt16LE(28)
  let dataStart = entry.offset + 30 + nameLength + extraLength
  let dataEnd = dataStart + entry.compressedSize
  if (dataStart > centralOffset || dataEnd > centralOffset) {
    throw new Error('zip entry data out of range')
  }
  if (dataEnd > fileSize) throw new Error('zip entry data beyond file')
  return dataStart
}

export async function openZip(filePath: string): Promise<ZipArchive> {
  let stats = fs.statSync(filePath)
  let fileSize = stats.size
  if (fileSize < 22) throw new Error('not a zip archive')
  let fd = fs.openSync(filePath, 'r')
  try {
    let tailLength = Math.min(fileSize, 22 + 0xffff)
    let tail = Buffer.alloc(tailLength)
    let read = fs.readSync(fd, tail, 0, tailLength, fileSize - tailLength)
    if (read !== tailLength) throw new Error('truncated zip end record')
    let eocdIndex = -1
    for (let index = tailLength - 22; index >= 0; index--) {
      if (tail.readUInt32LE(index) !== EOCD_SIGNATURE) continue
      if (index + 22 + tail.readUInt16LE(index + 20) === tailLength) {
        eocdIndex = index
        break
      }
    }
    if (eocdIndex === -1) throw new Error('zip end record not found')
    let eocdOffset = fileSize - tailLength + eocdIndex
    if (eocdOffset >= 20) {
      let locator = Buffer.alloc(4)
      fs.readSync(fd, locator, 0, 4, eocdOffset - 20)
      if (locator.readUInt32LE(0) === ZIP64_LOCATOR_SIGNATURE) {
        throw new Error('zip64 is not supported')
      }
    }
    let diskNumber = tail.readUInt16LE(eocdIndex + 4)
    let centralDisk = tail.readUInt16LE(eocdIndex + 6)
    let diskEntries = tail.readUInt16LE(eocdIndex + 8)
    let totalEntries = tail.readUInt16LE(eocdIndex + 10)
    let centralSize = tail.readUInt32LE(eocdIndex + 12)
    let centralOffset = tail.readUInt32LE(eocdIndex + 16)
    if (
      diskNumber !== 0 ||
      centralDisk !== 0 ||
      diskEntries !== totalEntries ||
      diskEntries === 0xffff ||
      totalEntries === 0xffff ||
      centralSize === 0xffffffff ||
      centralOffset === 0xffffffff
    ) {
      throw new Error('multi-disk or zip64 archives are not supported')
    }
    if (centralOffset + centralSize > eocdOffset) {
      throw new Error('zip central directory out of range')
    }
    let central = Buffer.alloc(centralSize)
    if (centralSize > 0) {
      let centralRead = fs.readSync(fd, central, 0, centralSize, centralOffset)
      if (centralRead !== centralSize) {
        throw new Error('truncated zip central directory')
      }
    }

    let entries: ZipEntry[] = []
    let cursor = 0
    for (let index = 0; index < totalEntries; index++) {
      if (cursor + 46 > centralSize) {
        throw new Error('truncated zip central header')
      }
      if (central.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
        throw new Error('bad zip central header signature')
      }
      let flags = central.readUInt16LE(cursor + 8)
      if (flags & 0x1 || flags & 0x40) throw new Error('encrypted zip')
      let method = central.readUInt16LE(cursor + 10)
      if (method !== 0 && method !== 8) {
        throw new Error('unsupported zip compression method')
      }
      let crc = central.readUInt32LE(cursor + 16)
      let compressedSize = central.readUInt32LE(cursor + 20)
      let size = central.readUInt32LE(cursor + 24)
      let nameLength = central.readUInt16LE(cursor + 28)
      let extraLength = central.readUInt16LE(cursor + 30)
      let commentLength = central.readUInt16LE(cursor + 32)
      let startDisk = central.readUInt16LE(cursor + 34)
      let externalAttrs = central.readUInt32LE(cursor + 38)
      let localOffset = central.readUInt32LE(cursor + 42)
      let next =
        cursor + 46 + nameLength + extraLength + commentLength
      if (next > centralSize) throw new Error('truncated zip central entry')
      let rawName = central
        .subarray(cursor + 46, cursor + 46 + nameLength)
        .toString('utf8')
      cursor = next
      if (
        startDisk !== 0 ||
        compressedSize === 0xffffffff ||
        size === 0xffffffff ||
        localOffset === 0xffffffff
      ) {
        throw new Error('multi-disk or zip64 entries are not supported')
      }
      if (nameLength > 0 && rawName.endsWith('/')) continue
      let unixMode = externalAttrs >>> 16
      if ((unixMode & 0o170000) === 0o040000) continue
      let cleanPath = sanitizePath(rawName)
      if (!cleanPath) continue
      if (method === 0 && compressedSize !== size) {
        throw new Error('stored zip entry size mismatch')
      }
      let entry: ZipEntry = {
        path: cleanPath,
        size,
        compressedSize,
        method,
        crc32: crc,
        offset: localOffset,
      }
      readLocalDataStart(fd, fileSize, centralOffset, entry)
      entries.push(entry)
    }
    let closed = false
    return {
      entries,
      openEntry(entry: ZipEntry): Readable {
        if (closed) throw new Error('zip archive is closed')
        let dataStart = readLocalDataStart(fd, fileSize, centralOffset, entry)
        if (entry.compressedSize === 0) {
          if (entry.size !== 0) {
            throw new Error('zip entry has no compressed data')
          }
          let emptyValidator = createValidator(entry)
          emptyValidator.end()
          return emptyValidator
        }
        let source = fs.createReadStream(filePath, {
          start: dataStart,
          end: dataStart + entry.compressedSize - 1,
        })
        let output = createValidator(entry)
        if (entry.method === 8) {
          let inflate = zlib.createInflateRaw()
          source.on('error', error => output.destroy(error))
          inflate.on('error', error => output.destroy(error))
          source.pipe(inflate).pipe(output)
          output.on('close', () => {
            source.destroy()
            inflate.destroy()
          })
        } else {
          source.on('error', error => output.destroy(error))
          source.pipe(output)
        }
        return output
      },
      close() {
        if (closed) return
        closed = true
        fs.closeSync(fd)
      },
    }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function createValidator(entry: ZipEntry): Transform {
  let checksum = createCrc32()
  let bytes = 0
  return new Transform({
    transform(chunk, _encoding, callback) {
      let buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > entry.size) {
        callback(new Error('zip entry exceeds declared size'))
        return
      }
      checksum.update(buffer)
      callback(null, buffer)
    },
    flush(callback) {
      if (bytes !== entry.size) {
        callback(new Error('zip entry is shorter than declared size'))
        return
      }
      if (checksum.digest() !== entry.crc32) {
        callback(new Error('zip entry checksum mismatch'))
        return
      }
      callback()
    },
  })
}
