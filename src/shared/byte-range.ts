/**
 * `Range: bytes=...` rules, shared by the viewer and md-share so both servers
 * answer the same request with the same status and `Content-Range`.
 *
 * Only a single range is served. A multi-range request (`bytes=0-1,5-6`) is
 * answered with the whole body as `200`, not `multipart/byteranges`: media
 * seeking and resumed downloads ask for one range, and the multipart format
 * would add a second framing layer to two servers for no user-visible gain.
 * The header is ignored rather than honoured partially, which is what the
 * spec allows for an unrecognised range.
 */

export type ByteRangePlan =
  | { status: 200 }
  | {
      status: 206
      /** First byte of the slice, inclusive. */
      start: number
      /** Last byte of the slice, inclusive. */
      end: number
      /** Bytes in the slice, i.e. `end - start + 1`. */
      length: number
      contentRange: string
    }
  | {
      status: 416
      contentRange: string
    }

function full(): ByteRangePlan {
  return { status: 200 }
}

function partial(start: number, end: number, total: number): ByteRangePlan {
  return {
    status: 206,
    start,
    end,
    length: end - start + 1,
    contentRange: `bytes ${start}-${end}/${total}`,
  }
}

function unsatisfiable(total: number): ByteRangePlan {
  return { status: 416, contentRange: `bytes */${total}` }
}

/**
 * Decide what to do with a request's `Range` header for a representation of
 * `size` bytes.
 *
 * - `bytes=a-b` → `206` `a` to `b`, clamped to `size - 1`
 * - `bytes=a-`  → `206` `a` to the end
 * - `bytes=-N`  → `206` the last `N` bytes
 * - `a >= size`, or any range on an empty file → `416`
 * - missing, malformed, unknown unit or multiple ranges → `200` whole
 *
 * A `b` lower than `a` is an invalid range-spec (not an unsatisfiable one), so
 * it is ignored like any other malformed input. A suffix of `-0` is
 * unsatisfiable, matching RFC 9110 section 14.1.2.
 */
export function planByteRange(
  header: string | string[] | undefined,
  size: number,
): ByteRangePlan {
  let total = Number.isSafeInteger(size) && size > 0 ? size : 0

  let value = Array.isArray(header) ? header.join(',') : header
  if (value === undefined) return full()
  let text = value.trim()
  let equals = text.indexOf('=')
  if (equals === -1) return full()
  if (text.slice(0, equals).trim().toLowerCase() !== 'bytes') return full()

  let spec = text.slice(equals + 1).trim()
  // Empty, or more than one range: ignore the header instead of serving a
  // partial body the client did not ask for.
  if (spec === '' || spec.includes(',')) return full()

  let match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return full()
  let firstText = match[1]
  let lastText = match[2]
  if (firstText === '' && lastText === '') return full()

  // BigInt keeps positions like 999999999999999999999 exact; they stay
  // comparable with `total` and never lose precision on the way to a slice.
  if (firstText === '') {
    let suffix = BigInt(lastText)
    if (suffix === 0n || total === 0) return unsatisfiable(total)
    let start = suffix >= BigInt(total) ? 0 : total - Number(suffix)
    return partial(start, total - 1, total)
  }

  let first = BigInt(firstText)
  if (first >= BigInt(total)) return unsatisfiable(total)
  if (lastText !== '') {
    let last = BigInt(lastText)
    // `bytes=9-2` is invalid, not a request beyond the end.
    if (last < first) return full()
    let end = last >= BigInt(total - 1) ? total - 1 : Number(last)
    return partial(Number(first), end, total)
  }
  return partial(Number(first), total - 1, total)
}
