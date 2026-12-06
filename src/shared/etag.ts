/**
 * `ETag` comparisons shared by the viewer and md-share, so both servers read a
 * client's cache validator the same way.
 */

/**
 * Compare an `If-None-Match` header with the ETag we would send.
 *
 * RFC 9110 section 13.1.2 calls for the weak comparison here: `W/` is ignored
 * on both sides, because a 304 only promises "same content", not the same
 * bytes. A comma-separated list of candidates is accepted.
 */
export function matchesETag(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (!header) return false
  let value = Array.isArray(header) ? header.join(',') : header
  return value
    .split(',')
    .some(item => item.trim().replace(/^W\//i, '') === etag)
}
