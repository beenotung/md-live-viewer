/**
 * Line-level diff for the share view's "compare with the live version" panel.
 *
 * The panel diffs the raw text, never the rendered Markdown: a diff inside
 * rendered HTML misbehaves on tables, fences and math, and the reader wants to
 * see what changed in the source. Keeping the algorithm here (rather than in
 * the client) lets the suite cover it without a browser.
 *
 * Decisions, all deliberate:
 *
 * - CRLF and lone CR are normalised to LF before splitting. The same document
 *   saved on Windows and on Linux is not a change.
 * - A single trailing newline is not a line. `a\nb` and `a\nb\n` describe the
 *   same two lines, so a trailing-newline-only edit shows no rows. A blank
 *   line *inside* the file is kept.
 * - Common prefix and suffix lines are trimmed before the LCS. That is what
 *   makes a one-line edit in a long document cheap, and it is exact.
 * - Ties resolve toward the removal, so a changed line reads as "old line,
 *   then new line" rather than an insertion before its replacement.
 * - Above `MAX_LCS_CELLS` the middle is not diffed line by line: the whole
 *   trimmed middle is reported as removed then added. An LCS matrix for a
 *   large pair of versions would freeze the tab, and a course but truthful
 *   "this region changed" is better than a hung panel.
 */

/** Unchanged lines kept around a change on each side. */
export const DEFAULT_CONTEXT = 3

/**
 * Cells in the LCS matrix above which the middle is reported as one replaced
 * region. 2000 × 2000 lines is already 16 MB of Int32 and seconds of work.
 */
export const MAX_LCS_CELLS = 4_000_000

export type DiffLineKind = 'context' | 'add' | 'remove'

export type DiffLine = {
  kind: DiffLineKind
  text: string
  /** 1-based line number in the old text; null for an insertion. */
  oldLine: number | null
  /** 1-based line number in the new text; null for a deletion. */
  newLine: number | null
}

/** Unchanged lines omitted between hunks; `skipped` is how many. */
export type DiffGap = {
  kind: 'gap'
  skipped: number
}

export type DiffRow = DiffLine | DiffGap

export type LineDiff = {
  /** Rows with unchanged context collapsed to `context` lines each side. */
  rows: DiffRow[]
  /** Changed-line counts for the whole input, independent of collapsing. */
  added: number
  removed: number
}

/** Split text into lines, ignoring line-ending style and a final newline. */
function splitLines(text: string): string[] {
  let normalised = text.replace(/\r\n?/g, '\n')
  let lines = normalised.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** One step of the line diff, before line numbers are attached. */
type Step = {
  kind: DiffLineKind
  text: string
}

/**
 * LCS over two line arrays. Equal lines are context, and a tie goes to the
 * removal (old text before new text).
 */
function diffMiddle(oldLines: string[], newLines: string[]): Step[] {
  let oldCount = oldLines.length
  let newCount = newLines.length
  if (oldCount === 0) {
    return newLines.map(text => ({ kind: 'add', text }))
  }
  if (newCount === 0) {
    return oldLines.map(text => ({ kind: 'remove', text }))
  }
  if (oldCount * newCount > MAX_LCS_CELLS) {
    return [
      ...oldLines.map(text => ({ kind: 'remove' as DiffLineKind, text })),
      ...newLines.map(text => ({ kind: 'add' as DiffLineKind, text })),
    ]
  }

  let width = newCount + 1
  let lengths = new Int32Array((oldCount + 1) * width)
  for (let oldIndex = oldCount - 1; oldIndex >= 0; oldIndex--) {
    for (let newIndex = newCount - 1; newIndex >= 0; newIndex--) {
      lengths[oldIndex * width + newIndex] =
        oldLines[oldIndex] === newLines[newIndex]
          ? lengths[(oldIndex + 1) * width + newIndex + 1] + 1
          : Math.max(
              lengths[(oldIndex + 1) * width + newIndex],
              lengths[oldIndex * width + newIndex + 1],
            )
    }
  }

  let steps: Step[] = []
  let oldIndex = 0
  let newIndex = 0
  while (oldIndex < oldCount && newIndex < newCount) {
    if (oldLines[oldIndex] === newLines[newIndex]) {
      steps.push({ kind: 'context', text: oldLines[oldIndex] })
      oldIndex++
      newIndex++
    } else if (
      lengths[(oldIndex + 1) * width + newIndex] >=
      lengths[oldIndex * width + newIndex + 1]
    ) {
      steps.push({ kind: 'remove', text: oldLines[oldIndex] })
      oldIndex++
    } else {
      steps.push({ kind: 'add', text: newLines[newIndex] })
      newIndex++
    }
  }
  while (oldIndex < oldCount) {
    steps.push({ kind: 'remove', text: oldLines[oldIndex] })
    oldIndex++
  }
  while (newIndex < newCount) {
    steps.push({ kind: 'add', text: newLines[newIndex] })
    newIndex++
  }
  return steps
}

/** The diff as ordered steps, before line numbers and hunk collapsing. */
function diffSteps(oldText: string, newText: string): Step[] {
  let oldLines = splitLines(oldText)
  let newLines = splitLines(newText)

  let prefix = 0
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  let middleOld = oldLines.slice(prefix, oldLines.length - suffix)
  let middleNew = newLines.slice(prefix, newLines.length - suffix)
  let middle = diffMiddle(middleOld, middleNew)

  let steps: Step[] = []
  for (let line = 0; line < prefix; line++) {
    steps.push({ kind: 'context', text: oldLines[line] })
  }
  steps.push(...middle)
  for (let line = oldLines.length - suffix; line < oldLines.length; line++) {
    steps.push({ kind: 'context', text: oldLines[line] })
  }
  return steps
}

/**
 * Diff two texts line by line, with line numbers and unchanged context
 * collapsed. An identical pair produces no rows at all.
 */
export function diffLines(
  oldText: string,
  newText: string,
  options: { context?: number } = {},
): LineDiff {
  let context = options.context ?? DEFAULT_CONTEXT
  if (!Number.isInteger(context) || context < 0) {
    throw new Error('context must be a non-negative integer')
  }

  let steps = diffSteps(oldText, newText)

  let added = 0
  let removed = 0
  let lines: DiffLine[] = []
  let oldLine = 1
  let newLine = 1
  for (let step of steps) {
    if (step.kind === 'add') {
      added++
      lines.push({ kind: 'add', text: step.text, oldLine: null, newLine })
      newLine++
    } else if (step.kind === 'remove') {
      removed++
      lines.push({ kind: 'remove', text: step.text, oldLine, newLine: null })
      oldLine++
    } else {
      lines.push({
        kind: 'context',
        text: step.text,
        oldLine,
        newLine,
      })
      oldLine++
      newLine++
    }
  }

  let rows: DiffRow[] = []
  let changed: number[] = []
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].kind !== 'context') changed.push(index)
  }

  let previousEnd = 0
  let cursor = 0
  while (cursor < changed.length) {
    let start = Math.max(0, changed[cursor] - context)
    let end = Math.min(lines.length, changed[cursor] + context + 1)
    cursor++
    // Grow the run while the next change is close enough for the two context
    // windows to touch; a wider gap becomes its own hunk.
    while (cursor < changed.length && changed[cursor] - context <= end) {
      end = Math.min(lines.length, changed[cursor] + context + 1)
      cursor++
    }
    if (start > previousEnd) {
      rows.push({ kind: 'gap', skipped: start - previousEnd })
    }
    rows.push(...lines.slice(start, end))
    previousEnd = end
  }
  if (rows.length > 0 && previousEnd < lines.length) {
    rows.push({ kind: 'gap', skipped: lines.length - previousEnd })
  }

  return { rows, added, removed }
}

export type LineCounts = {
  added: number
  removed: number
}

/**
 * Count changed lines without building rows or collapsing context. The upload
 * path stores this against the version so the list can show a badge without
 * downloading a single payload.
 */
export function countLineDiff(oldText: string, newText: string): LineCounts {
  let added = 0
  let removed = 0
  for (let step of diffSteps(oldText, newText)) {
    if (step.kind === 'add') added++
    else if (step.kind === 'remove') removed++
  }
  return { added, removed }
}
