export const HTML_PREVIEW_MAX_BYTES = 2 * 1024 * 1024

export function isHtmlPath(filePath: string): boolean {
  let slash = filePath.lastIndexOf('/')
  let dot = filePath.lastIndexOf('.')
  let ext = dot > slash ? filePath.slice(dot + 1).toLowerCase() : ''
  return ext === 'html' || ext === 'htm'
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

/**
 * Insert a `<base href>` right after the opening `<head>` tag (case-insensitive),
 * or prepend it when the document has no head. Every other byte of the HTML
 * stays untouched; the iframe sandbox, not this function, blocks execution.
 */
export function injectBaseHref(html: string, baseHref: string): string {
  let tag = `<base href="${escapeAttribute(baseHref)}">`
  let match = /<head(?:\s[^>]*)?>/i.exec(html)
  if (!match) return tag + html
  let end = match.index + match[0].length
  return html.slice(0, end) + tag + html.slice(end)
}
