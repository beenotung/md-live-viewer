/**
 * Ordering for file and folder names, shared by the viewer's server and client
 * so the index, the palette tree and search results cannot drift apart.
 *
 * Decisions, all deliberate:
 *
 * - `numeric: true` is the fix: `day2` sorts before `day10` and `v2` before
 *   `v10`. It also treats zero padding as equal (`day02` == `day2`), which a
 *   code-point sort did not.
 * - the locale is `'en'`, not `undefined`: the default locale follows the host,
 *   so the same folder could order differently on two machines. A fixed locale
 *   makes tests and bug reports reproducible; accented letters still sort next
 *   to their base letter.
 * - `caseFirst: 'upper'` keeps the old `<` order for names that differ only in
 *   case (`A` before `a`, and the two stay distinct). Case is no longer the
 *   primary key though: `apple` now sorts before `Zebra`, where code points put
 *   every uppercase name first. That is ordinary alphabetical order and part of
 *   what a collator buys.
 * - punctuation is not preserved from `<`: `_` sorts before `-` and `.`, so
 *   `a_b` now precedes `a-b` (code-point order put `-` first). This is the
 *   collator's table and the visible price of using one.
 */
let nameCollator = new Intl.Collator('en', {
  numeric: true,
  caseFirst: 'upper',
})

/** Compare two names the way a reader expects to see them listed. */
export function compareNames(a: string, b: string): number {
  return nameCollator.compare(a, b)
}
