/**
 * Version gate for the `md-share` launcher.
 *
 * `node:sqlite` arrived in Node 22.5.0 behind `--experimental-sqlite` and lost
 * the flag in 22.13.0 (and 23.4.0), so the floor is not one major version:
 * 22.0 has no module at all, 22.5–22.12 refuse to load it without the flag,
 * and 23.0–23.3 are in the same position. The viewer never imports this.
 */

/** `process.versions.node` → [major, minor], or null when it is unreadable. */
function readMajorMinor(version: string): [number, number] | null {
  let match = /^(\d+)\.(\d+)/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2])]
}

/**
 * True when `import 'node:sqlite'` works without `--experimental-sqlite`.
 * An unreadable string is refused rather than guessed at.
 */
export function isSupportedNode(version: string): boolean {
  let pair = readMajorMinor(version)
  if (!pair) return false
  let [major, minor] = pair
  if (major >= 24) return true
  if (major === 23) return minor >= 4
  if (major === 22) return minor >= 13
  return false
}

/** One stderr line that names the requirement and the version found. */
export function unsupportedNodeMessage(version: string): string {
  return `md-share needs Node.js 22.13+ or 23.4+ (node:sqlite without a flag); this is Node.js ${version}`
}
