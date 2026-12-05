/**
 * "Is this text?" rules, shared by the viewer and the share server so both
 * agree on what can be shown rather than downloaded.
 */

/** Files larger than this are not read as text (`/api/file` returns 413);
 *  media is served through `/raw` instead of being slurped into memory. */
export const MAX_TEXT_FILE_BYTES = 25 * 1024 * 1024

/**
 * Heuristic for "not text": a NUL byte, or a high share of control bytes —
 * both common in binary formats but not in text. Bytes >= 0x80 are treated as
 * text, so Latin-1 / UTF-8 documents are not misread.
 */
export function isBinary(buffer: Buffer): boolean {
  let sample = buffer.subarray(0, 8192)
  if (sample.length === 0) return false
  let control = 0
  for (let byte of sample) {
    if (byte === 0) return true
    if (byte < 9 || (byte > 13 && byte < 32)) control++
  }
  return control / sample.length > 0.1
}
