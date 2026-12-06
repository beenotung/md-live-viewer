/**
 * `ETag` comparisons shared by the viewer and md-share, so both servers read a
 * client's cache validator the same way.
 */

/**
 * Compare an `If-None-Match` header with the ETag we would send.
 *
 * RFC 9110 section 13.1.2 calls for the weak comparison here: `W/` on the
 * client's candidate is ignored, because a 304 only promises "same content",
 * not the same bytes. A comma-separated list of candidates is accepted.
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

/**
 * True when an `If-Range` header names the representation we are about to
 * serve; an absent header also passes, because `If-Range` only restricts a
 * request that has a `Range`.
 *
 * RFC 9110 section 13.1.5 asks for a *strong* validator here, and forbids a
 * weak one. This repo deviates deliberately: the viewer's ETag is derived from
 * size + mtime, i.e. weak in substance, and refusing every conditional range
 * would stop resume from working at all. So the header is compared
 * byte-identically with the exact ETag string that was sent, `W/` included —
 * not by weak comparison, and not by ignoring the prefix. A client echoing any
 * other representation's validator fails the comparison and is answered with
 * the whole body, which is the outcome that prevents a splice.
 *
 * Neither server sends `Last-Modified`, so the HTTP-date form of `If-Range`
 * never matches either: a date can only be trusted as strongly as the ETag,
 * and here it would be weaker (one-second resolution).
 */
export function ifRangeMatches(
  header: string | string[] | undefined,
  etag: string,
): boolean {
  if (header === undefined) return true
  let value = Array.isArray(header) ? header.join(',') : header
  return value.trim() === etag
}
