import path from 'node:path'

/**
 * Where a version's bytes live.
 *
 * The name comes from `file_version.id`, split into groups of two digits like
 * the orar-app blob layout: every group but the last is a directory, the last
 * one is the file name. Consecutive ids share prefixes, so the tree fills from
 * the left and each leaf holds at most 100 files.
 *
 * @example id 42    + 'a.pdf' -> <uploads>/42.pdf
 * @example id 1002  + 'a.pdf' -> <uploads>/10/02.pdf
 * @example id 10022 + 'a.pdf' -> <uploads>/10/02/2.pdf
 */
export function blobPath(
  uploadsDir: string,
  versionId: number,
  filename: string,
): string {
  let groups = String(versionId).match(/.{1,2}/g) ?? [String(versionId)]
  let name = groups.pop()!
  return path.join(uploadsDir, ...groups, name + blobExtension(filename))
}

/**
 * The original extension, kept so `file`, `ffprobe`, `unzip` and `ls` can tell
 * what a blob is without the database. Anything unusual is dropped rather than
 * pasted into a path.
 */
function blobExtension(filename: string): string {
  let ext = path.extname(filename)
  return /^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext : ''
}
