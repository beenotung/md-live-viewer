import { micromark } from 'micromark'
import { gfm, gfmHtml } from 'micromark-extension-gfm'
import DOMPurify from 'dompurify'
import mermaid from 'mermaid'
import katex from 'katex'
// Prism mutates a shared global, so import the core first, then languages.
import Prism from 'prismjs'
import 'prismjs/components/prism-markup'
import 'prismjs/components/prism-clike'
import 'prismjs/components/prism-javascript'
import 'prismjs/components/prism-typescript'
import 'prismjs/components/prism-jsx'
import 'prismjs/components/prism-tsx'
import 'prismjs/components/prism-json'
import 'prismjs/components/prism-yaml'
import 'prismjs/components/prism-bash'
import 'prismjs/components/prism-python'
import 'prismjs/components/prism-markdown'
import 'prismjs/components/prism-sql'
import 'prismjs/components/prism-go'
import 'prismjs/components/prism-rust'
import 'prismjs/components/prism-css'
import 'prismjs/components/prism-diff'

import { compareNames } from '../shared/compare-names.ts'
import {
  CSV_TABLE_MAX_BYTES,
  buildCsvTable,
  csvSeparatorForPath,
  csvTruncationNote,
  isCsvPath,
  parseCsv,
} from '../shared/csv.ts'
import { diffLines } from '../shared/line-diff.ts'
import type { DiffLine, DiffRow, LineDiff } from '../shared/line-diff.ts'
import {
  directoryPageUrl,
  directoryRawUrl,
  resolveDirectoryPath,
} from '../shared/directory-paths.ts'
import {
  HTML_PREVIEW_MAX_BYTES,
  injectBaseHref,
  isHtmlPath,
} from '../shared/html-preview.ts'

mermaid.initialize({ startOnLoad: false, theme: 'default' })

let content = document.querySelector<HTMLElement>('#content')!
let currentPath = document.querySelector<HTMLElement>('#currentPath')!
let statusNode = document.querySelector<HTMLElement>('#status')!
let openBtn = document.querySelector<HTMLButtonElement>('#openBtn')!
let indexBtn = document.querySelector<HTMLAnchorElement>('#indexBtn')!
let toast = document.querySelector<HTMLElement>('#toast')!

let palette = document.querySelector<HTMLDialogElement>('#palette')!
let paletteInput = document.querySelector<HTMLInputElement>('#paletteInput')!
let paletteList = document.querySelector<HTMLUListElement>('#paletteList')!
let paletteEmpty = document.querySelector<HTMLElement>('#paletteEmpty')!
let paletteModeBtn = document.querySelector<HTMLButtonElement>('#paletteMode')!
let paletteModeIcon = document.querySelector<HTMLElement>('#paletteModeIcon')!
let paletteModeLabel = document.querySelector<HTMLElement>('#paletteModeLabel')!

let themeBtn = document.querySelector<HTMLButtonElement>('#themeBtn')!
let themeIcon = document.querySelector<HTMLElement>('#themeIcon')!
let copyPathBtn = document.querySelector<HTMLButtonElement>('#copyPathBtn')!
/** Share mode's own button: the viewer keeps `copyPathBtn` for paths. */
let copyLinkBtn = document.querySelector<HTMLButtonElement>('#copyLinkBtn')!
let archiveLink = document.querySelector<HTMLAnchorElement>('#archiveLink')!
let copyRawBtn = document.querySelector<HTMLButtonElement>('#copyRawBtn')!
let printBtn = document.querySelector<HTMLButtonElement>('#printBtn')!
let wrapBtn = document.querySelector<HTMLButtonElement>('#wrapBtn')!
let brandNode = document.querySelector<HTMLElement>('header .brand')!

let allFiles: string[] = []
/** `path → mtime/size`, from `/api/files`; used by the index table. */
let fileEntries = new Map<string, { path: string; mtimeMs: number; size: number }>()
/** Paths matched by `.gitignore` in the served root (empty outside a repo). */
let ignoredFiles = new Set<string>()
/** Whether the served root is a git work tree (decides the `flag` column). */
let isGitRepo = false
let paletteResults: string[] = []
let paletteActiveIndex = 0
let paletteItems: HTMLLIElement[] = []
let paletteSource: string[] = []
let paletteMode: 'list' | 'tree' = 'list'
const expandedDirs = new Set<string>()

let currentFilePath: string | null = null
/** Directory slug when the file page belongs to a shared directory. */
let currentDirectorySlug: string | null = null
/** The current member's filename inside that directory (nested paths included). */
let currentDirectoryFilename: string | null = null
/** Slug of the currently open shared file (files mode only). */
let currentSharedSlug: string | null = null
/** Index scope when the page shows the document index; null = not index mode. */
let currentIndex: string | null = null
let currentRaw = ''
let serverRoot = ''
let renderToken = 0
let markdownPreviewBody: HTMLElement | null = null
let toastTimeout: number | undefined
let paletteSearchToken = 0
/** Which shell `boot()` chose; files mode wires none of the folder UI. */
let pageMode: 'folder' | 'files' = 'folder'

// "Recently changed" tracking (block-level diff with decay).
// A block stays highlighted until it is older than the fade window (time) OR
// more than MAX_RECENT_UPDATES live updates have happened since (whichever
// comes first) — the update cap bounds clutter during edit bursts.
// The fade window is set by the server's `--fade` option and read from
// /api/config (0 disables the highlighting).
let lastUnitKeys: string[] = []
const recentChanges = new Map<string, { at: number; gen: number }>()
let recentTtlMs = 300000
const MAX_RECENT_UPDATES = 5
let updateGeneration = 0
let recentTimer: number | undefined
// Logical clock that pauses while the tab is hidden, so changes never fade
// before the user actually sees them (and relative order is preserved).
let hiddenSince: number | null = null
let pausedMs = 0
function logicalNow(): number {
  return (hiddenSince ?? Date.now()) - pausedMs
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hiddenSince = Date.now()
  } else if (hiddenSince !== null) {
    pausedMs += Date.now() - hiddenSince
    hiddenSince = null
    let now = logicalNow()
    pruneRecent(now)
    applyRecentStyles(now)
  }
})

function showToast(message: string) {
  toast.textContent = message
  toast.classList.add('show')
  clearTimeout(toastTimeout)
  toastTimeout = window.setTimeout(() => toast.classList.remove('show'), 1800)
}

// ---------------------------------------------------------------------------
// Markdown rendering (ported from html-markdown-editor for feature parity)
// ---------------------------------------------------------------------------

// Inline HTML is part of what this viewer supports (`<img>`, `<details>`,
// `<kbd>`, icon links, ...), but the Markdown is untrusted: `<img src=x
// onerror=…>` would execute in the same origin that holds the share cookie
// and per-file keys. DOMPurify runs on the Markdown output only — before KaTeX
// and Mermaid inject their own MathML/SVG — so their generated markup is never
// rewritten or stripped. `data:` is narrowed to images; DOMPurify also accepts
// it for audio/video by default.
DOMPurify.addHook('uponSanitizeAttribute', (_node, data) => {
  let name = data.attrName.toLowerCase()
  if (name !== 'href' && name !== 'src' && name !== 'xlink:href') return
  let value = data.attrValue.trim()
  if (!/^data:/i.test(value)) return
  if (/^data:image\//i.test(value)) return
  data.keepAttr = false
})

function markdownToHtml(markdownText: string) {
  let { markdownText: source, iconLinkBlocks } = extractIconLinks(markdownText)

  let html = micromark(source, {
    allowDangerousHtml: true,
    // avoid treating `~$2 / (~$16)` as strikethrough; `~~this~~` still works
    extensions: [gfm({ singleTilde: false })],
    htmlExtensions: [gfmHtml()],
  })

  for (let { placeholder, html: blockHtml } of iconLinkBlocks) {
    html = html.replace(placeholder, blockHtml)
  }

  // Sanitise before the KaTeX/Mermaid passes add DOM of their own.
  html = DOMPurify.sanitize(html)

  let container = document.createElement('div')
  container.innerHTML = html
  container.querySelectorAll('input[type="checkbox"]').forEach(input => {
    input.removeAttribute('disabled')
  })
  return container.innerHTML.trim()
}

function extractIconLinks(markdownText: string) {
  markdownText = markdownText.replace(
    /\[(\s*<svg[\s\S]*?<\/svg>\s*)\]\((\S+?)(?:\s+(?:"([^"]*)"|'([^']*)'))?\)/gi,
    (_, svg, url, title1, title2) => {
      let title = title1 || title2
      let titleAttr = title ? ` title="${title}"` : ''
      return `<a href="${url}"${titleAttr}>${svg.trim()}</a>`
    },
  )

  let iconLinkBlocks: { placeholder: string; html: string }[] = []
  markdownText = markdownText.replace(
    /<a\s[^>]*>[\s\S]*?<svg[\s\S]*?<\/svg>[\s\S]*?<\/a>/gi,
    (html, offset: number) => {
      let lineStart = markdownText.lastIndexOf('\n', offset - 1) + 1
      let lineEnd = markdownText.indexOf('\n', offset)
      if (lineEnd == -1) lineEnd = markdownText.length
      let line = markdownText.slice(lineStart, lineEnd)
      let entireLine = line.replace(html, '').trim().length == 0
      let placeholder = `%%ICON_LINK_${iconLinkBlocks.length + 1}%%`
      html = html.replace(/>\s+</g, '><').trim()
      iconLinkBlocks.push({ placeholder, html })
      return entireLine ? `\n\n${placeholder}\n\n` : placeholder
    },
  )
  return { markdownText, iconLinkBlocks }
}

function normalizeTableCells(container: HTMLElement) {
  let changed = true
  while (changed) {
    changed = false
    container.querySelectorAll('th,td').forEach(cell => {
      for (;;) {
        let child = cell.lastElementChild
        if (!child || !isEmptyBlock(child)) break
        child.remove()
        changed = true
      }
      if (cell.childNodes.length !== 1) return
      let child = cell.firstElementChild
      if (!child) return
      let tagName = child.tagName.toLowerCase()
      if (tagName !== 'p' && tagName !== 'div') return
      if (child.closest('pre,code,.katex,.katex-inline,.katex-block')) return
      child.outerHTML = child.innerHTML
      changed = true
    })
  }
}

function isEmptyBlock(node: Node | null): boolean {
  if (!(node instanceof HTMLElement)) return false
  if (!node.parentElement) return false
  let tagName = node.tagName.toLowerCase()
  if (tagName !== 'p' && tagName !== 'div') return false
  let html = node.innerHTML.trim()
  return html.length === 0 || html === '<br>'
}

function renderLatex(container: HTMLElement) {
  // Unwrap <pre><code>…$$…</code></pre> written as a code block for display math.
  let html = container.innerHTML
  html = html.replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/g, (_, inner) => {
    if (inner.includes('$$')) return inner
    return `<pre><code>${inner}</code></pre>`
  })
  container.innerHTML = html

  // Render both $$block$$ and $inline$ math, per text node, skipping code
  // contexts — so `$$block$$` written as inline code stays literal.
  let mathPattern =
    /\$\$([\s\S]+?)\$\$|(?<![A-Za-z$])\$([^\$\n]+?)\$(?!\$|\d)/g
  let walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  let textNodes: Text[] = []
  for (;;) {
    let node = walker.nextNode()
    if (!node) break
    let parent = node.parentElement
    if (!parent) continue
    if (parent.closest('pre, code, math, .katex-inline, .katex-block')) continue
    textNodes.push(node as Text)
  }
  for (let textNode of textNodes) {
    let text = textNode.textContent ?? ''
    let replaced = text.replace(
      mathPattern,
      (full, blockMath: string | undefined, inlineMath: string | undefined) => {
        try {
          if (blockMath !== undefined) {
            let math = blockMath.trim()
            if (!math) return ''
            let rendered = katex.renderToString(math, {
              displayMode: true,
              throwOnError: false,
            })
            return `<div class="katex-block" style="display:flex;justify-content:center;padding:0.5rem;">${rendered}</div>`
          }
          if (!inlineMath) return full
          let rendered = katex.renderToString(inlineMath, {
            displayMode: false,
            throwOnError: false,
          })
          return `<span class="katex-inline">${rendered}</span>`
        } catch {
          return full
        }
      },
    )
    if (replaced === text) continue
    let template = document.createElement('span')
    template.innerHTML = replaced
    textNode.replaceWith(...Array.from(template.childNodes))
  }
}

let mermaidCounter = 0
async function renderMermaid(container: HTMLElement) {
  let elements = container.querySelectorAll(
    'pre.language-mermaid, code.language-mermaid',
  )
  for (let code of elements) {
    let pre =
      code.tagName === 'PRE'
        ? (code as HTMLPreElement)
        : (code.closest('pre') as HTMLPreElement)
    if (!pre) continue
    let source = code.textContent || ''
    if (!source.trim()) continue
    let id = `mermaid-${++mermaidCounter}`
    try {
      let { svg } = await mermaid.render(id, source)
      let div = document.createElement('div')
      div.className = 'mermaid-diagram'
      div.innerHTML = svg
      pre.replaceWith(div)
    } catch (error) {
      console.error('Mermaid render error:', error)
    }
  }
}

// ---------------------------------------------------------------------------
// "Recently changed" highlighting (block-level diff + time decay)
// ---------------------------------------------------------------------------

/** Units are top-level blocks; a list's items and a table's rows are units too. */
function changeUnits(): { el: HTMLElement; key: string }[] {
  let units: { el: HTMLElement; key: string }[] = []
  let add = (el: HTMLElement) => units.push({ el, key: blockKey(el) })
  let root =
    content.querySelector('.markdown-view') && markdownPreviewBody
      ? markdownPreviewBody
      : content
  for (let el of Array.from(root.children) as HTMLElement[]) {
    let tag = el.tagName.toLowerCase()
    if (tag === 'ul' || tag === 'ol') {
      for (let item of Array.from(el.children) as HTMLElement[]) add(item)
    } else if (tag === 'table') {
      for (let row of Array.from(el.querySelectorAll('tr')) as HTMLElement[]) add(row)
    } else {
      add(el)
    }
  }
  return units
}

function blockKey(el: HTMLElement): string {
  let text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  return `${el.tagName.toLowerCase()}\u0000${text}`
}

/** A change is still "recent" if it's young enough in both time and updates. */
function isRecent(entry: { at: number; gen: number }, now: number): boolean {
  return (
    recentTtlMs > 0 &&
    now - entry.at <= recentTtlMs &&
    updateGeneration - entry.gen <= MAX_RECENT_UPDATES
  )
}

function pruneRecent(now: number) {
  for (let [key, entry] of recentChanges) {
    if (!isRecent(entry, now)) recentChanges.delete(key)
  }
}

function applyRecentStyles(now: number) {
  for (let { el, key } of changeUnits()) {
    let entry = recentChanges.get(key)
    if (!entry || !isRecent(entry, now)) {
      if (el.style.backgroundColor) el.style.removeProperty('background-color')
      el.classList.remove('recently-changed')
      continue
    }
    let intensity = Math.max(0, 1 - (now - entry.at) / recentTtlMs)
    el.classList.add('recently-changed')
    el.style.backgroundColor = `rgba(34, 197, 94, ${(intensity * 0.16).toFixed(3)})`
  }
}

function ensureRecentTimer() {
  if (recentTimer !== undefined) return
  recentTimer = window.setInterval(() => {
    let now = logicalNow()
    pruneRecent(now)
    applyRecentStyles(now)
    if (recentChanges.size === 0) {
      clearInterval(recentTimer)
      recentTimer = undefined
    }
  }, 500)
}

/**
 * Compare the just-rendered units against the previous render and stamp the
 * new/changed ones. `trackChanges` is false for a freshly opened file (reset
 * baseline, no highlight) and true when re-rendering the same file after a
 * live update.
 */
function updateChangeHighlights(trackChanges: boolean) {
  let units = changeUnits()
  if (!trackChanges) {
    recentChanges.clear()
    lastUnitKeys = units.map(unit => unit.key)
    applyRecentStyles(logicalNow())
    return
  }

  updateGeneration++
  let oldCounts = new Map<string, number>()
  for (let key of lastUnitKeys) oldCounts.set(key, (oldCounts.get(key) ?? 0) + 1)

  let now = logicalNow()
  for (let unit of units) {
    let count = oldCounts.get(unit.key) ?? 0
    if (count > 0) {
      oldCounts.set(unit.key, count - 1) // unchanged — keep its existing timer
    } else {
      recentChanges.set(unit.key, { at: now, gen: updateGeneration }) // added/changed
    }
  }

  lastUnitKeys = units.map(unit => unit.key)
  pruneRecent(now)
  applyRecentStyles(now)
  if (recentChanges.size > 0) ensureRecentTimer()
}

/** Render sanitised markdown, KaTeX, Mermaid and Prism into a container. */
async function renderMarkdownInto(container: HTMLElement, markdownText: string) {
  let html = markdownToHtml(markdownText)
  container.innerHTML = html
  normalizeTableCells(container)
  renderLatex(container)
  highlightCodeBlocks(container)
  addCodeCopyButtons(container)
  addInlineCodeCopy(container)
  await renderMermaid(container)
}

/** Render raw markdown into the content pane with a Preview | Source toggle. */
async function renderMarkdown(markdownText: string, options: { trackChanges?: boolean } = {}) {
  let token = ++renderToken
  let view = document.createElement('div')
  view.className = 'markdown-view'
  let previewBody = document.createElement('div')
  previewBody.className = 'markdown-preview-body'
  let sourceBody = document.createElement('div')
  sourceBody.className = 'markdown-source-body'
  let sourceRendered = false
  markdownPreviewBody = previewBody

  let viewMode: FileViewMode = 'preview'
  let syncMode = () => {
    if (viewMode === 'preview') {
      sourceBody.remove()
      if (!previewBody.isConnected) view.append(previewBody)
      return
    }
    if (!sourceRendered) {
      renderPlainTextInto(sourceBody, 'markdown.md', markdownText)
      sourceRendered = true
    }
    previewBody.remove()
    view.append(sourceBody)
  }
  let toggle = createFileViewToggle({
    format: 'md',
    ariaLabel: 'Markdown view mode',
    onChange: mode => {
      viewMode = mode
      syncMode()
    },
  })
  viewMode = toggle.getMode()

  view.append(toggle.toolbar)
  content.replaceChildren(view)
  if (viewMode === 'preview') {
    view.append(previewBody)
  } else {
    syncMode()
  }

  await renderMarkdownInto(previewBody, markdownText)
  if (token !== renderToken) return
  rewriteRelativeUrls(previewBody)
  updateChangeHighlights(options.trackChanges === true)
}

/** Apply Prism syntax highlighting to code blocks. */
function highlightCodeBlocks(container: HTMLElement) {
  for (let code of container.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')) {
    // Skip anything Mermaid/KaTeX has already replaced or owns.
    if (code.closest('.mermaid-diagram, .katex, .katex-block')) continue
    let language = (code.className.match(/language-([\w-]+)/)?.[1] ?? '').toLowerCase()
    if (!language || language === 'mermaid') continue
    let grammar = Prism.languages[language]
    if (!grammar) continue
    try {
      code.innerHTML = Prism.highlight(code.textContent ?? '', grammar, language)
      code.parentElement?.classList.add('code-highlighted')
    } catch (error) {
      console.error('Prism highlight error:', error)
    }
  }
}

const CODE_COPY_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>'

/** Add a "copy" button to each code block. */
function addCodeCopyButtons(container: HTMLElement) {
  for (let pre of container.querySelectorAll<HTMLPreElement>('pre')) {
    if (pre.closest('.mermaid-diagram')) continue
    let code = pre.querySelector('code')
    if (!code) continue
    let button = document.createElement('button')
    button.type = 'button'
    button.className = 'code-copy'
    button.innerHTML = CODE_COPY_ICON
    button.title = 'Copy code'
    button.onclick = async () => {
      try {
        await navigator.clipboard.writeText(code!.textContent ?? '')
        button.innerHTML = CHECK_ICON
        showToast('Copied code')
        setTimeout(() => (button.innerHTML = CODE_COPY_ICON), 1200)
      } catch {
        showToast('Clipboard blocked')
      }
    }
    pre.appendChild(button)
  }
}

/**
 * Make plain inline `code` click-to-copy. Skipped inside links (so the link
 * still works) and inside fenced blocks / KaTeX / Mermaid.
 */
function addInlineCodeCopy(container: HTMLElement) {
  for (let code of container.querySelectorAll<HTMLElement>('code')) {
    if (code.closest('pre, a, .katex, .katex-inline, .katex-block, .mermaid-diagram')) {
      continue
    }
    code.classList.add('code-inline-copy')
    code.title = 'Click to copy'
    code.addEventListener('click', async () => {
      // Keep normal text selection (a drag) working.
      if (String(window.getSelection() ?? '').trim().length > 0) return
      try {
        await navigator.clipboard.writeText(code.textContent ?? '')
        showToast('Copied')
        code.classList.add('copied')
        setTimeout(() => code.classList.remove('copied'), 700)
      } catch {
        showToast('Clipboard blocked')
      }
    })
  }
}

/**
 * Convert a DOM range into plain text with one line per block, so pasting it
 * into a chat app keeps the paragraph and list structure. Copying the rendered
 * HTML directly loses those newlines, because the browser treats them as
 * layout whitespace rather than characters.
 */
function nodeToPlainText(
  node: Node,
  opts: { inPre?: boolean; prefix?: string; pre?: string[] } = {},
): string {
  if (node.nodeType === Node.TEXT_NODE) {
    let text = node.textContent ?? ''
    if (opts.inPre) return text
    if (text === '') return ''
    // A newline means indentation between block elements; a bare space
    // separates inline elements and must survive, or "a <b>b</b>" loses it.
    if (!text.trim()) return /[\r\n]/.test(text) ? '' : ' '
    return text.replace(/\s+/g, ' ')
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  let el = node as HTMLElement
  let tag = el.tagName.toLowerCase()

  if (tag === 'br') return '\n'
  // Keep the rule as a textual separator; leading/trailing ones are stripped
  // later, so a section ending at a rule does not gain a dangling "---".
  if (tag === 'hr') return '\n---\n'
  // Fenced blocks keep their own line breaks and indentation. Stash them so the
  // whitespace cleanup cannot touch them, then restore after the cleanup.
  if (tag === 'pre') {
    let code = el.textContent ?? ''
    if (!opts.pre) return '\n' + code + '\n'
    let index = opts.pre.push(code) - 1
    return `\n\u0000${index}\u0000\n`
  }

  if (tag === 'ul' || tag === 'ol') {
    let out = '\n'
    let index = 0
    for (let child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() !== 'li') continue
      index++
      let marker = tag === 'ol' ? `${index}. ` : '・'
      // The container owns the numbering: it passes an empty prefix so the
      // <li> branch renders the item body only.
      let body = nodeToPlainText(child, { prefix: '', pre: opts.pre })
      out += marker + body.trim() + '\n'
    }
    return out
  }

  let inner = ''
  for (let child of Array.from(el.childNodes)) {
    inner += nodeToPlainText(child, opts)
  }

  if (tag === 'tr') {
    let cells = Array.from(el.children)
      .filter(child => /^(td|th)$/.test(child.tagName.toLowerCase()))
      .map(child => nodeToPlainText(child, opts).trim())
    return '\n' + cells.join(' | ') + '\n'
  }
  if (tag === 'td' || tag === 'th') return inner.trim()
  if (tag === 'li') return (opts.prefix ?? '・') + inner.trim() + '\n'

  let isBlock =
    /^(p|div|section|article|header|footer|blockquote|h[1-6]|table|thead|tbody|figure|figcaption)$/.test(
      tag,
    )
  return isBlock ? '\n' + inner + '\n' : inner
}

function rangeToPlainText(range: Range): string {
  let fragment = range.cloneContents()
  // `cloneContents` returns only the selected children, so a selection made
  // *inside* a <pre> arrives without its <pre> wrapper. Check the live DOM to
  // keep code-block whitespace intact.
  let startElement =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement
  let inPre = !!startElement?.closest('pre')

  // Same problem for lists: a selection starting inside an <li> yields bare
  // <li> nodes, so the <ol> cannot number them. Derive the ordinal from the
  // live list instead, starting at the first item the range touches.
  let orderedList = startElement?.closest('ol')
  let ordinal = 1
  if (orderedList) {
    let items = Array.from(orderedList.children).filter(
      child => child.tagName.toLowerCase() === 'li',
    )
    let firstTouched = items.findIndex(item => range.intersectsNode(item))
    ordinal = firstTouched >= 0 ? firstTouched + 1 : 1
  }

  let pre: string[] = []
  let out = ''
  for (let node of Array.from(fragment.childNodes)) {
    let options: { inPre?: boolean; prefix?: string; pre?: string[] } = { inPre, pre }
    if (node.nodeType === Node.ELEMENT_NODE) {
      let tag = (node as HTMLElement).tagName.toLowerCase()
      if (tag === 'li') {
        options.prefix = orderedList ? `${ordinal++}. ` : '・'
      }
    }
    out += nodeToPlainText(node, options)
  }
  let text = out
    .replace(/[ \t]+\n/g, '\n')
    // A space after a soft break is inline content, not indentation.
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  // A rule at either edge is an artefact of where the selection stopped, not
  // a separator the user asked for.
  text = text.replace(/^---\n+/, '').replace(/\n+---$/, '').trim()
  return text.replace(/\u0000(\d+)\u0000/g, (_, index) => pre[Number(index)] ?? '')
}

/**
 * Floating "copy plain text" button for the current selection. It follows the
 * caret (either drag direction), keeps the selection alive on click, copies a
 * block-aware plain-text rendering instead of the browser's HTML copy, and
 * steps aside once the selected text scrolls out of view.
 */
function setupSelectionCopy() {
  let button = document.querySelector<HTMLButtonElement>('#copyPlainBtn')!
  let hide = () => {
    button.hidden = true
  }

  // Track whether a drag is in progress: mid-drag the button must stay usable,
  // after release it should follow the text instead.
  let pointerDown = false
  document.addEventListener('mousedown', () => {
    pointerDown = true
  })
  document.addEventListener('mouseup', () => {
    if (!pointerDown) return
    pointerDown = false
    update()
  })
  window.addEventListener('blur', () => {
    pointerDown = false
  })

  // Keep the text selection when the button is pressed.
  button.addEventListener('mousedown', event => event.preventDefault())
  button.addEventListener('click', async () => {
    let selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return
    let text = rangeToPlainText(selection.getRangeAt(0))
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      showToast(`Copied ${text.length} chars as plain text`)
      hide()
      selection.removeAllRanges()
    } catch {
      showToast('Clipboard blocked')
    }
  })

  let update = () => {
    let selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return hide()
    }
    let range = selection.getRangeAt(0)
    if (!content.contains(range.commonAncestorContainer)) return hide()
    if (String(selection).trim().length < 3) return hide()

    // Where did the drag finish? A backwards selection has the same range but
    // the focus sits at the start, so the button must sit at the top instead.
    // (A collapsed range's rect is empty in Firefox, so compare offsets rather
    // than measuring the caret.)
    let focusAtStart =
      selection.focusNode === range.startContainer &&
      selection.focusOffset === range.startOffset
    let rects = Array.from(range.getClientRects()).filter(r => r.height > 0)
    let anchor: DOMRect | null = focusAtStart
      ? (rects[0] ?? null)
      : (rects[rects.length - 1] ?? null)
    if (!anchor) anchor = range.getBoundingClientRect()
    if (!anchor || (anchor.width === 0 && anchor.height === 0 && anchor.top === 0)) {
      return hide()
    }

    button.hidden = false
    let width = button.offsetWidth || 132
    let height = button.offsetHeight || 28
    // A long selection can run past the viewport, especially when the user
    // scrolls mid-drag. Follow the caret while it is visible, otherwise pin to
    // the viewport corner so the button never leaves.
    let offscreen = anchor.bottom < 0 || anchor.top > window.innerHeight
    if (offscreen) {
      // While the pointer is still down the user is mid-drag (often scrolling
      // to extend the selection), so keep the button reachable. After release
      // a scroll means they are just reading — follow the text and hide.
      if (!pointerDown) return hide()
      button.style.left = `${window.innerWidth - width - 24}px`
      button.style.top = `${window.innerHeight - height - 24}px`
      return
    }
    let top: number
    let preferredLeft: number
    if (focusAtStart) {
      // Backwards drag: the selection runs downward from the cursor, so putting
      // the button below would sit on the first numbered line. Sit above it
      // instead, right edge on the cursor.
      let above = anchor.top - height - 8
      top = above >= 8 ? above : anchor.bottom + 8
      preferredLeft = anchor.left - width
    } else {
      // Forward drag: below the last line, left edge on the cursor.
      let below = anchor.bottom + height + 12 < window.innerHeight
      top = below ? anchor.bottom + 8 : Math.max(8, anchor.top - height - 8)
      preferredLeft = anchor.right
    }
    let left = Math.min(
      window.innerWidth - width - 8,
      Math.max(8, preferredLeft),
    )
    button.style.top = `${top}px`
    button.style.left = `${left}px`
  }

  // Reposition on scroll (any container) and on resize; the handler decides
  // whether to follow the text or step aside.
  let scheduled = false
  let reposition = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      update()
    })
  }
  // The note scrolls inside <main>, not the window: `scroll` does not bubble,
  // so listen in the capture phase to catch scrolling on any container.
  document.addEventListener('scroll', reposition, { passive: true, capture: true })
  window.addEventListener('resize', reposition)

  document.addEventListener('selectionchange', update)
}

/** Tooltip for a relative link in a shared upload: there is nothing to open. */
const NO_SIBLING_TITLE =
  'This is a shared file: it has no sibling files, so a relative link cannot be opened.'
const DIRECTORY_ESCAPE_TITLE =
  'This relative link would escape the shared directory.'

/**
 * Rewrite relative image/link URLs so they load through the file server
 * instead of resolving against the viewer's own URL. Links to other markdown
 * files navigate inside the viewer; other files open as raw.
 *
 * A loose shared file is addressed by slug and has no siblings, so a relative
 * URL has no path to resolve against. There, links go inert (the text stays,
 * the navigation is dropped) and images keep the author's `src`, which the
 * browser requests and gets a 404 for — the rest of the page still renders.
 * A directory member resolves within its directory instead; references that
 * would escape it are rejected. Never route either through `/api/file` or
 * `/raw/`: those would answer 404 and the failed load would replace the page.
 */
function rewriteRelativeUrls(root: HTMLElement = content) {
  if (pageMode === 'files' && currentDirectorySlug) {
    rewriteDirectoryRelativeUrls(currentDirectorySlug, currentDirectoryFilename, root)
    return
  }
  let baseDir = currentFilePath
    ? currentFilePath.slice(0, currentFilePath.lastIndexOf('/') + 1)
    : ''

  for (let image of root.querySelectorAll<HTMLImageElement>('img[src]')) {
    let value = image.getAttribute('src')
    if (!value || isAbsoluteUrl(value)) continue
    if (pageMode === 'files') {
      if (!image.title) image.title = NO_SIBLING_TITLE
      continue
    }
    let resolved = resolveRelative(baseDir, value)
    if (resolved) image.setAttribute('src', `/raw/${resolved}`)
  }

  for (let anchor of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    let value = anchor.getAttribute('href')
    if (!value || value.startsWith('#')) continue
    if (isAbsoluteUrl(value)) {
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noreferrer')
      continue
    }
    if (pageMode === 'files') {
      // Inert: no href means no navigation, no history entry and no `#` hash.
      anchor.removeAttribute('href')
      anchor.setAttribute('title', NO_SIBLING_TITLE)
      continue
    }
    let resolved = resolveRelative(baseDir, value)
    if (!resolved) continue
    let withoutAnchor = resolved.split('#')[0]
    if (isMarkdownPath(withoutAnchor)) {
      // A real hash href, so middle-click / Ctrl+click open that file in a new
      // tab; a plain click changes the hash and followUrl loads it in place.
      anchor.setAttribute('href', `#file=${encodePathForHash(withoutAnchor)}`)
      continue
    }
    anchor.setAttribute('href', `/raw/${resolved}`)
    anchor.setAttribute('target', '_blank')
    anchor.setAttribute('rel', 'noreferrer')
  }
}

/** Relative references on a directory member page stay inside the directory. */
function rewriteDirectoryRelativeUrls(
  directorySlug: string,
  memberFilename: string | null = null,
  root: HTMLElement = content,
) {
  let slash = memberFilename ? memberFilename.lastIndexOf('/') : -1
  let baseDirectory = slash === -1 ? '' : memberFilename!.slice(0, slash)
  for (let image of root.querySelectorAll<HTMLImageElement>('img[src]')) {
    let value = image.getAttribute('src')
    if (!value || isAbsoluteUrl(value)) continue
    let resolved = resolveDirectoryPath(value, baseDirectory)
    if (!resolved.ok) {
      image.removeAttribute('src')
      if (!image.title) image.title = DIRECTORY_ESCAPE_TITLE
      continue
    }
    image.setAttribute(
      'src',
      directoryRawUrl(directorySlug, resolved.path, resolved.suffix),
    )
  }

  for (let anchor of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    let value = anchor.getAttribute('href')
    if (!value || value.startsWith('#')) continue
    if (isAbsoluteUrl(value)) {
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noreferrer')
      continue
    }
    let resolved = resolveDirectoryPath(value, baseDirectory)
    if (!resolved.ok) {
      anchor.removeAttribute('href')
      anchor.setAttribute('title', DIRECTORY_ESCAPE_TITLE)
      continue
    }
    if (isMarkdownPath(resolved.path)) {
      anchor.setAttribute(
        'href',
        directoryPageUrl(directorySlug, resolved.path, resolved.suffix),
      )
      continue
    }
    anchor.setAttribute(
      'href',
      directoryRawUrl(directorySlug, resolved.path, resolved.suffix),
    )
    anchor.setAttribute('target', '_blank')
    anchor.setAttribute('rel', 'noreferrer')
  }
}

function isAbsoluteUrl(value: string) {
  return /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')
}

function isMarkdownPath(filePath: string) {
  return /\.(md|markdown|mdx|mdown|mkd)$/i.test(filePath)
}

/** Resolve `value` relative to `baseDir`, dropping any `#fragment`. */
function resolveRelative(baseDir: string, value: string): string | null {
  try {
    let path = new URL(baseDir + value, 'file:///').pathname
    return decodeURIComponent(path.replace(/^\/+/, ''))
  } catch {
    return null
  }
}

function updateEmptyState() {
  if (currentFilePath || currentIndex !== null) return
  content.innerHTML = /* html */ `<div class="empty">
    <p>No file open.</p>
    <p><a href="#index">Browse all documents</a>, or press <kbd>Ctrl</kbd> + <kbd>P</kbd> to search.</p>
  </div>`
}

/** `<a>` to the index of `scope`, so middle-click / Ctrl+click work. */
function indexLink(scope: string, label: string) {
  let link = document.createElement('a')
  link.className = 'index-link'
  link.href = scope ? `#index=${encodePathForHash(scope)}` : '#index'
  link.textContent = label
  return link
}

/** The served root's folder name, for the first breadcrumb crumb. */
function rootLabel() {
  let name = serverRoot.split('/').filter(Boolean).pop()
  return name ?? 'index'
}

/** Where the Index button points: a file's folder, or the scope's parent. */
function indexTarget() {
  let path = currentFilePath ?? currentIndex
  if (!path) return ''
  let slash = path.lastIndexOf('/')
  return slash === -1 ? '' : path.slice(0, slash)
}

/** Reflect the current view on the Index button: its href (so middle-click and
 *  Ctrl/Cmd-click work natively), active tint, and what the click will do. */
function updateIndexButton() {
  let target = indexTarget()
  indexBtn.classList.toggle('active', currentIndex !== null)
  indexBtn.href = target ? `#index=${encodePathForHash(target)}` : '#index'
  indexBtn.title = currentFilePath
    ? "Index of this file's folder"
    : currentIndex
      ? 'Up one folder'
      : 'All documents, grouped by folder'
}

/** Show the document index for `scope` ('' = the whole root). */
function showIndex(scope: string, mode: 'push' | 'replace' = 'push') {
  currentFilePath = null
  currentIndex = scope
  updateIndexButton()
  currentRaw = ''
  currentPath.textContent = scope ? `${scope}/` : ''
  document.title = scope ? `${scope}/ - md-live-viewer` : 'md-live-viewer'
  copyPathBtn.disabled = false
  copyPathBtn.title = `Copy folder path: ${scope ? absolutePathFor(scope) : serverRoot}`
  copyRawBtn.disabled = false
  copyRawBtn.title = 'Copy file list (relative paths)'
  printBtn.disabled = false
  printBtn.title = 'Save this index as PDF (opens the print dialog)'
  renderIndex(scope)
  updateUrlHash(mode)
}

/** Every document under `scope`, grouped by the next folder below it. */
function renderIndex(scope: string) {
  content.textContent = ''
  content.scrollTop = 0
  let prefix = scope ? `${scope}/` : ''
  let files = allFiles.filter(file => file.startsWith(prefix))

  let page = document.createElement('div')
  page.className = 'index-page'

  let crumbs = document.createElement('nav')
  crumbs.className = 'index-crumbs'
  crumbs.appendChild(indexLink('', rootLabel()))
  let walked = ''
  for (let segment of scope ? scope.split('/') : []) {
    walked = walked ? `${walked}/${segment}` : segment
    crumbs.appendChild(document.createTextNode(' / '))
    crumbs.appendChild(indexLink(walked, segment))
  }
  page.appendChild(crumbs)

  let count = document.createElement('p')
  count.className = 'index-count'
  count.textContent = `${files.length} document${files.length === 1 ? '' : 's'}`
  page.appendChild(count)

  if (files.length === 0) {
    let empty = document.createElement('p')
    empty.className = 'index-empty'
    empty.textContent = scope
      ? `No documents under ${scope}/`
      : 'No documents in this folder'
    page.appendChild(empty)
    content.appendChild(page)
    return
  }

  // Group by the next folder below `scope`; '' = files directly inside it.
  let groups = new Map<string, string[]>()
  for (let file of files) {
    let rest = file.slice(prefix.length)
    let slash = rest.indexOf('/')
    let group = slash === -1 ? '' : rest.slice(0, slash)
    let list = groups.get(group)
    if (list) list.push(rest)
    else groups.set(group, [rest])
  }
  let names = [...groups.keys()].sort((a, b) =>
    a === b ? 0 : a === '' ? -1 : b === '' ? 1 : compareNames(a, b),
  )

  // The flag column only makes sense when the root is a git work tree.
  let columns = isGitRepo
    ? ['Path', 'Modified', 'Size', 'Flag']
    : ['Path', 'Modified', 'Size']

  // One table per folder, each with its own header row (like the reference).
  let addTable = (name: string, items: string[]) => {
    let head = document.createElement('h2')
    head.className = 'index-folder'
    if (name) {
      head.appendChild(indexLink(scope ? `${scope}/${name}` : name, `${name}/`))
    } else {
      head.textContent = scope ? 'files here' : 'root files'
    }
    let badge = document.createElement('span')
    badge.className = 'index-folder-count'
    badge.textContent = String(items.length)
    head.appendChild(badge)
    page.appendChild(head)

    let table = document.createElement('table')
    table.className = 'index-table'
    let thead = document.createElement('thead')
    let headRow = document.createElement('tr')
    for (let label of columns) {
      let th = document.createElement('th')
      th.textContent = label
      headRow.appendChild(th)
    }
    thead.appendChild(headRow)
    table.appendChild(thead)

    let tbody = document.createElement('tbody')
    for (let item of items.sort(compareNames)) {
      let full = scope ? `${scope}/${item}` : item
      let entry = fileEntries.get(full)
      let row = document.createElement('tr')

      let pathCell = document.createElement('td')
      let link = document.createElement('a')
      link.href = `#file=${encodePathForHash(full)}`
      link.textContent = full
      pathCell.appendChild(link)
      row.appendChild(pathCell)

      let timeCell = document.createElement('td')
      timeCell.className = 'index-time'
      timeCell.textContent = entry ? formatModified(entry.mtimeMs) : ''
      row.appendChild(timeCell)

      let sizeCell = document.createElement('td')
      sizeCell.className = 'index-size'
      sizeCell.textContent = entry ? formatBytes(entry.size) : ''
      row.appendChild(sizeCell)

      if (isGitRepo) {
        let flagCell = document.createElement('td')
        if (ignoredFiles.has(full)) {
          let flag = document.createElement('span')
          flag.className = 'index-flag'
          flag.textContent = 'gitignored'
          flagCell.appendChild(flag)
        }
        row.appendChild(flagCell)
      }

      tbody.appendChild(row)
    }
    table.appendChild(tbody)
    page.appendChild(table)
  }

  for (let name of names) addTable(name, groups.get(name)!)
  content.appendChild(page)
}

/** `2026-11-17 23:37` in local time; empty when the stat failed. */
function formatModified(mtimeMs: number) {
  if (!mtimeMs) return ''
  let date = new Date(mtimeMs)
  let pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// ---------------------------------------------------------------------------
// URL hash — makes the open file bookmarkable / shareable across browsers
// ---------------------------------------------------------------------------

/**
 * Encode a path for the URL fragment, keeping `/` literal (it is a legal
 * fragment character). This keeps links readable — Firefox shows `%2F`
 * verbatim, Chrome decodes it, so literal `/` is consistent in both.
 */
function encodePathForHash(path: string): string {
  return encodeURIComponent(path).replaceAll('%2F', '/')
}

function decodeHashPart(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

type HashState = { file: string | null; index: string | null }

/**
 * Read the target from the URL: `#file=<path>`, `#index` / `#index=<folder>`,
 * or the legacy bare `#<path>`. The served root is fixed by the CLI, so only
 * the path is encoded.
 */
function readStateFromHash(): HashState {
  let hash = location.hash.replace(/^#/, '')
  // A query string may be appended for cache-busting (`#file=a.md?t=123`); it is
  // not part of the path. A literal '?' in a filename has to be percent-encoded.
  let queryStart = hash.indexOf('?')
  if (queryStart !== -1) hash = hash.slice(0, queryStart)
  if (!hash) return { file: null, index: null }

  let file: string | null = null
  let index: string | null = null
  for (let part of hash.split('&')) {
    let separator = part.indexOf('=')
    let key = separator === -1 ? part : part.slice(0, separator)
    let value =
      separator === -1 ? '' : decodeHashPart(part.slice(separator + 1))
    if (key === 'file') file = value
    else if (key === 'index') index = normalizeScope(value)
  }
  if (index !== null) return { file: null, index }
  if (file !== null) return { file, index: null }
  if (!hash.includes('=')) {
    // Legacy: bare path.
    return { file: decodeHashPart(hash), index: null }
  }
  return { file: null, index: null }
}

/** `#index=/memory/` and `#index=memory` both mean `memory`. */
function normalizeScope(scope: string): string {
  return scope.replace(/^\/+/, '').replace(/\/+$/, '')
}

function updateUrlHash(mode: 'push' | 'replace' = 'replace') {
  let next =
    currentIndex !== null
      ? currentIndex
        ? `#index=${encodePathForHash(currentIndex)}`
        : '#index'
      : currentFilePath
        ? `#file=${encodePathForHash(currentFilePath)}`
        : ''
  if (location.hash === next) return
  let url = location.pathname + location.search + next
  if (mode === 'push') history.pushState(null, '', url)
  else history.replaceState(null, '', url)
}

// ---------------------------------------------------------------------------
// Non-Markdown files (images, audio, video, PDF)
// ---------------------------------------------------------------------------

const IMAGE_EXTENSIONS = new Set(['png', 'apng', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov', 'mkv'])
type MediaKind = 'image' | 'audio' | 'video' | 'pdf'

/** Which built-in viewer fits `filePath`, or null for Markdown / plain text. */
function mediaKind(filePath: string): MediaKind | null {
  let slash = filePath.lastIndexOf('/')
  let dot = filePath.lastIndexOf('.')
  if (dot <= slash) return null
  let ext = filePath.slice(dot + 1).toLowerCase()
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio'
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (ext === 'pdf') return 'pdf'
  return null
}

/** URL that serves `relativePath` raw, with each segment percent-encoded. */
function rawUrl(relativePath: string): string {
  if (pageMode === 'files' && currentDirectorySlug) {
    return directoryRawUrl(currentDirectorySlug, relativePath)
  }
  return '/raw/' + relativePath.split('/').map(encodeURIComponent).join('/')
}

/**
 * URL for the HTML "Open page ↗" action. In files mode the HTML is rendered
 * through `?preview=1` (CSP sandbox) because plain `/raw` stays a text/plain
 * download; in the folder viewer `/raw` already serves text/html.
 */
function fileOpenPageUrl(filePath: string): string {
  if (pageMode === 'files') {
    if (currentDirectorySlug) {
      return directoryRawUrl(
        currentDirectorySlug,
        currentDirectoryFilename ?? filePath,
        '?preview=1',
      )
    }
    let slug = currentSharedSlug ?? filePath
    return `/raw/${encodeURIComponent(slug)}?preview=1`
  }
  return rawUrl(filePath)
}

/** Lower-case extension without the dot, or '' when there is none. */
function fileExtension(filePath: string): string {
  let slash = filePath.lastIndexOf('/')
  let dot = filePath.lastIndexOf('.')
  return dot > slash ? filePath.slice(dot + 1).toLowerCase() : ''
}

/** Bundled Prism languages, keyed by file extension. */
const CODE_LANGUAGES: Record<string, string> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  ts: 'typescript', tsx: 'tsx',
  json: 'json', jsonc: 'json',
  yml: 'yaml', yaml: 'yaml',
  sh: 'bash', bash: 'bash', zsh: 'bash',
  py: 'python',
  go: 'go', rs: 'rust',
  css: 'css',
  html: 'markup', htm: 'markup', xml: 'markup',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown', mdown: 'markdown', mkd: 'markdown',
  sql: 'sql',
}

/**
 * Render a non-Markdown text file verbatim — no Markdown interpretation — so
 * `.py`/`.json`/config files are not mangled into headings and emphasis.
 */
function renderPlainTextInto(container: HTMLElement, filePath: string, text: string) {
  let language = CODE_LANGUAGES[fileExtension(filePath)]
  let pre = document.createElement('pre')
  pre.className = 'plain-text'
  let code = document.createElement('code')
  if (language) code.className = `language-${language}`
  code.textContent = text
  pre.append(code)
  container.replaceChildren(pre)
  if (language) highlightCodeBlocks(container)
  addCodeCopyButtons(container)
}

type FileViewMode = 'preview' | 'source'
type FileViewFormat = 'md' | 'html' | 'csv'

const FILE_VIEW_KEYS: Record<FileViewFormat, string> = {
  md: 'md-live-viewer:file-view-md',
  html: 'md-live-viewer:file-view-html',
  csv: 'md-live-viewer:file-view-csv',
}

function readFileViewMode(format: FileViewFormat): FileViewMode {
  try {
    let value = localStorage.getItem(FILE_VIEW_KEYS[format])
    return value === 'source' ? 'source' : 'preview'
  } catch {
    return 'preview'
  }
}

function saveFileViewMode(format: FileViewFormat, mode: FileViewMode) {
  try {
    localStorage.setItem(FILE_VIEW_KEYS[format], mode)
  } catch {
    // private mode / disabled storage: the toggle still works for this page
  }
}

/** Shared `Preview | Source` segmented control for markdown, HTML and CSV. */
function createFileViewToggle(options: {
  format: FileViewFormat
  ariaLabel: string
  onChange: (mode: FileViewMode) => void
}): {
  toolbar: HTMLElement
  getMode: () => FileViewMode
  setMode: (mode: FileViewMode) => void
} {
  let toolbar = document.createElement('div')
  toolbar.className = 'file-toolbar'
  let modeToggle = document.createElement('div')
  modeToggle.className = 'file-mode-toggle'
  modeToggle.setAttribute('role', 'group')
  modeToggle.setAttribute('aria-label', options.ariaLabel)
  let previewBtn = document.createElement('button')
  previewBtn.type = 'button'
  previewBtn.className = 'file-mode-btn'
  previewBtn.textContent = 'Preview'
  let sourceBtn = document.createElement('button')
  sourceBtn.type = 'button'
  sourceBtn.className = 'file-mode-btn'
  sourceBtn.textContent = 'Source'
  modeToggle.append(previewBtn, sourceBtn)
  toolbar.append(modeToggle)

  let mode = readFileViewMode(options.format)
  let syncButtons = () => {
    previewBtn.setAttribute('aria-pressed', String(mode === 'preview'))
    sourceBtn.setAttribute('aria-pressed', String(mode === 'source'))
  }
  let setMode = (next: FileViewMode) => {
    if (mode === next) return
    mode = next
    saveFileViewMode(options.format, mode)
    syncButtons()
    options.onChange(mode)
  }
  previewBtn.addEventListener('click', () => setMode('preview'))
  sourceBtn.addEventListener('click', () => setMode('source'))
  syncButtons()
  return { toolbar, getMode: () => mode, setMode }
}

const CSV_NUMBER_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function csvCell(tag: 'th' | 'td', value: string): HTMLTableCellElement {
  let cell = document.createElement(tag)
  cell.textContent = value
  if (value) cell.title = value
  if (tag === 'td' && CSV_NUMBER_PATTERN.test(value.trim())) {
    cell.className = 'csv-number'
  }
  return cell
}

function renderOversizedCsvInto(
  container: HTMLElement,
  filePath: string,
  text: string,
) {
  let view = document.createElement('div')
  view.className = 'csv-view'
  let note = document.createElement('p')
  note.className = 'csv-note'
  note.textContent =
    'This CSV file is larger than 5 MB, so it is shown as plain text. Download it to open it as a table.'
  let body = document.createElement('div')
  renderPlainTextInto(body, filePath, text)
  view.append(note, body)
  container.replaceChildren(view)
}

function renderCsvViewInto(
  container: HTMLElement,
  filePath: string,
  text: string,
) {
  if (text.length > CSV_TABLE_MAX_BYTES) {
    renderOversizedCsvInto(container, filePath, text)
    return
  }
  let separator = csvSeparatorForPath(filePath, text)
  let rawRows = parseCsv(text, separator)

  let view = document.createElement('div')
  view.className = 'csv-view'

  let viewMode: FileViewMode = 'preview'
  let toggle = createFileViewToggle({
    format: 'csv',
    ariaLabel: 'CSV view mode',
    onChange: mode => {
      viewMode = mode
      renderView()
    },
  })
  viewMode = toggle.getMode()
  let toolbar = toggle.toolbar

  let headerLabel = document.createElement('label')
  headerLabel.className = 'csv-header-toggle'
  let headerCheckbox = document.createElement('input')
  headerCheckbox.type = 'checkbox'
  headerCheckbox.checked = true
  headerLabel.append(headerCheckbox, ' First row is header')

  let note = document.createElement('p')
  note.className = 'csv-note'
  note.hidden = true

  let viewport = document.createElement('div')
  viewport.className = 'csv-view-body'

  toolbar.append(headerLabel)
  view.append(toolbar, note, viewport)
  container.replaceChildren(view)

  let hasHeader = true

  let renderTableView = () => {
    let table = buildCsvTable(rawRows, { hasHeader })
    let noteText = csvTruncationNote(table)
    note.textContent = noteText
    note.hidden = !noteText

    if (!table.header && table.rows.length === 0) {
      let empty = document.createElement('p')
      empty.className = 'csv-empty'
      empty.textContent = 'This CSV file is empty.'
      viewport.replaceChildren(empty)
      return
    }

    let tableEl = document.createElement('table')
    tableEl.className = 'csv-table'
    if (table.header) {
      let thead = document.createElement('thead')
      let tr = document.createElement('tr')
      for (let value of table.header) tr.append(csvCell('th', value))
      thead.append(tr)
      tableEl.append(thead)
    }
    let tbody = document.createElement('tbody')
    for (let row of table.rows) {
      let tr = document.createElement('tr')
      for (let value of row) tr.append(csvCell('td', value))
      tbody.append(tr)
    }
    tableEl.append(tbody)

    let wrapper = document.createElement('div')
    wrapper.className = 'csv-table-wrap'
    wrapper.append(tableEl)
    viewport.replaceChildren(wrapper)
  }

  let renderView = () => {
    let showPreview = viewMode === 'preview'
    headerLabel.hidden = !showPreview
    if (showPreview) {
      renderTableView()
    } else {
      note.hidden = true
      renderPlainTextInto(viewport, filePath, text)
    }
  }

  headerCheckbox.addEventListener('change', () => {
    hasHeader = headerCheckbox.checked
    if (viewMode === 'preview') renderTableView()
  })

  renderView()
}

function htmlPreviewBaseHref(filePath: string): string {
  let raw = rawUrl(filePath)
  return raw.slice(0, raw.lastIndexOf('/') + 1)
}

function renderHtmlViewInto(
  container: HTMLElement,
  filePath: string,
  text: string,
) {
  let view = document.createElement('div')
  view.className = 'html-view'

  let viewMode: FileViewMode = 'preview'
  let toggle = createFileViewToggle({
    format: 'html',
    ariaLabel: 'HTML view mode',
    onChange: mode => {
      viewMode = mode
      renderView()
    },
  })
  viewMode = toggle.getMode()

  let body = document.createElement('div')
  body.className = 'html-view-body'

  let openPageLink = document.createElement('a')
  openPageLink.className = 'file-open-page'
  openPageLink.textContent = 'Open page ↗'
  openPageLink.href = fileOpenPageUrl(filePath)
  openPageLink.target = '_blank'
  openPageLink.rel = 'noreferrer'
  toggle.toolbar.append(openPageLink)

  view.append(toggle.toolbar, body)
  container.replaceChildren(view)

  let displayName = filePath.slice(filePath.lastIndexOf('/') + 1) || filePath

  let renderView = () => {
    if (viewMode !== 'preview') {
      renderPlainTextInto(body, filePath, text)
      return
    }
    if (text.length > HTML_PREVIEW_MAX_BYTES) {
      let note = document.createElement('p')
      note.className = 'csv-note'
      note.textContent = 'Too large to preview — see Source'
      body.replaceChildren(note)
      return
    }
    let frame = document.createElement('iframe')
    frame.className = 'html-preview-frame'
    frame.title = displayName
    // sandbox="allow-same-origin" (and never allow-scripts): the page still
    // cannot execute scripts, submit forms, open popups or navigate us, so it
    // cannot read our cookies/storage/API. A bare sandbox="" (opaque origin)
    // makes Chrome's device emulation lay the frame out at half its width
    // (innerWidth 173 for a 348px frame at DPR 2), so the page is unusable on
    // a phone; allow-same-origin avoids that without re-enabling scripts.
    frame.setAttribute('sandbox', 'allow-same-origin')
    if (pageMode === 'files') {
      // Shared /raw is text/plain + attachment for html, so feed the already
      // loaded text through srcdoc with a <base> for relative assets.
      frame.srcdoc = injectBaseHref(text, htmlPreviewBaseHref(filePath))
    } else {
      // The folder viewer's /raw serves html as text/html, so relative assets
      // resolve against the file's own URL.
      frame.src = rawUrl(filePath)
    }
    body.replaceChildren(frame)
  }

  renderView()
}

function renderFileTextInto(
  container: HTMLElement,
  filePath: string,
  text: string,
) {
  if (isCsvPath(filePath)) {
    renderCsvViewInto(container, filePath, text)
    return
  }
  if (isHtmlPath(filePath)) {
    renderHtmlViewInto(container, filePath, text)
    return
  }
  renderPlainTextInto(container, filePath, text)
}

function renderPlainText(filePath: string, text: string) {
  renderFileTextInto(content, filePath, text)
}

/** Show a non-Markdown file directly (never through the Markdown renderer). */
function renderMedia(kind: MediaKind, relativePath: string, displayName?: string) {
  let src = rawUrl(relativePath)
  let name = displayName || relativePath.slice(relativePath.lastIndexOf('/') + 1)
  let wrap = document.createElement('div')

  if (kind === 'image') {
    wrap.className = 'media-view'
    let img = document.createElement('img')
    img.src = src
    img.alt = name
    wrap.append(img)
  } else if (kind === 'audio' || kind === 'video') {
    wrap.className = 'media-view'
    let card = document.createElement('div')
    card.className = 'media-card'
    let label = document.createElement('div')
    label.className = 'media-name'
    label.textContent = name
    let media: HTMLMediaElement =
      kind === 'audio' ? document.createElement('audio') : document.createElement('video')
    media.controls = true
    media.src = src
    card.append(label, media)
    wrap.append(card)
  } else {
    let frame = document.createElement('iframe')
    frame.className = 'media-frame'
    frame.src = src
    frame.title = name
    wrap.append(frame)
  }

  content.replaceChildren(wrap)
}

/** Point the UI at `path` (title, hash, recents, buttons) without rendering. */
function setCurrentFilePath(path: string, historyMode: 'push' | 'replace' = 'push') {
  currentFilePath = path
  currentIndex = null
  updateIndexButton()
  currentPath.textContent = path
  document.title = `${path} - md-live-viewer`
  localStorage.setItem('md-live-viewer:last', path)
  rememberFile(path)
  updateUrlHash(historyMode)
  copyPathBtn.disabled = false
  printBtn.disabled = false
  copyRawBtn.title = 'Copy raw Markdown'
  copyPathBtn.title = `Copy path: ${currentAbsolutePath() ?? path}`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  let units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`
}

/** Friendly name for common non-previewable types, shown on the card. */
const FILE_KIND: Record<string, string> = {
  pptx: 'PowerPoint', ppt: 'PowerPoint', ppsx: 'PowerPoint', pps: 'PowerPoint',
  docx: 'Word', doc: 'Word', xlsx: 'Excel', xls: 'Excel',
  odt: 'ODF text', ods: 'ODF sheet', odp: 'ODF slides',
  pages: 'Pages', numbers: 'Numbers', key: 'Keynote',
  zip: 'Zip archive', rar: 'RAR archive', '7z': '7z archive', tar: 'Tar archive',
  gz: 'Gzip', tgz: 'Gzip', bz2: 'Bzip2', xz: 'XZ',
  exe: 'Windows app', dll: 'Library', so: 'Library', dylib: 'Library', bin: 'Binary',
  dmg: 'Disk image', iso: 'Disk image', apk: 'Android app', jar: 'Java archive',
  psd: 'Photoshop', ai: 'Illustrator', db: 'Database', sqlite: 'Database',
}

type SharedArchiveEntry = {
  path: string
  size: number
  compressedSize: number
}

/** Card for a file the viewer cannot display (Office files, archives, ...). */
function renderUnsupported(
  relativePath: string,
  size?: number,
  displayName?: string,
) {
  let name = displayName || relativePath.slice(relativePath.lastIndexOf('/') + 1)
  let ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''

  let wrap = document.createElement('div')
  wrap.className = 'media-view'
  let card = document.createElement('div')
  card.className = 'file-card'

  let icon = document.createElement('div')
  icon.className = 'file-icon'
  icon.textContent = (ext || 'file').toUpperCase().slice(0, 5)

  let title = document.createElement('div')
  title.className = 'file-name'
  title.textContent = name

  let meta = document.createElement('div')
  meta.className = 'file-meta'
  meta.textContent = [
    FILE_KIND[ext],
    typeof size === 'number' ? formatBytes(size) : null,
    'preview not supported',
  ]
    .filter(Boolean)
    .join(' · ')

  let link = document.createElement('a')
  link.className = 'file-open'
  link.href = rawUrl(relativePath)
  // In share mode this card is only rendered for the `download` viewer,
  // whose raw response is always Content-Disposition: attachment. The folder
  // viewer's /raw sends no attachment header, so unsupported files there keep
  // the new-tab open affordance.
  if (pageMode === 'files') {
    link.download = name.slice(name.lastIndexOf('/') + 1)
    link.rel = 'noreferrer'
    link.textContent = 'Download'
  } else {
    link.target = '_blank'
    link.rel = 'noreferrer'
    link.textContent = 'Open ↗'
  }

  card.append(icon, title, meta, link)
  wrap.append(card)
  content.replaceChildren(wrap)
}

function archiveEntryUrl(file: SharedFile, entryPath: string): string {
  let separator = file.raw_url.includes('?') ? '&' : '?'
  return `${file.raw_url}${separator}entry=${encodeURIComponent(entryPath)}`
}

function archiveEntriesUrl(file: SharedFile): string {
  let base = file.directory_slug
    ? `/api/directories/${encodeURIComponent(file.directory_slug)}/files/${encodeURIComponent(file.slug)}/entries`
    : `/api/files/${encodeURIComponent(file.slug)}/entries`
  return `${base}?version=${encodeURIComponent(String(file.version))}`
}

const ARCHIVE_PREVIEW_TEXT_MAX_BYTES = 1024 * 1024
const ARCHIVE_PREVIEW_IMAGE_MAX_BYTES = 20 * 1024 * 1024
const ARCHIVE_CSV_EXTENSIONS = new Set(['csv', 'tsv'])
const ARCHIVE_TEXT_EXTENSIONS = new Set([
  'txt', 'log',
  'json', 'jsonc', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'sh', 'bash', 'zsh', 'py', 'go', 'rs', 'sql', 'css',
  'c', 'h', 'cc', 'cpp', 'hpp', 'java', 'rb', 'php', 'lua', 'swift', 'kt', 'kts',
])
type ArchivePreviewKind = 'image' | 'pdf' | 'video' | 'audio' | 'markdown' | 'csv' | 'text'

function archivePreviewKind(entryPath: string): ArchivePreviewKind | null {
  let ext = fileExtension(entryPath)
  if (IMAGE_EXTENSIONS.has(ext) && ext !== 'svg') return 'image'
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio'
  if (ext === 'pdf') return 'pdf'
  if (isMarkdownPath(entryPath)) return 'markdown'
  if (ARCHIVE_CSV_EXTENSIONS.has(ext)) return 'csv'
  if (ARCHIVE_TEXT_EXTENSIONS.has(ext)) return 'text'
  return null
}

function archivePreviewWithinCap(
  entry: SharedArchiveEntry,
  kind: ArchivePreviewKind,
): boolean {
  if (kind === 'text' || kind === 'markdown' || kind === 'csv') {
    return entry.size <= ARCHIVE_PREVIEW_TEXT_MAX_BYTES
  }
  if (kind === 'image') {
    return entry.size <= ARCHIVE_PREVIEW_IMAGE_MAX_BYTES
  }
  return true
}

function showArchivePreviewMessage(panel: HTMLElement, message: string) {
  let status = document.createElement('p')
  status.className = 'archive-empty'
  status.textContent = message
  panel.replaceChildren(status)
}

async function archivePreviewError(response: Response): Promise<string> {
  let message = `HTTP ${response.status}`
  let contentType = response.headers.get('content-type') ?? ''
  try {
    if (contentType.includes('application/json')) {
      let data = (await response.json()) as { error?: unknown }
      if (typeof data.error === 'string' && data.error) message = data.error
    } else {
      let text = (await response.text()).trim()
      if (text) message = `${text} (HTTP ${response.status})`
    }
  } catch {
    // keep the status fallback
  }
  return message.startsWith('Could not read this zip:')
    ? message
    : `Could not preview this entry: ${message}`
}

function archivePathElement(entryPath: string): HTMLSpanElement {
  let pathText = document.createElement('span')
  pathText.className = 'archive-path'
  pathText.title = entryPath
  let slash = entryPath.lastIndexOf('/')
  if (slash === -1) {
    let name = document.createElement('span')
    name.className = 'archive-path-name'
    name.textContent = entryPath
    pathText.append(name)
  } else {
    let dir = document.createElement('span')
    dir.className = 'archive-path-dir'
    dir.textContent = entryPath.slice(0, slash + 1)
    let name = document.createElement('span')
    name.className = 'archive-path-name'
    name.textContent = entryPath.slice(slash + 1)
    pathText.append(dir, name)
  }
  return pathText
}

async function renderArchivePreviewBody(options: {
  body: HTMLElement
  kind: ArchivePreviewKind
  entry: SharedArchiveEntry
  url: string
  isCurrent: () => boolean
}): Promise<void> {
  let { body, kind, entry, url, isCurrent } = options
  let fileName = entry.path.split('/').pop() || entry.path

  if (kind === 'image') {
    let img = document.createElement('img')
    img.className = 'archive-preview-image'
    img.alt = fileName
    img.addEventListener('error', () => {
      if (!isCurrent()) return
      showArchivePreviewMessage(
        body,
        'Could not preview this image — download it instead',
      )
    })
    img.addEventListener('click', event => {
      event.stopPropagation()
      if (!img.complete || img.naturalWidth === 0) return
      img.classList.toggle('zoomed')
    })
    img.src = url
    body.replaceChildren(img)
    return
  }
  if (kind === 'video') {
    let video = document.createElement('video')
    video.controls = true
    video.preload = 'metadata'
    video.src = url
    body.replaceChildren(video)
    return
  }
  if (kind === 'audio') {
    let audio = document.createElement('audio')
    audio.controls = true
    audio.preload = 'metadata'
    audio.src = url
    body.replaceChildren(audio)
    return
  }
  if (kind === 'pdf') {
    let frame = document.createElement('iframe')
    frame.src = url
    frame.title = fileName
    body.replaceChildren(frame)
    return
  }

  showArchivePreviewMessage(body, 'Loading…')
  let response: Response
  try {
    response = await fetch(url, { credentials: 'same-origin' })
  } catch (error) {
    if (!isCurrent()) return
    showArchivePreviewMessage(
      body,
      `Could not preview this entry: ${(error as Error).message}`,
    )
    return
  }
  if (!isCurrent()) return
  if (!response.ok) {
    let message = await archivePreviewError(response)
    if (!isCurrent()) return
    showArchivePreviewMessage(body, message)
    return
  }
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    if (!isCurrent()) return
    showArchivePreviewMessage(
      body,
      `Could not preview this entry: ${(error as Error).message}`,
    )
    return
  }
  if (!isCurrent()) return
  if (kind === 'markdown') {
    await renderMarkdownInto(body, text)
    if (!isCurrent()) return
  } else if (kind === 'csv') {
    renderCsvViewInto(body, entry.path, text)
  } else {
    renderPlainTextInto(body, entry.path, text)
  }
}

function openArchivePreviewDialog(options: {
  opener: HTMLButtonElement
  kind: ArchivePreviewKind
  entry: SharedArchiveEntry
  url: string
}) {
  let { opener, kind, entry, url } = options
  let fileName = entry.path.split('/').pop() || entry.path
  let dialog = document.createElement('dialog')
  dialog.className = 'archive-preview-dialog'
  dialog.setAttribute('aria-label', `Preview ${entry.path}`)

  let header = document.createElement('div')
  header.className = 'archive-preview-dialog-head'
  let title = archivePathElement(entry.path)
  title.classList.add('archive-preview-dialog-path')

  let actions = document.createElement('div')
  actions.className = 'archive-preview-dialog-actions'
  let download = document.createElement('a')
  download.className = 'archive-download'
  download.href = url
  download.download = fileName
  download.rel = 'noreferrer'
  download.textContent = 'Download'
  let open = document.createElement('a')
  open.className = 'archive-preview-open'
  open.href = url
  open.target = '_blank'
  open.rel = 'noreferrer'
  open.textContent = 'Open in new tab'
  let closeButton = document.createElement('button')
  closeButton.type = 'button'
  closeButton.className = 'archive-preview-close'
  closeButton.textContent = '✕'
  closeButton.title = 'Close (Esc)'
  closeButton.setAttribute('aria-label', 'Close')
  actions.append(download, open, closeButton)
  header.append(title, actions)

  let body = document.createElement('div')
  body.className = 'archive-preview-dialog-body'
  dialog.append(header, body)
  content.append(dialog)

  let closed = false
  let cleanup = () => {
    if (closed) return
    closed = true
    if (dialog.isConnected) dialog.remove()
    if (opener.isConnected) opener.focus()
  }
  let closeDialog = () => {
    if (closed) return
    if (dialog.open) dialog.close()
    cleanup()
  }
  dialog.addEventListener('close', cleanup)
  dialog.addEventListener('click', event => {
    if (event.target === dialog) closeDialog()
  })
  closeButton.addEventListener('click', closeDialog)

  dialog.showModal()
  closeButton.focus()
  void renderArchivePreviewBody({
    body,
    kind,
    entry,
    url,
    isCurrent: () => !closed && dialog.isConnected,
  })
}

/** List a shared zip's entries as flat paths, each with preview and download. */
function renderArchiveListing(
  file: SharedFile,
  entries: SharedArchiveEntry[],
): HTMLElement {
  if (entries.length === 0) {
    let empty = document.createElement('p')
    empty.className = 'archive-empty'
    empty.textContent = 'This archive has no files.'
    return empty
  }

  let sorted = [...entries].sort((left, right) =>
    left.path.localeCompare(right.path),
  )

  let list = document.createElement('ul')
  list.className = 'archive-list'
  for (let entry of sorted) {
    let item = document.createElement('li')
    item.className = 'archive-entry'
    item.dataset.path = entry.path

    let row = document.createElement('div')
    row.className = 'archive-row'

    let pathText = archivePathElement(entry.path)

    let size = document.createElement('span')
    size.className = 'archive-size'
    size.title = `${entry.size} bytes`
    size.textContent = formatBytes(entry.size)

    let link = document.createElement('a')
    link.className = 'archive-download'
    link.href = archiveEntryUrl(file, entry.path)
    link.download = entry.path.split('/').pop() || entry.path
    link.rel = 'noreferrer'
    link.textContent = 'Download'

    let kind = archivePreviewKind(entry.path)
    let previewButton: HTMLButtonElement | null = null
    if (kind && archivePreviewWithinCap(entry, kind)) {
      previewButton = document.createElement('button')
      previewButton.type = 'button'
      previewButton.className = 'archive-preview-toggle'
      previewButton.textContent = 'Preview'
      previewButton.setAttribute('aria-haspopup', 'dialog')
      let button = previewButton
      let entryUrl = archiveEntryUrl(file, entry.path)
      button.addEventListener('click', () => {
        openArchivePreviewDialog({
          opener: button,
          kind,
          entry,
          url: entryUrl,
        })
      })
    }

    row.append(pathText, size)
    if (previewButton) row.append(previewButton)
    row.append(link)
    item.append(row)
    list.append(item)
  }
  return list
}

/** Card for a shared zip; its entry list is fetched only when asked for. */
function renderArchive(file: SharedFile, share_key: string | null) {
  let view = document.createElement('div')
  view.className = 'archive-view'
  let card = document.createElement('div')
  card.className = 'file-card archive-card'

  let icon = document.createElement('div')
  icon.className = 'file-icon'
  icon.textContent = 'ZIP'

  let title = document.createElement('div')
  title.className = 'file-name'
  title.textContent = file.filename || file.title || file.slug

  let meta = document.createElement('div')
  meta.className = 'file-meta'
  meta.textContent = [
    'Zip archive',
    typeof file.size === 'number' ? formatBytes(file.size) : null,
  ]
    .filter(Boolean)
    .join(' · ')

  let link = document.createElement('a')
  link.className = 'file-open'
  link.href = file.raw_url
  link.download = (file.filename || file.slug || 'archive')
    .split('/')
    .pop() || 'archive.zip'
  link.rel = 'noreferrer'
  link.textContent = 'Download'

  let panel = document.createElement('div')
  panel.id = 'archiveEntryList'
  panel.className = 'archive-listing'
  panel.hidden = true

  let toggle = document.createElement('button')
  toggle.type = 'button'
  toggle.className = 'archive-toggle'
  toggle.textContent = 'Show files'
  toggle.setAttribute('aria-expanded', 'false')
  toggle.setAttribute('aria-controls', panel.id)

  card.append(icon, title, meta, link, toggle, panel)
  view.append(card)
  content.replaceChildren(view)
  content.scrollTop = 0

  let entries: SharedArchiveEntry[] | null = null
  let loading = false
  let expanded = false

  let showMessage = (message: string) => {
    let status = document.createElement('p')
    status.className = 'archive-empty'
    status.textContent = message
    panel.replaceChildren(status)
  }

  let renderPanel = () => {
    if (entries !== null) {
      panel.replaceChildren(renderArchiveListing(file, entries))
    }
  }

  let loadEntries = async () => {
    if (loading) return
    loading = true
    showMessage('Loading…')
    try {
      let response = await fetch(archiveEntriesUrl(file), {
        headers: share_key ? { 'X-Page-Key': share_key } : {},
      })
      if (!response.ok) {
        let message = `HTTP ${response.status}`
        try {
          let data = (await response.json()) as { error?: unknown }
          if (typeof data.error === 'string' && data.error) {
            message = data.error
          }
        } catch {
          // non-JSON error body
        }
        throw new Error(message)
      }
      let data = (await response.json()) as { entries?: SharedArchiveEntry[] }
      entries = Array.isArray(data.entries) ? data.entries : []
      loading = false
      if (expanded) renderPanel()
    } catch (error) {
      loading = false
      entries = null
      let reason = (error as Error).message
      let message = reason.startsWith('Could not read this zip:')
        ? reason
        : `Could not read this zip: ${reason}`
      if (expanded) showMessage(message)
    }
  }

  let setExpanded = (next: boolean) => {
    expanded = next
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.textContent = expanded ? 'Hide files' : 'Show files'
    panel.hidden = !expanded
    if (!expanded) return
    if (entries !== null) {
      renderPanel()
    } else if (!loading) {
      void loadEntries()
    } else {
      showMessage('Loading…')
    }
  }

  toggle.addEventListener('click', () => setExpanded(!expanded))
}

/** Point the UI at a file the viewer can't display, then show the card. */
function showUnsupported(
  relativePath: string,
  size?: number,
  historyMode: 'push' | 'replace' = 'push',
) {
  setCurrentFilePath(relativePath, historyMode)
  currentRaw = ''
  copyRawBtn.disabled = true
  printBtn.disabled = true
  content.scrollTop = 0
  renderUnsupported(relativePath, size)
}

// ---------------------------------------------------------------------------
// Click-to-enlarge (only for images already scaled down to fit)
// ---------------------------------------------------------------------------

let lightbox = document.querySelector<HTMLElement>('#lightbox')!
let lightboxImg = document.querySelector<HTMLImageElement>('#lightboxImg')!

/** True when the image is rendered smaller than its natural size. */
function isDownscaled(img: HTMLImageElement): boolean {
  return img.naturalWidth > img.clientWidth + 1 || img.naturalHeight > img.clientHeight + 1
}

function refreshZoomable(img: HTMLImageElement) {
  img.classList.toggle('zoomable', img.complete && img.naturalWidth > 0 && isDownscaled(img))
}

function openLightbox(img: HTMLImageElement) {
  lightboxImg.src = img.currentSrc || img.src
  lightboxImg.alt = img.alt
  lightbox.hidden = false
}

function closeLightbox() {
  lightbox.hidden = true
  lightboxImg.removeAttribute('src')
}

content.addEventListener(
  'load',
  event => {
    if (event.target instanceof HTMLImageElement) refreshZoomable(event.target)
  },
  true,
)

content.addEventListener('click', event => {
  if (!(event.target instanceof HTMLImageElement)) return
  if (event.target.closest('a')) return // images inside links keep navigating
  if (!isDownscaled(event.target)) return // already 1:1 — nothing to reveal
  event.preventDefault()
  openLightbox(event.target)
})

window.addEventListener('resize', () => {
  content.querySelectorAll('img').forEach(img => refreshZoomable(img))
})

lightbox.addEventListener('click', event => {
  if (event.target === lightbox || (event.target as HTMLElement).id === 'lightboxClose') {
    closeLightbox()
  }
})

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !lightbox.hidden) closeLightbox()
})

// ---------------------------------------------------------------------------
// Loading files
// ---------------------------------------------------------------------------

type LoadOptions = { silent?: boolean; history?: 'push' | 'replace' }

async function loadFile(relativePath: string, options: LoadOptions = {}) {
  let historyMode: 'push' | 'replace' =
    options.silent || options.history === 'replace' ? 'replace' : 'push'
  try {
    let kind = mediaKind(relativePath)
    if (kind) {
      // Media is displayed straight from /raw; only stat it first so its bytes
      // are never read as text.
      let stat = await fetch(`/api/stat?path=${encodeURIComponent(relativePath)}`)
      if (!stat.ok) {
        let body = await stat.json().catch(() => ({}))
        throw new Error(body.error ?? `HTTP ${stat.status}`)
      }
      setCurrentFilePath(relativePath, historyMode)
      currentRaw = ''
      copyRawBtn.disabled = true
      if (kind === 'audio' || kind === 'video') printBtn.disabled = true
      if (!options.silent) content.scrollTop = 0
      renderMedia(kind, relativePath)
      return
    }

    let response = await fetch(`/api/file?path=${encodeURIComponent(relativePath)}`)
    if (response.status === 413 || response.status === 415) {
      let body = await response.json().catch(() => ({}))
      showUnsupported(
        relativePath,
        typeof body.size === 'number' ? body.size : undefined,
        historyMode,
      )
      return
    }
    if (!response.ok) {
      let body = await response.json().catch(() => ({}))
      throw new Error(body.error ?? `HTTP ${response.status}`)
    }
    let data = (await response.json()) as { path: string; content: string }
    setCurrentFilePath(data.path, historyMode)
    currentRaw = data.content
    copyRawBtn.disabled = false
    if (!options.silent) content.scrollTop = 0
    if (isMarkdownPath(data.path)) {
      setWrapForFile('markdown')
      await renderMarkdown(data.content, { trackChanges: options.silent === true })
    } else {
      setWrapForFile(CODE_LANGUAGES[fileExtension(data.path)] ? 'code' : 'prose')
      renderPlainText(data.path, data.content)
    }
  } catch (error) {
    showToast(`Failed to open ${relativePath}: ${(error as Error).message}`)
    if (!currentFilePath) updateEmptyState()
  }
}

async function refreshCurrentFile() {
  if (!currentFilePath) return
  await loadFile(currentFilePath, { silent: true })
  showToast('Updated')
}

// ---------------------------------------------------------------------------
// Recent files (shared by the palette's "Recent" section)
// ---------------------------------------------------------------------------

const RECENT_FILES_KEY = 'md-live-viewer:recent-files'
const MAX_RECENT_FILES = 50

function getRecentFiles(): string[] {
  try {
    let raw = localStorage.getItem(RECENT_FILES_KEY)
    let list = raw ? (JSON.parse(raw) as unknown) : []
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : []
  } catch {
    return []
  }
}

function rememberFile(file: string) {
  let list = getRecentFiles().filter(item => item !== file)
  list.unshift(file)
  localStorage.setItem(
    RECENT_FILES_KEY,
    JSON.stringify(list.slice(0, MAX_RECENT_FILES)),
  )
}

/** Drop a file from the recents list. */
function forgetFile(file: string) {
  let list = getRecentFiles().filter(item => item !== file)
  localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(list))
}

// ---------------------------------------------------------------------------
// File palette (Ctrl/Cmd + P)
// ---------------------------------------------------------------------------

function highlightMatch(file: string, query: string) {
  let trimmed = query.trim()
  let tokens = trimmed ? trimmed.split(/[\s/]+/).filter(Boolean) : []
  let basename = file.slice(file.lastIndexOf('/') + 1)
  let dir = file.slice(0, file.length - basename.length)

  // Cursor-like: filename first (strong), then the folder path (muted), left
  // to right. Truncation happens at the end, so the filename stays visible.
  let row = document.createElement('span')
  row.className = 'palette-path'

  let nameSpan = document.createElement('span')
  nameSpan.className = 'path-name'
  nameSpan.appendChild(highlightText(basename, tokens))
  row.appendChild(nameSpan)

  if (dir) {
    let dirSpan = document.createElement('span')
    dirSpan.className = 'path-dir'
    dirSpan.appendChild(highlightText(dir, tokens))
    row.appendChild(dirSpan)
  }

  return row
}

/**
 * Wrap each query token's match in <mark> within `text`.
 *
 * Matching is done per path **segment** (split on `/`) — like the search
 * itself — so a token never scatters letters across unrelated folders.
 * A segment is preferred when the token appears contiguously; otherwise a
 * subsequence match (for typos) is used, and only when the whole token fits.
 */
function highlightText(text: string, tokens: string[]) {
  let fragment = document.createDocumentFragment()
  if (tokens.length === 0) {
    fragment.append(text)
    return fragment
  }

  // Split into segments, remembering each segment's offset in `text`.
  let segments: { start: number; lower: string; length: number }[] = []
  let start = 0
  for (let index = 0; index <= text.length; index++) {
    if (index === text.length || text[index] === '/') {
      let value = text.slice(start, index)
      segments.push({ start, lower: value.toLowerCase(), length: value.length })
      start = index + 1
    }
  }

  let highlighted = new Set<number>()
  for (let token of tokens) {
    let lowerToken = token.toLowerCase()
    let best: { positions: number[]; segmentStart: number; score: number } | null = null

    for (let segment of segments) {
      let positions: number[] = []
      let score = 0
      let substringAt = segment.lower.indexOf(lowerToken)
      if (substringAt !== -1) {
        // Contiguous match — strongly preferred; shorter segments rank higher.
        for (let offset = 0; offset < lowerToken.length; offset++) {
          positions.push(substringAt + offset)
        }
        score = 10000 - segment.length
      } else {
        // Subsequence match within this one segment (typo tolerance).
        let tokenIndex = 0
        for (let index = 0; index < segment.length && tokenIndex < lowerToken.length; index++) {
          if (segment.lower[index] === lowerToken[tokenIndex]) {
            positions.push(index)
            tokenIndex++
          }
        }
        if (tokenIndex !== lowerToken.length) continue
        score = 1000 - segment.length
      }
      if (!best || score > best.score) {
        best = { positions, segmentStart: segment.start, score }
      }
    }

    if (!best) continue
    for (let position of best.positions) {
      highlighted.add(best.segmentStart + position)
    }
  }

  let previous = 0
  for (let index = 0; index <= text.length; index++) {
    if (!highlighted.has(index)) continue
    if (index > previous) fragment.append(text.slice(previous, index))
    let mark = document.createElement('mark')
    mark.textContent = text[index]
    fragment.append(mark)
    previous = index + 1
  }
  fragment.append(text.slice(previous))
  return fragment
}

function renderPaletteList() {
  paletteList.textContent = ''
  paletteItems = []
  let query = paletteInput.value.trim()

  let addHeader = (text: string) => {
    let header = document.createElement('li')
    header.className = 'palette-section'
    header.textContent = text
    paletteList.appendChild(header)
  }

  let addFile = (file: string, isRecent = false) => {
    let index = paletteResults.length
    paletteResults.push(file)
    let item = document.createElement('li')
    item.dataset.index = String(index)
    if (index === paletteActiveIndex) item.classList.add('active')

    // A real link, so Ctrl/Cmd-click and middle-click open a new tab natively.
    let link = document.createElement('a')
    link.className = 'palette-link'
    link.href = `#file=${encodePathForHash(file)}`
    link.appendChild(highlightMatch(file, query))
    item.appendChild(link)

    // Recent rows get a remove button, placed *before* copy so the copy
    // button stays rightmost and aligns across Recent and All-files rows.
    if (isRecent) {
      let removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'palette-remove'
      // An SVG matches the weight of the other icons (a ✕ glyph is too thin).
      removeBtn.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>'
      removeBtn.title = 'Remove from recent'
      removeBtn.onclick = event => {
        event.stopPropagation()
        forgetFile(file)
        renderPaletteList()
      }
      item.appendChild(removeBtn)
    }

    // Right-side button: copy the absolute path without opening the file.
    let copyBtn = document.createElement('button')
    copyBtn.type = 'button'
    copyBtn.className = 'palette-copy'
    copyBtn.innerHTML = COPY_ICON
    copyBtn.title = 'Copy absolute path (no open)'
    copyBtn.onclick = async event => {
      event.stopPropagation()
      let absolute = absolutePathFor(file)
      if (!absolute) return
      try {
        await navigator.clipboard.writeText(absolute)
        copyBtn.innerHTML = CHECK_ICON
        showToast('Copied path')
        setTimeout(() => (copyBtn.innerHTML = COPY_ICON), 1200)
      } catch {
        showToast('Clipboard blocked')
      }
    }
    item.appendChild(copyBtn)

    wirePaletteRow(link, index)
    // Hovering moves the active selection too (like an editor quick-open).
    item.addEventListener('mouseenter', () => setActiveIndex(index))
    paletteList.appendChild(item)
    paletteItems.push(item)
  }

  // Reset results, then rebuild (recent section first when not searching).
  let recent = getRecentFiles().filter(file => paletteSource.includes(file))
  let rest = paletteSource.filter(file => !recent.includes(file))

  paletteResults = []
  if (query) {
    paletteSource.forEach(file => addFile(file))
  } else {
    if (recent.length > 0) {
      addHeader('Recent')
      recent.forEach(file => addFile(file, true))
      if (rest.length > 0) addHeader('All files')
    }
    // Cap the browse list; typing searches the full set.
    rest.slice(0, 300).forEach(file => addFile(file))
  }

  paletteEmpty.hidden = paletteResults.length > 0
  setActiveIndex(paletteActiveIndex)
}

/**
 * Move the active (keyboard-targeted) row.
 * `scroll: false` updates the highlight without moving the list — used when
 * the row is already visible (hover, or syncing from a user scroll).
 */
let suppressScrollSync = false
function setActiveIndex(index: number, options: { scroll?: boolean } = {}) {
  let { scroll = true } = options
  let count = paletteResults.length
  if (count === 0) {
    paletteActiveIndex = 0
    paletteItems.forEach(item => item.classList.remove('active'))
    return
  }
  paletteActiveIndex = ((index % count) + count) % count
  paletteItems.forEach((item, i) => {
    item.classList.toggle('active', i === paletteActiveIndex)
  })
  if (!scroll) return
  let active = paletteItems[paletteActiveIndex]
  if (!active) return
  // Ignore the scroll event our own scrollIntoView triggers.
  suppressScrollSync = true
  active.scrollIntoView({ block: 'nearest' })
  setTimeout(() => {
    suppressScrollSync = false
  }, 120)
}

/**
 * When the user scrolls the palette, move the active row to the first visible
 * one, so ↑/↓ continue from what's on screen instead of jumping to the top.
 */
function syncActiveToScroll() {
  if (suppressScrollSync || paletteItems.length === 0) return
  let listTop = paletteList.getBoundingClientRect().top
  let firstVisible = paletteItems.findIndex(item => {
    return item.getBoundingClientRect().bottom > listTop + 1
  })
  if (firstVisible === -1) firstVisible = paletteItems.length - 1
  if (firstVisible !== paletteActiveIndex) {
    setActiveIndex(firstVisible, { scroll: false })
  }
}

paletteList.addEventListener('scroll', () => {
  requestAnimationFrame(syncActiveToScroll)
})

async function runPaletteSearch() {
  let query = paletteInput.value
  let token = ++paletteSearchToken
  try {
    let response = await fetch(
      `/api/search?q=${encodeURIComponent(query)}&limit=50`,
    )
    let data = (await response.json()) as { files: string[] }
    if (token !== paletteSearchToken) return
    paletteSource = data.files
    paletteActiveIndex = 0
    renderPaletteList()
  } catch {
    // ignore transient errors
  }
}

let paletteListToken = 0

function openPalette() {
  paletteInput.value = ''
  palette.showModal()
  paletteInput.focus()
  paletteActiveIndex = 0
  // Show the cached list immediately (recents/tree complete) so the picker
  // opens instantly...
  paletteSource = allFiles.length > 0 ? allFiles : paletteSource
  if (paletteMode === 'tree' && currentFilePath) expandPathTo(currentFilePath)
  renderPalette()
  // ...then refresh it in the background. A query the user has started typing
  // is left alone — the fresh list is used only for the unfiltered view.
  void refreshPaletteFiles()
}

/** Re-fetch the served file list; update the open picker when it is still
 *  showing the unfiltered list, so new files appear without a page reload. */
async function refreshPaletteFiles() {
  let token = ++paletteListToken
  try {
    let files = await fetchFiles()
    if (token !== paletteListToken) return
    allFiles = files
    if (!palette.open || paletteInput.value.trim() !== '') return
    paletteSource = allFiles.length > 0 ? allFiles : paletteSource
    renderPalette()
  } catch {
    if (allFiles.length === 0) showToast('Could not load file list')
  }
}

function selectPaletteIndex(index: number) {
  let file = paletteResults[index]
  if (!file) return
  palette.close()
  loadFile(file)
}

/** A plain click opens the row in place; Ctrl/Cmd-click and middle-click are
 *  left to the browser, which opens `href` in a new tab. */
function wirePaletteRow(link: HTMLAnchorElement, index: number) {
  link.addEventListener('click', event => {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
      return
    }
    event.preventDefault()
    selectPaletteIndex(index)
  })
}

// ---------------------------------------------------------------------------
// Palette view mode: flat searchable list (default) or folder tree
// ---------------------------------------------------------------------------

function getSavedPaletteMode(): 'list' | 'tree' {
  return localStorage.getItem('md-live-viewer:palette-mode') === 'tree'
    ? 'tree'
    : 'list'
}

const LIST_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2.5 4h11M2.5 8h11M2.5 12h11"/></svg>'
const TREE_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5h3.5"/><path d="M4.5 3.5v9"/><path d="M6.5 6.5h7"/><path d="M6.5 9.5h7"/><path d="M6.5 12.5h7"/></svg>'
const COPY_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"/></svg>'
const CHECK_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-7"/></svg>'

function applyPaletteModeLabel() {
  let isList = paletteMode === 'list'
  // SVG icons avoid the font-metric drift of glyphs like ☰ vs 🌲.
  paletteModeIcon.innerHTML = isList ? LIST_ICON : TREE_ICON
  paletteModeLabel.textContent = isList ? 'List' : 'Tree'
}

function setPaletteMode(mode: 'list' | 'tree') {
  paletteMode = mode
  localStorage.setItem('md-live-viewer:palette-mode', mode)
  applyPaletteModeLabel()
  // Tree mode browses the full set; list mode searches.
  paletteSource = mode === 'tree' ? allFiles : paletteSource
  paletteActiveIndex = 0
  renderPalette()
}

/** Build the tree of folders/files from the flat relative-path list. */
function buildFileTree(files: string[]) {
  type Node = {
    name: string
    path: string
    children: Map<string, Node>
  }
  let root: Node = { name: '', path: '', children: new Map() }
  for (let file of files) {
    let parts = file.split('/')
    let current = root
    let prefix = ''
    for (let index = 0; index < parts.length; index++) {
      let name = parts[index]
      prefix = prefix ? `${prefix}/${name}` : name
      let isLeaf = index === parts.length - 1
      let existing = current.children.get(name)
      if (!existing) {
        existing = { name, path: prefix, children: new Map() }
        current.children.set(name, existing)
      }
      current = existing
      if (isLeaf) existing.children.clear()
    }
  }
  return root
}

function renderTree() {
  let root = buildFileTree(allFiles)

  let addNode = (
    node: { name: string; path: string; children: Map<string, any> },
    depth: number,
  ) => {
    let entries = [...node.children.values()].sort((a, b) => {
      let aDir = a.children.size > 0
      let bDir = b.children.size > 0
      // Folders first, then names.
      if (aDir !== bDir) return aDir ? -1 : 1
      return compareNames(a.name, b.name)
    })
    for (let child of entries) {
      let isDir = child.children.size > 0
      let expanded = expandedDirs.has(child.path)
      let item = document.createElement('li')
      let indent = '  '.repeat(depth)

      if (isDir) {
        item.className = 'tree-dir'
        item.textContent = `${indent}${expanded ? '▾' : '▸'} ${child.name}/`
        item.title = child.path
        item.onclick = () => {
          if (expanded) expandedDirs.delete(child.path)
          else expandedDirs.add(child.path)
          renderPalette()
        }
        paletteList.appendChild(item)
        if (expanded) addNode(child, depth + 1)
        continue
      }

      let index = paletteResults.length
      paletteResults.push(child.path)
      item.className = 'tree-file'
      if (child.path === currentFilePath) item.classList.add('tree-nearby')
      if (index === paletteActiveIndex) item.classList.add('active')
      let isNearby = currentFilePath
        ? child.path.slice(0, child.path.lastIndexOf('/') + 1) ===
          currentFilePath.slice(0, currentFilePath.lastIndexOf('/') + 1)
        : false
      if (isNearby) item.classList.add('tree-nearby')
      let arrow = document.createElement('span')
      arrow.className = 'tree-arrow'
      arrow.textContent = `${indent}  `
      // A real link, so Ctrl/Cmd-click and middle-click open a new tab natively.
      let link = document.createElement('a')
      link.className = 'palette-link'
      link.href = `#file=${encodePathForHash(child.path)}`
      link.append(arrow, document.createTextNode(child.name))
      item.appendChild(link)
      item.dataset.index = String(index)
      wirePaletteRow(link, index)
      item.addEventListener('mouseenter', () => setActiveIndex(index))
      paletteList.appendChild(item)
      paletteItems.push(item)
    }
  }

  addNode(root, 0)
}

/** Dispatch to the flat list or the tree renderer. */
function renderPalette() {
  let isTree = paletteMode === 'tree' && paletteInput.value.trim() === ''
  if (isTree) {
    paletteList.textContent = ''
    paletteItems = []
    paletteResults = []
    renderTree()
    paletteEmpty.hidden = paletteResults.length > 0
    setActiveIndex(paletteActiveIndex)
    return
  }
  renderPaletteList()
}

/** Expand the folder chain leading to `file` so it is visible in the tree. */
function expandPathTo(file: string) {
  let parts = file.split('/')
  parts.pop()
  let prefix = ''
  for (let part of parts) {
    prefix = prefix ? `${prefix}/${part}` : part
    expandedDirs.add(prefix)
  }
}

openBtn.onclick = openPalette
// Left click opens the target in place; middle / Ctrl / Cmd click follow `href`.
indexBtn.onclick = event => {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) {
    return
  }
  event.preventDefault()
  showIndex(indexTarget(), 'push')
}

/** Close a modal <dialog> when its backdrop is clicked (a click on the
 *  dialog element itself, outside its content box). */
function closeOnBackdropClick(dialog: HTMLDialogElement) {
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close()
  })
}
closeOnBackdropClick(palette)

function runPaletteView() {
  if (paletteMode === 'tree' && paletteInput.value.trim() === '') {
    renderPalette()
    return
  }
  runPaletteSearch()
}

paletteInput.oninput = () => runPaletteView()
paletteInput.onkeydown = event => {
  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault()
      setActiveIndex(paletteActiveIndex + 1)
      break
    case 'ArrowUp':
      event.preventDefault()
      setActiveIndex(paletteActiveIndex - 1)
      break
    case 'Enter':
      event.preventDefault()
      selectPaletteIndex(paletteActiveIndex)
      break
    case 'Escape':
      palette.close()
      break
  }
}

paletteModeBtn.onclick = () => {
  setPaletteMode(paletteMode === 'list' ? 'tree' : 'list')
  if (paletteMode === 'tree') {
    // Open the tree where the current file lives.
    if (currentFilePath) expandPathTo(currentFilePath)
    paletteInput.value = ''
  }
  renderPalette()
}

document.addEventListener('keydown', event => {
  if (pageMode === 'files') return
  let isOpenShortcut =
    (event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === 'p'
  if (isOpenShortcut) {
    event.preventDefault()
    openPalette()
    return
  }
  if (palette.open) return
  if (event.key === 'r' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault()
    refreshCurrentFile()
  }
})

// ---------------------------------------------------------------------------
// Live updates over Server-Sent Events
// ---------------------------------------------------------------------------

function connectEvents() {
  let source: EventSource | null = null
  let reconnectDelay = 1000
  let reconnectTimer: number | undefined

  function open() {
    clearTimeout(reconnectTimer)
    source = new EventSource('/api/events')

    source.addEventListener('ready', event => {
      statusNode.textContent = 'live'
      statusNode.className = 'live'
      reconnectDelay = 1000
      let data = JSON.parse((event as MessageEvent).data) as { mode: string }
      if (data.mode === 'poll') statusNode.textContent = 'live (polling)'
    })

    source.addEventListener('change', event => {
      let data = JSON.parse((event as MessageEvent).data) as {
        path: string | null
        type: string
      }
      if (data.type === 'reload') {
        // The served root changed; refresh the file list and clear the view.
        fetchFiles().then(files => {
          allFiles = files
        })
        return
      }
      if (!data.path) {
        refreshCurrentFile()
        return
      }
      if (data.path === currentFilePath) refreshCurrentFile()
    })

    source.onerror = () => {
      statusNode.textContent = 'reconnecting…'
      statusNode.className = 'offline'
      // The browser retries on its own for most failures, but a non-SSE
      // response (e.g. a 502 during a restart) permanently CLOSES the stream.
      // Recreate it ourselves in that case, with backoff.
      if (!source || source.readyState === EventSource.CLOSED) {
        source?.close()
        source = null
        clearTimeout(reconnectTimer)
        reconnectTimer = window.setTimeout(open, reconnectDelay)
        reconnectDelay = Math.min(reconnectDelay * 2, 15000)
      }
    }
  }

  function ensureConnected() {
    if (!source || source.readyState === EventSource.CLOSED) {
      reconnectDelay = 1000
      open()
    }
  }

  // A tab opened in the background (session restore, ctrl-click) should not take
  // a socket it will never use: over HTTP/1.1 the browser allows 6 per origin, and
  // a handful of hidden tabs is enough to starve the one being looked at.
  if (!document.hidden) open()
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimeout(reconnectTimer)
      source?.close()
      source = null
      return
    }
    ensureConnected()
    // Catch up on whatever changed while this tab was hidden.
    if (currentFilePath) loadFile(currentFilePath, { silent: true })
  })
  window.addEventListener('online', ensureConnected)
  window.addEventListener('focus', ensureConnected)
}

// ---------------------------------------------------------------------------
// Copy the absolute path of the open file
// ---------------------------------------------------------------------------

/** Absolute path of the current file, or of the current index folder. */
function currentAbsolutePath(): string | null {
  if (!serverRoot) return null
  if (currentFilePath) return absolutePathFor(currentFilePath)
  if (currentIndex === null) return null
  return currentIndex ? absolutePathFor(currentIndex) : serverRoot
}

/** Absolute path of any file (relative to the served root). */
function absolutePathFor(relativePath: string): string | null {
  if (!serverRoot) return null
  let separator = serverRoot.endsWith('/') ? '' : '/'
  return serverRoot + separator + relativePath
}

// Icons captured from the markup, so the transient "copied" tick restores the
// current icon instead of a hard-coded one that can drift from the HTML.
const COPY_RAW_ICON = copyRawBtn.textContent ?? ''
const COPY_PATH_ICON = copyPathBtn.textContent ?? ''
const COPY_URL_ICON = '🔗'

copyRawBtn.onclick = async () => {
  // In the index: `dir:` + `N files:` + one relative path per line. In a file:
  // its Markdown source.
  let text = currentRaw
  let message = 'Copied raw Markdown'
  if (currentIndex !== null) {
    let prefix = currentIndex ? `${currentIndex}/` : ''
    let files = allFiles.filter(file => file.startsWith(prefix))
    let base = currentIndex ? absolutePathFor(currentIndex) : serverRoot
    let count = files.length
    let label = `${count} file${count === 1 ? '' : 's'}`
    text = [
      `dir: ${base ?? ''}`,
      '',
      `${label}:`,
      ...files.map(file => file.slice(prefix.length)),
    ].join('\n')
    message = `Copied ${label}`
  }
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    copyRawBtn.textContent = '✓'
    showToast(message)
    setTimeout(() => (copyRawBtn.textContent = COPY_RAW_ICON), 1500)
  } catch {
    showToast('Clipboard blocked')
  }
}

copyPathBtn.onclick = async () => {
  let path = currentAbsolutePath()
  if (!path) return
  try {
    await navigator.clipboard.writeText(path)
    copyPathBtn.textContent = '✓'
    showToast(currentFilePath ? 'Copied absolute path' : 'Copied folder path')
    setTimeout(() => (copyPathBtn.textContent = COPY_PATH_ICON), 1500)
  } catch {
    showToast('Clipboard blocked — path is in the title')
  }
}

// Clicking the header path opens the file picker (same as the Open button).
currentPath.title = 'Click to open the file picker (Ctrl/Cmd + P)'
currentPath.addEventListener('click', () => {
  if (pageMode === 'files') return
  openPalette()
})

// Save as PDF via the browser's print dialog. Browsers take the PDF's metadata
// title from `document.title`, so set it to the file name while printing.
printBtn.onclick = () => {
  let previousTitle = document.title
  // The PDF's metadata title comes from document.title.
  document.title = currentFilePath
    ? currentFilePath
        .slice(currentFilePath.lastIndexOf('/') + 1)
        .replace(/\.(md|markdown|mdx|mdown|mkd)$/i, '')
    : currentIndex
      ? currentIndex.slice(currentIndex.lastIndexOf('/') + 1)
      : 'index'
  let restore = () => {
    document.title = previousTitle
    window.removeEventListener('afterprint', restore)
  }
  window.addEventListener('afterprint', restore)
  window.print()
  // Fallback in case `afterprint` does not fire.
  setTimeout(restore, 5000)
}

// ---------------------------------------------------------------------------
// Theme toggle (system / light / dark)
// ---------------------------------------------------------------------------

type Theme = 'system' | 'light' | 'dark'
const THEME_ORDER: Theme[] = ['system', 'light', 'dark']
const THEME_ICON: Record<Theme, string> = {
  system: '🖥️',
  light: '☀️',
  dark: '🌙',
}

function getSavedTheme(): Theme {
  let value = localStorage.getItem('md-live-viewer:theme')
  return value === 'light' || value === 'dark' ? value : 'system'
}

function applyTheme(theme: Theme) {
  let root = document.documentElement
  if (theme === 'system') {
    delete root.dataset.theme
  } else {
    root.dataset.theme = theme
  }
  themeIcon.textContent = THEME_ICON[theme]
  themeBtn.title = `Theme: ${theme} (click to change)`
}

themeBtn.onclick = () => {
  let next = THEME_ORDER[(THEME_ORDER.indexOf(getSavedTheme()) + 1) % THEME_ORDER.length]
  localStorage.setItem('md-live-viewer:theme', next)
  applyTheme(next)
}

applyTheme(getSavedTheme())

// ---------------------------------------------------------------------------
// Text wrapping (Markdown code blocks and plain-text views)
// ---------------------------------------------------------------------------

type WrapPref = 'on' | 'off' | null
let wrapPref: WrapPref = readWrapPref()
let wrapActive = false

function readWrapPref(): WrapPref {
  let value = localStorage.getItem('md-live-viewer:wrap')
  return value === 'on' || value === 'off' ? value : null
}

function applyWrap() {
  content.classList.toggle('wrap-text', wrapActive)
  wrapBtn.classList.toggle('active', wrapActive)
  wrapBtn.setAttribute('aria-pressed', String(wrapActive))
  wrapBtn.title = wrapActive
    ? 'Text wrapping: on (click to turn off)'
    : 'Text wrapping: off (click to turn on)'
}

/** Pick the wrap state for a freshly opened file (an explicit pref wins). */
function setWrapForFile(kind: 'markdown' | 'code' | 'prose') {
  wrapActive = wrapPref === null ? kind === 'prose' : wrapPref === 'on'
  applyWrap()
}

wrapBtn.onclick = () => {
  wrapActive = !wrapActive
  wrapPref = wrapActive ? 'on' : 'off'
  localStorage.setItem('md-live-viewer:wrap', wrapPref)
  applyWrap()
}

applyWrap()

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function fetchFiles(): Promise<string[]> {
  let response = await fetch('/api/files')
  let data = (await response.json()) as {
    root: string
    files: string[]
    entries?: { path: string; mtimeMs: number; size: number }[]
    ignored?: string[]
    isRepo?: boolean
  }
  serverRoot = data.root
  fileEntries = new Map((data.entries ?? []).map(entry => [entry.path, entry]))
  ignoredFiles = new Set(data.ignored ?? [])
  isGitRepo = data.isRepo === true
  return data.files
}

type ServerConfig = {
  mode: 'folder' | 'files'
  brand?: string
  fadeMs?: number
}

/** Read the server mode and the "recently changed" fade window (set by `--fade`). */
async function fetchConfig(): Promise<ServerConfig> {
  try {
    let response = await fetch('/api/config')
    let data = (await response.json()) as ServerConfig
    if (typeof data.fadeMs === 'number') recentTtlMs = data.fadeMs
    return {
      mode: data.mode === 'files' ? 'files' : 'folder',
      brand: data.brand,
    }
  } catch {
    // keep the built-in defaults
    return { mode: 'folder' }
  }
}

// ---------------------------------------------------------------------------
// Files shell (the share service)
// ---------------------------------------------------------------------------

type SharedFile = {
  id: string
  slug: string
  viewer:
    | 'markdown'
    | 'text'
    | 'image'
    | 'pdf'
    | 'audio'
    | 'video'
    | 'archive'
    | 'download'
  title: string
  filename: string
  mime_type: string
  size: number
  content?: string
  raw_url: string
  version: number
  updated_at: string
  is_current?: boolean
  current_version?: number | null
  /** True when this browser holds the edit key (or an admin session). */
  editable?: boolean
  /** Which credential opened this page, so "copy link" can label the key. */
  key_kind?: 'admin' | 'edit' | 'view' | null
  /** True when an admin session is open, which outranks any per-file key. */
  admin?: boolean
  directory_id?: number
  directory_slug?: string
  directory_title?: string
  directory_url?: string
}

type ShareLocation =
  | { kind: 'file'; slug: string }
  | { kind: 'directory'; directory: string }
  | { kind: 'member'; directory: string; slug: string }

type SharedDirectoryFile = {
  id: number
  slug: string
  viewer: SharedFile['viewer']
  title: string
  filename: string
  mime_type: string
  size: number
  version: number
  updated_at: string
  url: string
  raw_url: string
}

type SharedDirectory = {
  id: number
  slug: string
  title: string
  url: string
  editable?: boolean
  key_kind?: 'admin' | 'edit' | 'view' | null
  admin?: boolean
  files: SharedDirectoryFile[]
}

/** Parse the share routes: `/f/<slug>`, `/d/<dir>`, `/d/<dir>/<slug>`. */
function shareLocationFromPath(): ShareLocation | null {
  let fileMatch = /^\/f\/([^/]+)\/?$/.exec(location.pathname)
  if (fileMatch) {
    try {
      return { kind: 'file', slug: decodeURIComponent(fileMatch[1]) }
    } catch {
      return null
    }
  }
  if (location.pathname === '/d' || location.pathname.startsWith('/d/')) {
    let rest = location.pathname.replace(/^\/d\/?/, '')
    let parts = rest ? rest.split('/').filter(Boolean) : []
    try {
      if (parts.length === 1) {
        return { kind: 'directory', directory: decodeURIComponent(parts[0]) }
      }
      if (parts.length === 2) {
        return {
          kind: 'member',
          directory: decodeURIComponent(parts[0]),
          slug: decodeURIComponent(parts[1]),
        }
      }
    } catch {
      return null
    }
  }
  return null
}

function cleanSharePathFromLocation(): string {
  let locationInfo = shareLocationFromPath()
  if (!locationInfo) return '/'
  if (locationInfo.kind === 'file') {
    return `/f/${encodeURIComponent(locationInfo.slug)}`
  }
  if (locationInfo.kind === 'directory') {
    return `/d/${encodeURIComponent(locationInfo.directory)}`
  }
  return `/d/${encodeURIComponent(locationInfo.directory)}/${encodeURIComponent(locationInfo.slug)}`
}

/** View key from a `?key=` query, before the URL is cleaned. */
function shareKeyFromLocation(): string | null {
  return new URLSearchParams(location.search).get('key')
}

/** `/f/<slug>` → slug, or null when the URL isn't a loose file route. */
function fileSlugFromPath(): string | null {
  let locationInfo = shareLocationFromPath()
  return locationInfo?.kind === 'file' ? locationInfo.slug : null
}

function showFileError(message: string, title?: string) {
  let brand = brandNode.textContent ?? 'md-share'
  let heading = document.createElement('h2')
  heading.textContent = message
  let wrap = document.createElement('div')
  wrap.className = 'file-error'
  wrap.append(heading)
  content.replaceChildren(wrap)
  document.title = title ? `${title} - ${brand}` : brand
}

function showKeyPrompt() {
  let heading = document.createElement('h2')
  heading.textContent = 'Access key required'
  let text = document.createElement('p')
  text.textContent =
    'This file is protected. Paste the access key you were given — a view key opens it, an edit key also lets you update it, and the admin key signs you in.'
  let form = document.createElement('form')
  let input = document.createElement('input')
  input.type = 'password'
  input.placeholder = 'v_… or e_…'
  input.autocomplete = 'off'
  let button = document.createElement('button')
  button.type = 'submit'
  button.textContent = 'Open'
  let error = document.createElement('p')
  error.className = 'error'
  form.append(input, button, error)
  form.addEventListener('submit', async event => {
    event.preventDefault()
    let key = input.value.trim()
    if (!key) return
    error.textContent = ''
    try {
      let response = await fetch('/api/view-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'key=' + encodeURIComponent(key),
      })
      if (!response.ok) {
        // A rate-limited attempt is not a wrong key, so it keeps its own text
        // (the same wording the server's own login page uses).
        if (response.status === 429) {
          error.textContent = 'Too many wrong keys. Try again later.'
          return
        }
        // Surface the server's reason ("Link not found.", "This link has
        // expired.") instead of claiming every failure is a wrong key.
        let detail = ''
        try {
          detail = ((await response.json()) as { error?: string }).error ?? ''
        } catch {
          // body was not JSON
        }
        error.textContent = detail || 'Wrong access key.'
        return
      }
      let data = (await response.json()) as {
        slug?: string
        directory?: string
        admin?: boolean
      }
      if (data.admin) {
        // Admin key: the session cookie is set, so open the page without a key.
        location.href = cleanSharePathFromLocation()
        return
      }
      if (data.directory) {
        // A directory key opens the directory or member page currently shown.
        let current = shareLocationFromPath()
        if (
          current &&
          current.kind !== 'file' &&
          current.directory === data.directory
        ) {
          let clean = cleanSharePathFromLocation()
          let version = new URLSearchParams(location.search).get('version')
          if (version) clean += `?version=${encodeURIComponent(version)}`
          location.href = `${clean}?key=${encodeURIComponent(key)}`
          return
        }
        location.href = `/d/${encodeURIComponent(data.directory)}?key=${encodeURIComponent(key)}`
        return
      }
      // Carry the key in the query so the page can offer "copy share link".
      location.href = `/f/${encodeURIComponent(data.slug ?? '')}?key=${encodeURIComponent(key)}`
    } catch {
      error.textContent = 'Could not reach the server.'
    }
  })
  let wrap = document.createElement('div')
  wrap.className = 'key-prompt'
  wrap.append(heading, text, form)
  content.replaceChildren(wrap)
  document.title = 'Access key required'
  input.focus()
}

/** Show the title only when it differs from the filename stem. */
function fileDisplayName(file: {
  title?: string
  filename: string
  slug: string
}): { name: string; title: string; showTitle: boolean } {
  let baseName = file.filename.replace(/\.[^.]+$/, '')
  let title = file.title?.trim() ?? ''
  let showTitle = Boolean(title) && title !== baseName
  let name = showTitle ? title : file.filename || file.slug
  return { name, title, showTitle }
}

function fileDocumentTitle(options: {
  file: SharedFile
  showingOld: boolean
  brand: string
}): string {
  let label = fileDisplayName(options.file).name
  return options.showingOld
    ? `${label} (v${options.file.version}) - ${options.brand}`
    : `${label} - ${options.brand}`
}

/**
 * Header breadcrumb for directory members; loose files keep the plain title.
 * Only the directory name navigates, so `#currentPath` clicks still reach the
 * file picker in viewer mode and inline rename when editable.
 */
function renderFileHeader(options: {
  file: SharedFile
  showingOld: boolean
  share_key: string | null
  title?: string
}) {
  let { file, showingOld, share_key } = options
  let activeTitle = options.title ?? file.title
  let fileTitle = fileDisplayName({
    title: activeTitle,
    filename: file.filename,
    slug: file.slug,
  }).name
  let label = showingOld ? `${fileTitle} · v${file.version}` : fileTitle
  if (!file.directory_slug) {
    currentPath.textContent = label
    return
  }
  let link = document.createElement('a')
  link.className = 'path-link'
  link.textContent = file.directory_title || file.directory_slug
  // Keep a keyed page keyed across the hop back to the listing.
  let href =
    file.directory_url ?? `/d/${encodeURIComponent(file.directory_slug)}`
  if (share_key) {
    href += `${href.includes('?') ? '&' : '?'}key=${encodeURIComponent(share_key)}`
  }
  link.href = href
  link.title = 'Back to directory'
  link.addEventListener('click', event => event.stopPropagation())
  let sep = document.createElement('span')
  sep.className = 'path-sep'
  sep.textContent = ' / '
  let title = document.createElement('span')
  title.className = 'path-title'
  title.textContent = label
  currentPath.replaceChildren(link, sep, title)
}

/** Editing for whoever opened the page with the edit key (or as admin). */
function setupEditing(options: {
  file: SharedFile
  share_key: string | null
  showingOld: boolean
}) {
  let { file } = options
  let versionFile = document.querySelector<HTMLInputElement>('#editVersionFile')
  let newVersionBtn = document.querySelector<HTMLButtonElement>('#newVersionBtn')
  if (!versionFile || !newVersionBtn) return

  // Click the title in the header to rename in place.
  currentPath.classList.add('editable')
  currentPath.title = 'Click to rename'
  currentPath.addEventListener('click', () => startInlineRename(options))

  newVersionBtn.hidden = false
  newVersionBtn.addEventListener('click', () => versionFile.click())
  versionFile.addEventListener('change', async () => {
    let chosen = versionFile.files?.[0]
    if (!chosen) return
    showToast('Uploading…')
    try {
      let response = await fetch(`/api/admin/files/${file.id}/versions`, {
        method: 'POST',
        headers: {
          'Content-Type': chosen.type || 'application/octet-stream',
          'X-Filename': encodeURIComponent(chosen.name),
          'X-Expected-Version': String(file.version),
        },
        body: chosen,
      })
      if (response.status === 409) {
        return showToast('A newer version appeared — reload to see it')
      }
      if (!response.ok) return showToast(`Upload failed (${response.status})`)
      showToast('Uploaded — reloading…')
      setTimeout(() => location.reload(), 600)
    } catch {
      showToast('Could not reach the server')
    }
  })
}

/** Swap the header title for an input; Enter saves, Escape cancels. */
function startInlineRename(options: {
  file: SharedFile
  share_key: string | null
  showingOld: boolean
}) {
  let { file } = options
  if (currentPath.querySelector('input')) return
  let input = document.createElement('input')
  input.className = 'path-input'
  input.value = file.title
  currentPath.replaceChildren(input)
  input.focus()
  input.select()

  let showTitle = (title: string) =>
    renderFileHeader({ ...options, title })

  let settled = false
  let finish = async (save: boolean) => {
    if (settled) return
    settled = true
    let title = input.value.trim()
    showTitle(save && title ? title : file.title)
    if (!save || !title || title === file.title) return
    try {
      let response = await fetch(`/api/admin/files/${file.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title }),
      })
      if (!response.ok) {
        showTitle(file.title)
        return showToast(`Rename failed (${response.status})`)
      }
      file.title = title
      document.title = fileDocumentTitle({
        file,
        showingOld: options.showingOld,
        brand: brandNode.textContent ?? 'md-share',
      })
      showToast('Renamed')
    } catch {
      showTitle(file.title)
      showToast('Could not reach the server')
    }
  }

  input.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void finish(true)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      void finish(false)
    }
  })
  input.addEventListener('blur', () => void finish(true))
}

type VersionRow = {
  version: number
  title: string
  filename: string
  size: number
  created_at: string
  deleted: boolean
  current: boolean
  /** Lines this version added over its predecessor; null when not computed. */
  lines_added: number | null
  /** Lines this version removed from its predecessor; null when not computed. */
  lines_removed: number | null
  /** What the version's bytes render as; only text/markdown can be diffed. */
  viewer: SharedFile['viewer']
}

/** The other side of a comparison: the live version or a numbered one. */
type CompareTarget = 'current' | number

function isTextVersion(row: VersionRow): boolean {
  return row.viewer === 'text' || row.viewer === 'markdown'
}

/** Auto picks split on a wide screen; the other two are explicit overrides. */
type CompareLayout = 'auto' | 'unified' | 'split'

function readCompareLayout(): CompareLayout {
  let value = localStorage.getItem('md-live-viewer:diff-layout')
  return value === 'auto' || value === 'unified' || value === 'split'
    ? value
    : 'auto'
}

/** Fetch one version (or the live one) of the file this page is showing. */
async function fetchSharedFileVersion(
  file: SharedFile,
  share_key: string | null,
  version: number | null,
  options: { allowDeleted?: boolean } = {},
): Promise<SharedFile> {
  let url = file.directory_slug
    ? `/api/directories/${encodeURIComponent(file.directory_slug)}/files/${encodeURIComponent(file.slug)}`
    : `/api/files/${encodeURIComponent(file.slug)}`
  if (version !== null) {
    url += `?version=${version}`
    if (options.allowDeleted) url += '&allow_deleted=1'
  }
  let response = await fetch(url, {
    headers: share_key ? { 'X-Page-Key': share_key } : {},
  })
  if (!response.ok) {
    throw new Error(`Could not load the version (${response.status})`)
  }
  return (await response.json()) as SharedFile
}

/**
 * The live version's source text. A page that already shows the live version
 * has it in memory, so the panel and the per-row badges do not re-download it.
 */
async function liveSourceText(
  file: SharedFile,
  share_key: string | null,
): Promise<string | null> {
  if (file.is_current !== false && typeof file.content === 'string') {
    return file.content
  }
  try {
    let liveFile = await fetchSharedFileVersion(file, share_key, null)
    return typeof liveFile.content === 'string' ? liveFile.content : null
  } catch {
    return null
  }
}

/**
 * Compare any two versions of the shared file. The panel is a source-line
 * diff on purpose: diffing rendered HTML breaks on tables, fences and math,
 * and the reader wants the Markdown source. Every line goes in through
 * `textContent` — this renders untrusted text.
 *
 * The base is the row that was clicked; the picker chooses the other side
 * (current first, then every other version newest first). The swap flips the
 * pair's orientation without changing the chosen pair. It is per-view, not a
 * preference: it is a question asked about this comparison, not a setting.
 */
function setupComparePanel(options: {
  loadVersionText: (version: number) => Promise<string | null>
  loadLiveText: () => Promise<string | null>
}) {
  let panel = document.querySelector<HTMLElement>('#comparePanel')
  let title = document.querySelector<HTMLElement>('#compareTitle')
  let counts = document.querySelector<HTMLElement>('#compareCounts')
  let body = document.querySelector<HTMLElement>('#compareBody')
  let close = document.querySelector<HTMLButtonElement>('#compareClose')
  let baseLabel = document.querySelector<HTMLElement>('#compareBase')
  let targetPicker =
    document.querySelector<HTMLSelectElement>('#compareTarget')
  let deleteToggle =
    document.querySelector<HTMLButtonElement>('#compareDeleteToggle')
  let directionButton =
    document.querySelector<HTMLButtonElement>('#compareDirection')
  let layoutAuto = document.querySelector<HTMLButtonElement>('#layoutAuto')
  let layoutUnified =
    document.querySelector<HTMLButtonElement>('#layoutUnified')
  let layoutSplit = document.querySelector<HTMLButtonElement>('#layoutSplit')
  if (
    !panel ||
    !title ||
    !counts ||
    !body ||
    !close ||
    !baseLabel ||
    !targetPicker ||
    !deleteToggle ||
    !directionButton ||
    !layoutAuto ||
    !layoutUnified ||
    !layoutSplit
  ) {
    return null
  }

  let showDeletions =
    localStorage.getItem('md-live-viewer:diff-deletions') !== 'off'
  let layoutMode = readCompareLayout()
  let renderedLayout: 'unified' | 'split' | null = null
  let direction: 'forward' | 'reverse' = 'forward'
  let baseVersion: number | null = null
  let target: CompareTarget | null = null
  let baseText: string | null = null
  let targetText: string | null = null
  let diff: LineDiff | null = null
  let loadToken = 0

  close.addEventListener('click', () => (panel!.hidden = true))

  function applyDeleteToggle() {
    deleteToggle!.setAttribute('aria-pressed', String(showDeletions))
    deleteToggle!.textContent = showDeletions
      ? 'Hide deletions'
      : 'Show deletions'
    deleteToggle!.title = showDeletions
      ? 'Removed lines are shown — click to hide them'
      : 'Removed lines are hidden — a marker keeps each removal visible'
  }

  deleteToggle.addEventListener('click', () => {
    showDeletions = !showDeletions
    localStorage.setItem(
      'md-live-viewer:diff-deletions',
      showDeletions ? 'on' : 'off',
    )
    applyDeleteToggle()
    renderDiff()
  })

  function targetLabel(chosen: CompareTarget | null): string {
    if (chosen === null) return 'selected'
    return chosen === 'current' ? 'current' : `v${chosen}`
  }

  /** The two column labels in the order the diff is rendered. */
  function pairLabels(): [string, string] {
    if (baseVersion === null || target === null) return ['old', 'new']
    return direction === 'forward'
      ? [`v${baseVersion}`, targetLabel(target)]
      : [targetLabel(target), `v${baseVersion}`]
  }

  function applyDirection() {
    directionButton!.hidden = baseVersion === null || target === null
    if (baseVersion === null || target === null) return
    directionButton!.textContent =
      direction === 'forward'
        ? `Switch to ${targetLabel(target)} → v${baseVersion}`
        : `Switch to v${baseVersion} → ${targetLabel(target)}`
    directionButton!.title = 'Swap the two sides of this comparison'
  }

  directionButton.addEventListener('click', () => {
    if (baseVersion === null || target === null) return
    direction = direction === 'forward' ? 'reverse' : 'forward'
    applyDirection()
    rebuildDiff()
  })

  function effectiveLayout(): 'unified' | 'split' {
    if (layoutMode === 'split') return 'split'
    if (layoutMode === 'unified') return 'unified'
    // Auto: two columns only where each gets a usable width.
    return window.innerWidth >= 900 ? 'split' : 'unified'
  }

  function applyLayout() {
    layoutAuto!.setAttribute('aria-pressed', String(layoutMode === 'auto'))
    layoutUnified!.setAttribute(
      'aria-pressed',
      String(layoutMode === 'unified'),
    )
    layoutSplit!.setAttribute('aria-pressed', String(layoutMode === 'split'))
    panel!.classList.toggle('split', effectiveLayout() === 'split')
  }

  function setLayout(mode: CompareLayout) {
    layoutMode = mode
    localStorage.setItem('md-live-viewer:diff-layout', mode)
    applyLayout()
    renderDiff()
  }

  layoutAuto.addEventListener('click', () => setLayout('auto'))
  layoutUnified.addEventListener('click', () => setLayout('unified'))
  layoutSplit.addEventListener('click', () => setLayout('split'))

  window.addEventListener('resize', () => {
    applyLayout()
    if (diff && effectiveLayout() !== renderedLayout) renderDiff()
  })

  /**
   * Fill the picker: Current pinned first, then every other version in the
   * list's newest-first order, excluding the base. A non-text version stays
   * visible but disabled with the reason, so its absence is explained rather
   * than silent.
   */
  function fillTargetPicker(
    base: VersionRow,
    versions: VersionRow[],
  ): CompareTarget | null {
    let current = versions.find(row => row.current)
    let choices: { value: string; label: string; disabled: boolean }[] = []
    if (current && current.version !== base.version) {
      let text = isTextVersion(current)
      choices.push({
        value: 'current',
        label: text ? 'Current' : 'Current (binary)',
        disabled: !text,
      })
    }
    for (let row of versions) {
      if (row.version === base.version || row.current) continue
      let text = isTextVersion(row)
      let label = `v${row.version}`
      if (row.deleted) label += ' (deleted)'
      if (!text) label += ' (binary)'
      choices.push({ value: String(row.version), label, disabled: !text })
    }
    targetPicker!.replaceChildren(
      ...choices.map(choice => {
        let option = document.createElement('option')
        option.value = choice.value
        option.textContent = choice.label
        option.disabled = choice.disabled
        return option
      }),
    )
    let first = choices.find(choice => !choice.disabled)
    if (!first) return null
    return first.value === 'current' ? 'current' : Number(first.value)
  }

  targetPicker.addEventListener('change', () => {
    if (baseVersion === null) return
    let value = targetPicker!.value
    if (!value) return
    let chosen: CompareTarget =
      value === 'current' ? 'current' : Number(value)
    if (chosen === target) return
    void loadPair(baseVersion, chosen)
  })

  function empty(message: string) {
    let node = document.createElement('div')
    node.className = 'compare-empty'
    node.textContent = message
    body!.replaceChildren(node)
  }

  function lineRow(row: DiffLine): HTMLElement {
    let line = document.createElement('div')
    line.className =
      'diff-line' +
      (row.kind === 'add' ? ' add' : row.kind === 'remove' ? ' remove' : '')

    let oldNumber = document.createElement('span')
    oldNumber.className = 'diff-no'
    oldNumber.textContent = row.oldLine === null ? '' : String(row.oldLine)

    let newNumber = document.createElement('span')
    newNumber.className = 'diff-no'
    newNumber.textContent = row.newLine === null ? '' : String(row.newLine)

    let sign = document.createElement('span')
    sign.className = 'diff-sign'
    sign.textContent =
      row.kind === 'add' ? '+' : row.kind === 'remove' ? '-' : ''

    let text = document.createElement('span')
    text.className = 'diff-text'
    text.textContent = row.text

    line.append(oldNumber, newNumber, sign, text)
    return line
  }

  function gapRow(skipped: number): HTMLElement {
    let row = document.createElement('div')
    row.className = 'diff-gap'
    row.textContent = `⋯ ${skipped} unchanged ${skipped === 1 ? 'line' : 'lines'}`
    return row
  }

  function removedMarker(count: number): HTMLElement {
    let row = document.createElement('div')
    row.className = 'diff-removed-marker'
    row.textContent = `… ${count} ${count === 1 ? 'line' : 'lines'} removed`
    return row
  }

  function countNode(kind: 'added' | 'removed', value: number): HTMLElement {
    let node = document.createElement('span')
    node.className = kind === 'added' ? 'count-add' : 'count-remove'
    node.textContent = `${value} ${kind}`
    return node
  }

  function unifiedRows(rows: DiffRow[]): HTMLElement[] {
    let nodes: HTMLElement[] = []
    let index = 0
    while (index < rows.length) {
      let row = rows[index]
      if (row.kind === 'gap') {
        nodes.push(gapRow(row.skipped))
        index++
        continue
      }
      if (row.kind === 'remove' && !showDeletions) {
        let count = 0
        while (index < rows.length && rows[index].kind === 'remove') {
          count++
          index++
        }
        nodes.push(removedMarker(count))
        continue
      }
      nodes.push(lineRow(row))
      index++
    }
    return nodes
  }

  function splitCell(
    row: DiffLine,
    kind: DiffLine['kind'],
    side: 'left' | 'right',
  ): HTMLElement {
    let cell = document.createElement('div')
    cell.className = 'diff-cell ' + kind
    let number = document.createElement('span')
    number.className = 'diff-no'
    let line = side === 'left' ? row.oldLine : row.newLine
    number.textContent = line === null ? '' : String(line)
    let sign = document.createElement('span')
    sign.className = 'diff-sign'
    sign.textContent = kind === 'add' ? '+' : kind === 'remove' ? '-' : ''
    let text = document.createElement('span')
    text.className = 'diff-text'
    text.textContent = row.text
    cell.append(number, sign, text)
    return cell
  }

  function blankCell(): HTMLElement {
    let cell = document.createElement('div')
    cell.className = 'diff-cell blank'
    return cell
  }

  function removedMarkerCell(count: number): HTMLElement {
    let cell = document.createElement('div')
    cell.className = 'diff-cell removed-marker'
    cell.textContent = `… ${count} ${count === 1 ? 'line' : 'lines'} removed`
    return cell
  }

  function splitRows(rows: DiffRow[]): HTMLElement[] {
    let columns = document.createElement('div')
    columns.className = 'diff-columns'
    let labels = pairLabels()
    for (let label of labels) {
      let span = document.createElement('span')
      span.textContent = label
      columns.append(span)
    }

    let grid = document.createElement('div')
    grid.className = 'diff-split'
    let index = 0
    while (index < rows.length) {
      let row = rows[index]
      if (row.kind === 'gap') {
        grid.append(gapRow(row.skipped))
        index++
        continue
      }
      if (row.kind === 'context') {
        grid.append(splitCell(row, 'context', 'left'))
        grid.append(splitCell(row, 'context', 'right'))
        index++
        continue
      }
      // A change block: pair removals with additions row by row and fill the
      // shorter side with blanks, so a 3-removal/1-addition change reads as
      // one paired row plus two removal-only rows rather than two lists.
      let removes: DiffLine[] = []
      let adds: DiffLine[] = []
      while (index < rows.length) {
        let change = rows[index]
        if (change.kind === 'context' || change.kind === 'gap') break
        if (change.kind === 'remove') removes.push(change)
        else adds.push(change)
        index++
      }
      if (removes.length > 0 && !showDeletions) {
        // Hidden deletions still explain the left column; the right stays
        // blank rather than becoming an unexplained empty half.
        grid.append(removedMarkerCell(removes.length))
        grid.append(blankCell())
        for (let add of adds) {
          grid.append(blankCell())
          grid.append(splitCell(add, 'add', 'right'))
        }
        continue
      }
      let pairCount = Math.max(removes.length, adds.length)
      for (let pair = 0; pair < pairCount; pair++) {
        let removed = removes[pair]
        let added = adds[pair]
        grid.append(
          removed ? splitCell(removed, 'remove', 'left') : blankCell(),
        )
        grid.append(added ? splitCell(added, 'add', 'right') : blankCell())
      }
    }
    return [columns, grid]
  }

  function renderDiff() {
    if (!diff) return
    if (diff.rows.length === 0) {
      renderedLayout = null
      empty('No changes in this direction.')
      return
    }
    let layout = effectiveLayout()
    renderedLayout = layout
    body!.replaceChildren(
      ...(layout === 'split' ? splitRows(diff.rows) : unifiedRows(diff.rows)),
    )
  }

  /** Recompute the diff from the cached texts for the chosen direction. */
  function rebuildDiff() {
    if (
      baseVersion === null ||
      target === null ||
      baseText === null ||
      targetText === null
    ) {
      return
    }
    let before = direction === 'forward' ? baseText : targetText
    let after = direction === 'forward' ? targetText : baseText
    let [fromLabel, toLabel] = pairLabels()
    diff = diffLines(before, after)
    title!.textContent = `${fromLabel} → ${toLabel}`
    counts!.replaceChildren(
      countNode('added', diff.added),
      document.createTextNode(' · '),
      countNode('removed', diff.removed),
    )
    renderDiff()
  }

  /**
   * Load one chosen pair. Both loaders cache, so changing the target or the
   * base only fetches a version the panel has not seen yet.
   */
  async function loadPair(base: number, chosen: CompareTarget) {
    let token = ++loadToken
    baseVersion = base
    target = chosen
    baseText = null
    targetText = null
    diff = null
    direction = 'forward'
    baseLabel!.textContent = `v${base}`
    targetPicker!.value = chosen === 'current' ? 'current' : String(chosen)
    applyDirection()
    title!.textContent = `v${base} → ${targetLabel(chosen)}`
    counts!.replaceChildren()
    empty('Loading…')
    try {
      let [fromText, toText] = await Promise.all([
        options.loadVersionText(base),
        chosen === 'current'
          ? options.loadLiveText()
          : options.loadVersionText(chosen),
      ])
      if (token !== loadToken) return
      if (fromText === null || toText === null) {
        empty('One side of this pair has no source text to compare.')
        return
      }
      baseText = fromText
      targetText = toText
      rebuildDiff()
    } catch (error) {
      if (token !== loadToken) return
      empty(error instanceof Error ? error.message : 'Could not load the diff')
    }
  }

  async function open(base: number, versions: VersionRow[]) {
    panel!.hidden = false
    applyLayout()
    let baseRow = versions.find(row => row.version === base)
    if (!baseRow) {
      empty('This version is no longer in the list.')
      return
    }
    let chosen = fillTargetPicker(baseRow, versions)
    if (chosen === null) {
      baseLabel!.textContent = `v${base}`
      title!.textContent = ''
      counts!.replaceChildren()
      empty('No other version has source text to compare with.')
      return
    }
    await loadPair(base, chosen)
  }

  applyDeleteToggle()
  applyDirection()
  applyLayout()
  return { open }
}

/** Version history and file deletion, for edit-key (or admin) sessions. */
function setupVersionsAndDelete(file: SharedFile, share_key: string | null) {
  let versionsBtn = document.querySelector<HTMLButtonElement>('#versionsBtn')
  let deleteBtn = document.querySelector<HTMLButtonElement>('#deleteFileBtn')
  let panel = document.querySelector<HTMLElement>('#versionsPanel')
  let list = document.querySelector<HTMLElement>('#versionsList')
  let close = document.querySelector<HTMLButtonElement>('#versionsClose')
  if (!versionsBtn || !deleteBtn || !panel || !list || !close) return

  let versionTextCache = new Map<number, string>()
  let versionTextLoading = new Map<number, Promise<string | null>>()
  let liveTextPromise: Promise<string | null> | null = null

  /**
   * One version's source text for the compare panel. Versions are immutable,
   * so a success is cached for the page's lifetime; a failure is not, so a
   * transient error can be retried.
   */
  function loadVersionText(version: number): Promise<string | null> {
    let cached = versionTextCache.get(version)
    if (cached !== undefined) return Promise.resolve(cached)
    let loading = versionTextLoading.get(version)
    if (loading) return loading
    let loadingPromise = (async () => {
      try {
        let versionFile = await fetchSharedFileVersion(
          file,
          share_key,
          version,
          { allowDeleted: true },
        )
        if (typeof versionFile.content !== 'string') return null
        versionTextCache.set(version, versionFile.content)
        return versionFile.content
      } catch {
        return null
      } finally {
        versionTextLoading.delete(version)
      }
    })()
    versionTextLoading.set(version, loadingPromise)
    return loadingPromise
  }

  function loadLiveText(): Promise<string | null> {
    if (!liveTextPromise) liveTextPromise = liveSourceText(file, share_key)
    return liveTextPromise
  }

  let compare = setupComparePanel({ loadVersionText, loadLiveText })

  versionsBtn.hidden = false
  deleteBtn.hidden = !file.editable
  let editable = file.editable === true
  close.addEventListener('click', () => (panel!.hidden = true))
  versionsBtn.addEventListener('click', () => void openVersions())

  deleteBtn.addEventListener('click', async () => {
    if (!confirm('Delete this file? Its links stop working.')) return
    try {
      let response = await fetch(`/api/admin/files/${file.id}`, {
        method: 'DELETE',
      })
      if (!response.ok) return showToast(`Delete failed (${response.status})`)
      let done = document.createElement('div')
      done.className = 'file-error'
      let heading = document.createElement('h2')
      heading.textContent = 'File deleted'
      done.append(heading)
      content.replaceChildren(done)
      document.title = 'Deleted'
      document.querySelector('#newVersionBtn')?.setAttribute('hidden', '')
      versionsBtn.hidden = true
      deleteBtn.hidden = true
      showToast('File deleted')
    } catch {
      showToast('Could not reach the server')
    }
  })

  async function openVersions() {
    panel!.hidden = false
    list!.textContent = 'Loading…'
    let rows: VersionRow[]
    try {
      let response = await fetch(`/api/admin/files/${file.id}/versions`)
      if (!response.ok) {
        list!.textContent = `Could not load versions (${response.status})`
        return
      }
      rows = (await response.json()) as VersionRow[]
    } catch {
      list!.textContent = 'Could not reach the server'
      return
    }
    let active = rows.filter(row => !row.deleted)
    // Any text version can be the base; the picker supplies the other side.
    let hasTextTarget = (row: VersionRow) =>
      rows.some(other => other.version !== row.version && isTextVersion(other))
    let canCompare = (row: VersionRow) =>
      !row.deleted && isTextVersion(row) && hasTextTarget(row)

    // Each row's href carries the view key, so a long-press (mobile) or
    // right-click "copy link address" yields a link that works for anyone.
    let row_key = await shareableKey()

  /** A version's URL; carries the key so it works without a cookie. */
  function versionUrl(version: number, key: string | null): string {
    let path = file.directory_slug
      ? `/d/${encodeURIComponent(file.directory_slug)}/${encodeURIComponent(file.slug)}`
      : `/f/${encodeURIComponent(file.slug)}`
    let url = `${location.origin}${path}?version=${version}`
    if (key) url += `&key=${encodeURIComponent(key)}`
    return url
  }

  /**
   * The key to hand out with a version link: always the view key, so a
   * "look at v99" link can never carry write access — even when this page was
   * opened with the edit key.
   */
  async function shareableKey(): Promise<string | null> {
    try {
      let response = await fetch(`/api/admin/files/${file.id}/keys`)
      if (response.ok) {
        let data = (await response.json()) as { view_key: string | null }
        if (data.view_key) return data.view_key
      }
    } catch {
      // fall through to the page's own key
    }
    return share_key
  }
    list!.replaceChildren(
      ...rows.map((row, index) => {
        let line = document.createElement('div')
        line.className = 'version-row'

        let text = document.createElement('div')
        text.className = 'version-text'

        let name = document.createElement('span')
        name.className = 'version-name'
        let number = document.createElement('span')
        number.className = 'version-no'
        number.textContent = `v${row.version}`
        // Mark the version on screen, not the newest one: the header already
        // says which is live, and "where am I" is the question this panel answers.
        if (row.version === file.version) number.classList.add('viewing')
        name.append(number, document.createTextNode(` · ${row.title}`))

        let meta = document.createElement('span')
        meta.className = 'version-meta'
        meta.textContent = `${row.filename} · ${formatBytes(row.size)} · ${new Date(row.created_at).toLocaleString()}`

        text.append(name, meta)
        line.append(text)

        // Every version that has stored counts shows the step it introduced.
        // NULL (first version, binary, oversized, pre-migration) shows nothing.
        if (row.lines_added !== null && row.lines_removed !== null) {
          let badge = document.createElement('span')
          badge.className = 'version-badge'
          let predecessor = rows[index + 1]
          badge.title = predecessor
            ? `vs v${predecessor.version}`
            : 'vs an empty document'
          let added = document.createElement('span')
          added.className = 'badge-add'
          added.textContent = `+${row.lines_added}`
          let removed = document.createElement('span')
          removed.className = 'badge-remove'
          removed.textContent = `−${row.lines_removed}`
          badge.append(added, document.createTextNode(' '), removed)
          line.append(badge)
        }

        if (!row.deleted) {
          let open = document.createElement('a')
          open.className = 'open'
          open.textContent = 'View'
          open.title = `View v${row.version}`
          // A real link: middle-click opens a tab, right-click copies the URL.
          open.href = versionUrl(row.version, row_key)
          line.append(open)

          if (compare && canCompare(row)) {
            let compareBtn = document.createElement('button')
            compareBtn.type = 'button'
            compareBtn.className = 'open'
            compareBtn.textContent = 'Compare'
            compareBtn.title = `Compare v${row.version} with another version`
            compareBtn.addEventListener('click', () => {
              void compare!.open(row.version, rows)
            })
            line.append(compareBtn)
          }

          let copyVersion = document.createElement('button')
          copyVersion.type = 'button'
          copyVersion.className = 'open'
          copyVersion.textContent = 'Link'
          copyVersion.title = `Copy a link to v${row.version}`
          copyVersion.setAttribute('aria-label', `Copy a link to v${row.version}`)
          copyVersion.addEventListener('click', async () => {
            let url = versionUrl(row.version, row_key)
            if (await copyText(url)) {
              showToast(
                row_key
                  ? `Copied link to v${row.version}`
                  : `Copied link to v${row.version} (no key — for signed-in viewers)`,
              )
            } else {
              offerText(url, 'Clipboard blocked — copy the link below')
            }
          })
          line.append(copyVersion)

          if (editable) {
          let remove = document.createElement('button')
          remove.type = 'button'
          remove.textContent = 'Delete'
          if (active.length <= 1) {
            remove.disabled = true
            remove.title = 'Only version — delete the file instead'
          }          remove.addEventListener('click', async () => {
            if (!confirm(`Delete version ${row.version}?`)) return
            let response = await fetch(
              `/api/admin/files/${file.id}/versions/${row.version}`,
              { method: 'DELETE' },
            )
            if (response.status === 409) {
              return showToast('Only version — delete the file instead')
            }
            if (!response.ok) {
              return showToast(`Delete failed (${response.status})`)
            }
            showToast(`Deleted v${row.version}`)
            if (row.current) return location.reload()
            await openVersions()
          })
          line.append(remove)
          }
        } else if (editable) {
          let restore = document.createElement('button')
          restore.type = 'button'
          restore.className = 'open'
          restore.textContent = 'Restore'
          restore.title = `Restore v${row.version}`
          restore.addEventListener('click', async () => {
            let response = await fetch(
              `/api/admin/files/${file.id}/versions/${row.version}/restore`,
              { method: 'POST' },
            )
            if (!response.ok) {
              return showToast(`Restore failed (${response.status})`)
            }
            showToast(`Restored v${row.version}`)
            if (row.version > (active[0]?.version ?? 0)) return location.reload()
            await openVersions()
          })
          line.append(restore)
        }
        return line
      }),
    )
  }
}

type KeysDialogOptions = {
  keysUrl: string
  rotateUrl: (kind: 'view' | 'edit') => string
  linkFor: (key: string) => string
  canEdit: boolean
  isAdmin: boolean
  keyKind: SharedFile['key_kind']
  subject: 'file' | 'directory'
}

/** Shared key dialog: shows and rotates the pair, re-authorising its own key. */
function setupKeysDialog(options: KeysDialogOptions): {
  storedViewKey: () => Promise<string | null>
  copy: (url: string, message: string) => Promise<void>
} | null {
  let panel = document.querySelector<HTMLElement>('#linkPanel')
  let close = document.querySelector<HTMLButtonElement>('#linkClose')
  let viewInput = document.querySelector<HTMLInputElement>('#linkViewKey')
  let editInput = document.querySelector<HTMLInputElement>('#linkEditKey')
  let copyViewBtn = document.querySelector<HTMLButtonElement>('#copyViewBtn')
  let copyEditBtn = document.querySelector<HTMLButtonElement>('#copyEditBtn')
  let saveViewBtn = document.querySelector<HTMLButtonElement>('#saveViewBtn')
  let saveEditBtn = document.querySelector<HTMLButtonElement>('#saveEditBtn')
  let randomViewBtn = document.querySelector<HTMLButtonElement>('#randomViewBtn')
  let randomEditBtn = document.querySelector<HTMLButtonElement>('#randomEditBtn')
  if (
    !panel ||
    !close ||
    !viewInput ||
    !editInput ||
    !copyViewBtn ||
    !copyEditBtn ||
    !saveViewBtn ||
    !saveEditBtn
  ) {
    return null
  }

  let note = document.querySelector<HTMLElement>('#keysNote')
  if (note) {
    note.textContent = `Keys are stored with the ${options.subject}. Edit a field to set your own key, or leave it blank to issue a new random one — either way the old link for that role stops working.`
  }
  let adminNote = document.querySelector<HTMLElement>('#adminNote')
  if (adminNote && options.isAdmin) {
    adminNote.hidden = false
    let scope = document.querySelector<HTMLElement>('#adminNoteScope')
    if (scope) {
      scope.textContent =
        options.subject === 'directory'
          ? 'every directory, so the per-directory keys here are only for sharing.'
          : 'every file, so the per-file keys here are only for sharing.'
    }
  }
  let keysBtn = document.querySelector<HTMLButtonElement>('#keysBtn')
  if (keysBtn && options.canEdit) {
    // Editors only: a view-key visitor has nothing to manage here, and the
    // dialog would reduce to the same "copy link" the header already offers.
    keysBtn.hidden = false
    keysBtn.addEventListener('click', async () => {
      panel!.hidden = false
      await fillKeys()
    })
  }

  close.addEventListener('click', () => (panel!.hidden = true))

  // Save appears once a field differs from what is stored; Random stays
  // visible, because "give me a random key" is an input action, not a save.
  let stored: Record<'view' | 'edit', string> = { view: '', edit: '' }

  function syncRow(kind: 'view' | 'edit') {
    let input = kind === 'view' ? viewInput! : editInput!
    let dirty = input.value.trim() !== stored[kind]
    let save = kind === 'view' ? saveViewBtn : saveEditBtn
    if (save) save.hidden = !dirty
  }

  /** The stored view key, for a one-click copy without opening the dialog. */
  async function storedViewKey(): Promise<string | null> {
    try {
      let response = await fetch(options.keysUrl)
      if (!response.ok) return null
      let data = (await response.json()) as { view_key: string | null }
      return data.view_key
    } catch {
      return null
    }
  }

  async function fillKeys() {
    try {
      let response = await fetch(options.keysUrl)
      if (!response.ok) return
      let data = (await response.json()) as {
        view_key: string | null
        edit_key: string | null
      }
      stored.view = data.view_key ?? ''
      stored.edit = data.edit_key ?? ''
      viewInput!.value = stored.view
      editInput!.value = stored.edit
      syncRow('view')
      syncRow('edit')
    } catch {
      // leave the fields as they were
    }
  }

  /** Same shape the server issues, generated locally so Save is still required. */
  function randomKey(prefix: string): string {
    let bytes = new Uint8Array(15)
    crypto.getRandomValues(bytes)
    let text = btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    return prefix + text
  }

  /** Trade the new key for a cookie, so saving it doesn't lock this browser out. */
  async function reauthorize(key: string): Promise<boolean> {
    try {
      let response = await fetch('/api/view-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'key=' + encodeURIComponent(key),
      })
      return response.ok
    } catch {
      return false
    }
  }

  async function saveKey(kind: 'view' | 'edit') {
    let input = kind === 'view' ? viewInput! : editInput!
    let name = kind === 'view' ? 'view' : 'edit'
    let value = input.value.trim()
    if (!value && !confirm(`Issue a new random ${name} key? The old ${name} link stops working.`)) {
      return
    }
    try {
      let headers: Record<string, string> = {}
      if (value) {
        headers[kind === 'view' ? 'X-View-Key' : 'X-Edit-Key'] =
          encodeURIComponent(value)
      }
      let response = await fetch(options.rotateUrl(kind), {
        method: 'POST',
        headers,
      })
      if (response.status === 409) {
        return showToast(`${name} key already in use`)
      }
      if (!response.ok) {
        // Surface the server's reason (length / charset) instead of a bare code.
        let detail = ''
        try {
          detail = ((await response.json()) as { error?: string }).error ?? ''
        } catch {
          // body was not JSON
        }
        showToast(detail || `Save failed (${response.status})`)
        input.focus()
        return
      }
      let data = (await response.json()) as {
        view_key?: string
        edit_key?: string
      }
      input.value = data.view_key ?? data.edit_key ?? value
      stored[kind] = input.value
      syncRow(kind)
      // Rotating the key this browser is using would revoke our own cookie.
      // Someone else's rotation should still lock us out, so only re-redeem
      // when the key just saved is the one this page was opened with.
      let mine =
        !options.isAdmin &&
        ((kind === 'edit' && options.keyKind === 'edit') ||
          (kind === 'view' && options.keyKind === 'view'))
      if (mine && (await reauthorize(input.value))) {
        showToast(`${name === 'view' ? 'View' : 'Edit'} key saved — reloading`)
        setTimeout(() => location.reload(), 500)
        return
      }
      showToast(`${name === 'view' ? 'View' : 'Edit'} key saved`)
    } catch {
      showToast('Could not reach the server')
    }
  }

  async function copy(url: string, message: string) {
    if (await copyText(url)) {
      copyLinkBtn.textContent = '✓'
      showToast(message)
      setTimeout(() => (copyLinkBtn.textContent = COPY_URL_ICON), 1500)
    } else {
      offerText(url, 'Clipboard blocked — copy the link below')
    }
  }

  copyViewBtn!.addEventListener('click', () => {
    void copy(options.linkFor(viewInput!.value.trim()), 'Copied view link')
  })
  copyEditBtn!.addEventListener('click', () => {
    void copy(options.linkFor(editInput!.value.trim()), 'Copied edit link — anyone with it can update')
  })
  saveViewBtn!.addEventListener('click', () => void saveKey('view'))
  saveEditBtn!.addEventListener('click', () => void saveKey('edit'))
  randomViewBtn?.addEventListener('click', () => {
    viewInput!.value = randomKey('v_')
    syncRow('view')
  })
  randomEditBtn?.addEventListener('click', () => {
    editInput!.value = randomKey('e_')
    syncRow('edit')
  })

  viewInput!.addEventListener('input', () => syncRow('view'))
  editInput!.addEventListener('input', () => syncRow('edit'))
  syncRow('view')
  syncRow('edit')

  return { storedViewKey, copy }
}

/**
 * Copy-link behaviour. A page opened with a key copies that key (labelled by
 * kind); an admin page can't know a key, so it offers to issue a fresh one and
 * copies it — rotating is destructive, hence the confirm.
 */
function setupCopyLink(file: SharedFile, share_key: string | null) {
  let directorySlug = file.directory_slug ?? null
  function sharePath(): string {
    return directorySlug
      ? `/d/${encodeURIComponent(directorySlug)}/${encodeURIComponent(file.slug)}`
      : `/f/${encodeURIComponent(file.slug)}`
  }
  let canIssue = file.editable === true
  let dialog = setupKeysDialog({
    keysUrl: `/api/admin/files/${file.id}/keys`,
    rotateUrl: kind =>
      file.directory_id
        ? `/api/admin/directories/${file.directory_id}/rotate-${kind}`
        : `/api/admin/files/${file.id}/rotate-${kind}`,
    linkFor: key =>
      `${location.origin}${sharePath()}?key=${encodeURIComponent(key)}`,
    canEdit: canIssue,
    isAdmin: file.admin === true,
    keyKind: file.key_kind,
    subject: 'file',
  })
  copyLinkBtn.disabled = false
  copyLinkBtn.textContent = COPY_URL_ICON
  if (!dialog) {
    // Older shell without the dialog: keep the simple behaviour instead of throwing.
    copyLinkBtn.title = 'Copy link'
    copyLinkBtn.onclick = () => {
      let url = share_key
        ? `${location.origin}${sharePath()}?key=${encodeURIComponent(share_key)}`
        : new URL(location.pathname, location.origin).href
      void copyText(url).then(ok => {
        if (ok) showToast('Copied link')
        else offerText(url, 'Clipboard blocked — copy the link below')
      })
    }
    return
  }

  copyLinkBtn.disabled = false
  copyLinkBtn.textContent = COPY_URL_ICON
  copyLinkBtn.title = file.key_kind === 'view' || canIssue
    ? 'Copy share link (view key — read-only)'
    : 'Copy page URL'

  copyLinkBtn.onclick = async () => {
    // Always the read-only link — the edit link lives behind the keys dialog.
    let key =
      file.key_kind === 'view' && share_key
        ? share_key
        : await dialog.storedViewKey()
    if (!key) key = share_key
    void dialog.copy(
      key
        ? `${location.origin}${sharePath()}?key=${encodeURIComponent(key)}`
        : new URL(location.pathname, location.origin).href,
      key ? 'Copied share link' : 'Copied page URL',
    )
  }
}

/**
 * Copy text, with a fallback for contexts where the async Clipboard API is
 * unavailable or silently ignores the write (plain http, lost user gesture).
 * Returns false only when both paths fail, so callers can stop claiming success.
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // insecure context or permission: try the legacy path below
  }
  try {
    let area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    let ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

/** Last resort when the clipboard is unavailable: show the text to copy by hand. */
function offerText(text: string, message: string) {
  showToast(message)
  window.prompt(message, text)
}

/** Clear this browser's copy of the key, so the next visit asks for one again. */
function setupForgetKey(file: SharedFile) {
  let btn = document.querySelector<HTMLButtonElement>('#forgetKeyBtn')
  if (!btn) return
  if (file.key_kind !== 'view' && file.key_kind !== 'edit') return
  // An admin session grants access regardless, so clearing the file cookie
  // would look like it did nothing. Use "Log out" on /admin for that.
  if (file.admin) return
  btn.hidden = false
  btn.addEventListener('click', async () => {
    try {
      await fetch('/api/forget-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          file.directory_slug
            ? { directory: file.directory_slug }
            : { slug: file.slug },
        ),
      })
    } catch {
      // reload anyway: the server state is what decides
    }
    location.reload()
  })
}

const DIRECTORY_VIEW_KEY = 'md-live-viewer:dir-view'
type DirectoryView = 'list' | 'grid'

function readDirectoryView(): DirectoryView {
  try {
    return localStorage.getItem(DIRECTORY_VIEW_KEY) === 'grid' ? 'grid' : 'list'
  } catch {
    return 'list'
  }
}

function saveDirectoryView(view: DirectoryView) {
  try {
    localStorage.setItem(DIRECTORY_VIEW_KEY, view)
  } catch {
    // private mode / disabled storage: the toggle still works for this page
  }
}

/** Preview block for a grid card; only images and videos fetch their bytes. */
function renderDirectoryPreview(
  directory: SharedDirectory,
  entry: SharedDirectoryFile,
): HTMLElement {
  let preview = document.createElement('div')
  preview.className = 'directory-preview'
  if (entry.viewer === 'image') {
    let image = document.createElement('img')
    image.src = directoryRawUrl(directory.slug, entry.filename)
    image.alt = ''
    image.loading = 'lazy'
    image.decoding = 'async'
    preview.append(image)
    return preview
  }
  if (entry.viewer === 'video') {
    let video = document.createElement('video')
    video.src = directoryRawUrl(directory.slug, entry.filename)
    video.preload = 'metadata'
    video.muted = true
    video.setAttribute('muted', '')
    video.playsInline = true
    preview.append(video)
    let play = document.createElement('span')
    play.className = 'directory-play'
    play.setAttribute('aria-hidden', 'true')
    play.textContent = '▶'
    preview.append(play)
    return preview
  }
  let labels: Record<string, string> = {
    markdown: 'MD',
    text: 'TXT',
    pdf: 'PDF',
    audio: 'AUDIO',
    archive: 'ZIP',
  }
  let badge = document.createElement('span')
  badge.className = 'directory-badge'
  badge.dataset.kind = entry.viewer
  badge.textContent = labels[entry.viewer] ?? 'FILE'
  preview.append(badge)
  return preview
}

function directoryFileLines(entry: SharedDirectoryFile): {
  name: string
  meta: string
  hoverTitle: string
} {
  let display = fileDisplayName(entry)
  let meta = (
    display.showTitle
      ? [entry.filename, formatBytes(entry.size), `v${entry.version}`]
      : [formatBytes(entry.size), `v${entry.version}`]
  )
    .filter(Boolean)
    .join(' · ')
  let hoverTitle =
    display.showTitle && entry.filename
      ? `${display.title} (${entry.filename})`
      : display.name
  return { name: display.name, meta, hoverTitle }
}

function renderDirectoryList(directory: SharedDirectory): HTMLElement {
  let list = document.createElement('ul')
  list.className = 'directory-list'
  for (let entry of directory.files) {
    let item = document.createElement('li')
    let link = document.createElement('a')
    link.className = 'directory-file'
    link.href = entry.url
    let lines = directoryFileLines(entry)
    let name = document.createElement('span')
    name.className = 'name'
    name.textContent = lines.name
    let meta = document.createElement('span')
    meta.className = 'meta'
    meta.textContent = lines.meta
    link.append(name, meta)
    item.append(link)
    list.append(item)
  }
  return list
}

function renderDirectoryGrid(directory: SharedDirectory): HTMLElement {
  let grid = document.createElement('ul')
  grid.className = 'directory-grid'
  for (let entry of directory.files) {
    let item = document.createElement('li')
    let link = document.createElement('a')
    link.className = 'directory-card'
    link.href = entry.url
    link.append(renderDirectoryPreview(directory, entry))
    let info = document.createElement('div')
    info.className = 'directory-card-info'
    let lines = directoryFileLines(entry)
    link.title = lines.hoverTitle
    let name = document.createElement('span')
    name.className = 'name'
    name.textContent = lines.name
    let meta = document.createElement('span')
    meta.className = 'meta'
    meta.textContent = lines.meta
    info.append(name, meta)
    link.append(info)
    item.append(link)
    grid.append(item)
  }
  return grid
}

function renderDirectoryPage(
  directory: SharedDirectory,
  share_key: string | null,
) {
  currentFilePath = null
  currentIndex = null
  let brand = brandNode.textContent ?? 'md-share'
  currentPath.textContent = directory.title
  currentPath.removeAttribute('title')
  document.title = `${directory.title} - ${brand}`
  copyRawBtn.disabled = true
  printBtn.disabled = true
  archiveLink.hidden = directory.files.length === 0
  archiveLink.href = `/d/${encodeURIComponent(directory.slug)}/archive`
  archiveLink.download = `${directory.slug}.zip`
  archiveLink.title = 'Download every file in this directory as a zip'
  copyLinkBtn.disabled = false
  copyLinkBtn.textContent = COPY_URL_ICON
  copyLinkBtn.title = 'Copy directory link (view key — read-only)'
  copyLinkBtn.onclick = async () => {
    let key: string | null = null
    if (directory.editable) {
      try {
        let response = await fetch(
          `/api/admin/directories/${directory.id}/keys`,
        )
        if (response.ok) {
          let data = (await response.json()) as { view_key?: string | null }
          key = data.view_key ?? null
        }
      } catch {
        // fall through to the page key
      }
    }
    if (!key) key = share_key
    let url = key
      ? `${location.origin}/d/${encodeURIComponent(directory.slug)}?key=${encodeURIComponent(key)}`
      : new URL(location.pathname, location.origin).href
    if (await copyText(url)) {
      copyLinkBtn.textContent = '✓'
      showToast(key ? 'Copied directory link' : 'Copied page URL')
      setTimeout(() => (copyLinkBtn.textContent = COPY_URL_ICON), 1500)
    } else {
      offerText(url, 'Clipboard blocked — copy the link below')
    }
  }

  let forgetBtn = document.querySelector<HTMLButtonElement>('#forgetKeyBtn')
  if (forgetBtn) {
    forgetBtn.hidden = true
    if (
      !directory.admin &&
      (directory.key_kind === 'view' || directory.key_kind === 'edit')
    ) {
      forgetBtn.hidden = false
      forgetBtn.addEventListener('click', async () => {
        try {
          await fetch('/api/forget-key', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ directory: directory.slug }),
          })
        } catch {
          // reload anyway: the server state is what decides
        }
        location.reload()
      })
    }
  }

  setupKeysDialog({
    keysUrl: `/api/admin/directories/${directory.id}/keys`,
    rotateUrl: kind => `/api/admin/directories/${directory.id}/rotate-${kind}`,
    linkFor: key =>
      `${location.origin}/d/${encodeURIComponent(directory.slug)}?key=${encodeURIComponent(key)}`,
    canEdit: directory.admin === true || directory.key_kind === 'edit',
    isAdmin: directory.admin === true,
    keyKind: directory.key_kind,
    subject: 'directory',
  })

  let page = document.createElement('div')
  page.className = 'directory-page'
  let heading = document.createElement('h1')
  heading.textContent = directory.title
  let count = document.createElement('p')
  count.className = 'muted'
  count.textContent = `${directory.files.length} file${directory.files.length === 1 ? '' : 's'}`
  page.append(heading, count)
  if (directory.files.length === 0) {
    let empty = document.createElement('p')
    empty.className = 'muted'
    empty.textContent = 'No files in this directory yet.'
    page.append(empty)
  } else {
    let view: DirectoryView = readDirectoryView()
    let toggle = document.createElement('div')
    toggle.className = 'directory-view-toggle'
    toggle.setAttribute('role', 'group')
    toggle.setAttribute('aria-label', 'Directory layout')
    let listBtn = document.createElement('button')
    listBtn.type = 'button'
    listBtn.textContent = 'List'
    let gridBtn = document.createElement('button')
    gridBtn.type = 'button'
    gridBtn.textContent = 'Grid'
    let body = document.createElement('div')
    let applyView = () => {
      listBtn.setAttribute('aria-pressed', String(view === 'list'))
      gridBtn.setAttribute('aria-pressed', String(view === 'grid'))
      body.replaceChildren(
        view === 'grid'
          ? renderDirectoryGrid(directory)
          : renderDirectoryList(directory),
      )
    }
    let setView = (next: DirectoryView) => {
      if (next === view) return
      view = next
      saveDirectoryView(view)
      applyView()
    }
    listBtn.onclick = () => setView('list')
    gridBtn.onclick = () => setView('grid')
    toggle.append(listBtn, gridBtn)
    applyView()
    page.append(toggle, body)
  }
  content.replaceChildren(page)
  content.scrollTop = 0
  currentRaw = ''
}

/** Files shell: one file addressed by slug, no folder picker or index. */
async function bootFiles(config: ServerConfig) {
  pageMode = 'files'
  document.documentElement.dataset.mode = 'files'
  archiveLink.hidden = true
  if (config.brand) brandNode.textContent = config.brand

  currentDirectorySlug = null
  currentDirectoryFilename = null
  currentSharedSlug = null
  let locationInfo = shareLocationFromPath()
  // A keyed page is served directly, then the URL is swapped to the clean
  // share route once the cookie is in place. The key is kept in memory so
  // "copy link" can hand out the shareable URL; `?version=` pins an old one.
  let share_key = shareKeyFromLocation()
  let version_param = new URLSearchParams(location.search).get('version')
  let shareSlug = document.querySelector<HTMLMetaElement>(
    'meta[name="share-slug"]',
  )?.content
  let shareDirectory = document.querySelector<HTMLMetaElement>(
    'meta[name="share-directory"]',
  )?.content

  let route: ShareLocation | null = locationInfo
  if (shareDirectory) {
    route = shareSlug
      ? { kind: 'member', directory: shareDirectory, slug: shareSlug }
      : { kind: 'directory', directory: shareDirectory }
  } else if (shareSlug) {
    route = { kind: 'file', slug: shareSlug }
  }
  if (!route) {
    showFileError('No file selected')
    return
  }
  if (route.kind !== 'directory') archiveLink.remove()
  if (shareSlug || shareDirectory) {
    try {
      let clean =
        route.kind === 'file'
          ? `/f/${encodeURIComponent(route.slug)}`
          : route.kind === 'directory'
            ? `/d/${encodeURIComponent(route.directory)}`
            : `/d/${encodeURIComponent(route.directory)}/${encodeURIComponent(route.slug)}`
      if (version_param) {
        clean += `?version=${encodeURIComponent(version_param)}`
      }
      history.replaceState(null, '', clean)
    } catch {
      // replaceState is unavailable in some sandboxes; the cookie still applies
    }
  }

  if (route.kind === 'directory') {
    currentDirectorySlug = route.directory
    let directoryApiUrl = `/api/directories/${encodeURIComponent(route.directory)}`
    let directoryResponse: Response
    try {
      directoryResponse = await fetch(directoryApiUrl, {
        headers: share_key ? { 'X-Page-Key': share_key } : {},
      })
    } catch (error) {
      showFileError(
        `Could not reach the server: ${(error as Error).message}`,
      )
      return
    }
    if (directoryResponse.status === 401) {
      showKeyPrompt()
      return
    }
    if (!directoryResponse.ok) {
      showFileError(
        directoryResponse.status === 404
          ? 'Directory not found'
          : `HTTP ${directoryResponse.status}`,
      )
      return
    }
    let directory = (await directoryResponse.json()) as SharedDirectory
    renderDirectoryPage(directory, share_key)
    return
  }

  let apiUrl =
    route.kind === 'member'
      ? `/api/directories/${encodeURIComponent(route.directory)}/files/${encodeURIComponent(route.slug)}`
      : `/api/files/${encodeURIComponent(route.slug)}`
  if (version_param) apiUrl += `?version=${encodeURIComponent(version_param)}`
  if (route.kind === 'member') {
    currentDirectorySlug = route.directory
  }

  let response: Response
  try {
    response = await fetch(apiUrl, {
      headers: share_key ? { 'X-Page-Key': share_key } : {},
    })
  } catch (error) {
    showFileError(`Could not reach the server: ${(error as Error).message}`)
    return
  }
  if (response.status === 401) {
    showKeyPrompt()
    return
  }
  if (!response.ok) {
    showFileError(
      response.status === 404 ? 'File not found' : `HTTP ${response.status}`,
    )
    return
  }

  let file = (await response.json()) as SharedFile
  if (file.directory_slug) currentDirectorySlug = file.directory_slug
  currentDirectoryFilename = file.directory_slug ? file.filename : null
  currentSharedSlug = file.slug

  currentFilePath = null
  currentIndex = null
  let brand = brandNode.textContent ?? 'md-share'
  let showingOld = file.is_current === false
  renderFileHeader({ file, showingOld, share_key })
  currentPath.removeAttribute('title')
  document.title = fileDocumentTitle({ file, showingOld, brand })
  // Copying: a keyed page copies its key; an admin page offers to issue one.
  setupCopyLink(file, share_key)
  setupForgetKey(file)
  // Anyone who can read the file can browse its versions read-only.
  setupVersionsAndDelete(file, share_key)
  if (file.editable) setupEditing({ file, share_key, showingOld })

  if (file.viewer === 'markdown') {
    currentRaw = file.content ?? ''
    copyRawBtn.disabled = false
    copyRawBtn.title = 'Copy raw Markdown'
    printBtn.disabled = false
    await renderMarkdown(currentRaw, { trackChanges: false })
    return
  }

  // Everything below comes from the viewer's own renderers, so a shared file
  // is displayed exactly the way the viewer would display it.
  currentRaw = ''
  copyRawBtn.disabled = true

  if (file.viewer === 'text') {
    printBtn.disabled = false
    renderPlainText(file.filename || file.slug, file.content ?? '')
    return
  }

  if (file.viewer === 'image' || file.viewer === 'pdf') {
    printBtn.disabled = false
    renderMedia(file.viewer, file.slug, file.filename || file.title)
    return
  }

  if (file.viewer === 'audio' || file.viewer === 'video') {
    printBtn.disabled = true
    renderMedia(file.viewer, file.slug, file.filename || file.title)
    return
  }

  if (file.viewer === 'archive') {
    printBtn.disabled = true
    renderArchive(file, share_key)
    return
  }

  printBtn.disabled = true
  renderUnsupported(file.slug, file.size, file.filename || file.title)
}

// ---------------------------------------------------------------------------
// Drag & drop a file to open it
// ---------------------------------------------------------------------------

function dataTransferHasFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files')
}

function setupDropToOpen() {
  let overlay = document.querySelector<HTMLElement>('#dropOverlay')!
  let depth = 0

  window.addEventListener('dragenter', event => {
    if (!dataTransferHasFiles(event)) return
    event.preventDefault()
    depth++
    overlay.hidden = false
  })
  window.addEventListener('dragover', event => {
    if (!dataTransferHasFiles(event)) return
    event.preventDefault()
  })
  window.addEventListener('dragleave', event => {
    if (!dataTransferHasFiles(event)) return
    event.preventDefault()
    depth = Math.max(0, depth - 1)
    if (depth === 0) overlay.hidden = true
  })
  window.addEventListener('drop', event => {
    if (!dataTransferHasFiles(event)) return
    event.preventDefault()
    depth = 0
    overlay.hidden = true
    let file = event.dataTransfer?.files?.[0]
    if (file) void openDroppedFile(file)
  })
}

/**
 * Browsers hide a dropped file's OS path, so we recover it by matching the
 * dropped file's name against the served tree. That opens the real (watched)
 * file, with working links/images. A file from outside the served folder is
 * shown as a static, client-side preview (content only).
 */
async function openDroppedFile(file: File) {
  let matches = allFiles.filter(
    candidate => candidate === file.name || candidate.endsWith('/' + file.name),
  )

  if (matches.length === 1) {
    showToast(`Opened ${matches[0]}`)
    await loadFile(matches[0])
    return
  }

  if (matches.length > 1) {
    // Browsers hide the dropped file's path; disambiguate by metadata.
    // `file.lastModified` is the file's mtime, so size + mtime pin it down.
    let exact: string[] = []
    let sameSize: string[] = []
    for (let candidate of matches) {
      try {
        let response = await fetch(`/api/stat?path=${encodeURIComponent(candidate)}`)
        if (!response.ok) continue
        let stat = (await response.json()) as { size: number; mtimeMs: number }
        if (stat.size === file.size) {
          sameSize.push(candidate)
          if (Math.round(stat.mtimeMs) === file.lastModified) exact.push(candidate)
        }
      } catch {
        // ignore
      }
    }
    let winner = exact.length === 1 ? exact[0] : sameSize.length === 1 ? sameSize[0] : null
    if (winner) {
      showToast(`Opened ${winner}`)
      await loadFile(winner)
      return
    }
    // Still ambiguous — let the user pick.
    await openPalette()
    paletteInput.value = file.name
    await runPaletteSearch()
    showToast(`${matches.length} files named ${file.name} — pick one`)
    return
  }

  // Not in the served folder: static preview, no live updates.
  let text = await file.text()
  currentFilePath = null
  currentRaw = text
  currentPath.textContent = `📄 ${file.name} (dropped)`
  document.title = `${file.name} (dropped) - md-live-viewer`
  copyPathBtn.disabled = true
  copyRawBtn.disabled = false
  printBtn.disabled = false
  updateUrlHash('push')
  await renderMarkdown(text, { trackChanges: false })
  showToast('Preview only — not in the served folder')
}

async function boot() {
  paletteMode = getSavedPaletteMode()
  applyPaletteModeLabel()

  let config = await fetchConfig()
  if (config.mode === 'files') {
    await bootFiles(config)
    return
  }

  try {
    allFiles = await fetchFiles()
  } catch {
    // palette will retry
  }

  let state = readStateFromHash()
  let requested = state.file
  let last = localStorage.getItem('md-live-viewer:last')
  let initial = requested ?? (last && allFiles.includes(last) ? last : null)
  if (!initial && allFiles.length > 0) {
    // Prefer a README; otherwise, if the folder has a single Markdown file,
    // open it (whatever its name) instead of showing the index.
    let markdown = allFiles.filter(isMarkdownPath)
    initial =
      markdown.find(file => /readme\.md$/i.test(file)) ??
      (markdown.length === 1 ? markdown[0] : null)
  }

  if (state.index !== null) {
    showIndex(state.index, 'replace')
  } else if (initial) {
    await loadFile(initial, { history: 'replace' })
  } else {
    showIndex('', 'replace')
  }

  // Follow in-page navigation: browser back/forward, a manual hash edit, or a
  // pasted link in the same tab. These must not add another history entry.
  let navigationTarget: string | null = null
  let followUrl = () => {
    let state = readStateFromHash()
    if (state.index !== null) {
      if (state.index !== currentIndex) showIndex(state.index, 'replace')
      return
    }
    let path = state.file
    if (path === currentFilePath || path === navigationTarget) return
    if (!path) {
      if (!currentFilePath && currentIndex === null) return
      currentFilePath = null
      currentIndex = null
      currentRaw = ''
      currentPath.textContent = ''
      document.title = 'md-live-viewer'
      copyPathBtn.disabled = true
      copyRawBtn.disabled = true
      printBtn.disabled = true
      updateEmptyState()
      return
    }
    navigationTarget = path
    loadFile(path, { history: 'replace' }).finally(() => {
      if (navigationTarget === path) navigationTarget = null
    })
  }
  window.addEventListener('popstate', followUrl)
  window.addEventListener('hashchange', followUrl)

  setupDropToOpen()
  setupSelectionCopy()
  connectEvents()
}

boot()
