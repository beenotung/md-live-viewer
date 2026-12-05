import { micromark } from 'micromark'
import { gfm, gfmHtml } from 'micromark-extension-gfm'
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
/** Index scope when the page shows the document index; null = not index mode. */
let currentIndex: string | null = null
let currentRaw = ''
let serverRoot = ''
let renderToken = 0
let toastTimeout: number | undefined
let paletteSearchToken = 0
/** Which shell `boot()` chose; docs mode wires none of the folder UI. */
let pageMode: 'folder' | 'docs' = 'folder'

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
  for (let el of Array.from(content.children) as HTMLElement[]) {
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

/** Render raw markdown into the content pane. */
async function renderMarkdown(markdownText: string, options: { trackChanges?: boolean } = {}) {
  let token = ++renderToken
  let html = markdownToHtml(markdownText)
  content.innerHTML = html
  normalizeTableCells(content)
  renderLatex(content)
  highlightCodeBlocks(content)
  addCodeCopyButtons(content)
  addInlineCodeCopy(content)
  await renderMermaid(content)
  if (token !== renderToken) return
  rewriteRelativeUrls()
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

/**
 * Rewrite relative image/link URLs so they load through the file server
 * instead of resolving against the viewer's own URL. Links to other markdown
 * files navigate inside the viewer; other files open as raw.
 */
function rewriteRelativeUrls() {
  let baseDir = currentFilePath
    ? currentFilePath.slice(0, currentFilePath.lastIndexOf('/') + 1)
    : ''

  for (let image of content.querySelectorAll<HTMLImageElement>('img[src]')) {
    let value = image.getAttribute('src')
    if (!value || isAbsoluteUrl(value)) continue
    let resolved = resolveRelative(baseDir, value)
    if (resolved) image.setAttribute('src', `/raw/${resolved}`)
  }

  for (let anchor of content.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    let value = anchor.getAttribute('href')
    if (!value || value.startsWith('#')) continue
    if (isAbsoluteUrl(value)) {
      anchor.setAttribute('target', '_blank')
      anchor.setAttribute('rel', 'noreferrer')
      continue
    }
    let resolved = resolveRelative(baseDir, value)
    if (!resolved) continue
    let withoutAnchor = resolved.split('#')[0]
    if (isMarkdownPath(withoutAnchor)) {
      anchor.setAttribute('href', '#')
      anchor.onclick = event => {
        event.preventDefault()
        if (withoutAnchor) loadFile(withoutAnchor)
      }
      continue
    }
    anchor.setAttribute('href', `/raw/${resolved}`)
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
    a === b ? 0 : a === '' ? -1 : b === '' ? 1 : a < b ? -1 : 1,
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
    for (let item of items.sort()) {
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

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'ogv', 'mov'])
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
  return '/raw/' + relativePath.split('/').map(encodeURIComponent).join('/')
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
  sql: 'sql',
}

/**
 * Render a non-Markdown text file verbatim — no Markdown interpretation — so
 * `.py`/`.json`/config files are not mangled into headings and emphasis.
 */
function renderPlainText(filePath: string, text: string) {
  let language = CODE_LANGUAGES[fileExtension(filePath)]
  let pre = document.createElement('pre')
  pre.className = 'plain-text'
  let code = document.createElement('code')
  if (language) code.className = `language-${language}`
  code.textContent = text
  pre.append(code)
  content.replaceChildren(pre)
  if (language) highlightCodeBlocks(content)
  addCodeCopyButtons(content)
}

/** Show a non-Markdown file directly (never through the Markdown renderer). */
function renderMedia(kind: MediaKind, relativePath: string) {
  let src = rawUrl(relativePath)
  let name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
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

/** Card for a file the viewer cannot display (Office docs, archives, ...). */
function renderUnsupported(relativePath: string, size?: number) {
  let name = relativePath.slice(relativePath.lastIndexOf('/') + 1)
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
  meta.textContent = [FILE_KIND[ext], typeof size === 'number' ? formatBytes(size) : null, 'preview not supported']
    .filter(Boolean)
    .join(' · ')

  let link = document.createElement('a')
  link.className = 'file-open'
  link.href = rawUrl(relativePath)
  link.target = '_blank'
  link.rel = 'noreferrer'
  link.textContent = 'Open ↗'

  card.append(icon, title, meta, link)
  wrap.append(card)
  content.replaceChildren(wrap)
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
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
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
  if (pageMode === 'docs') return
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
  if (pageMode === 'docs') return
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
  mode: 'folder' | 'docs'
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
      mode: data.mode === 'docs' ? 'docs' : 'folder',
      brand: data.brand,
    }
  } catch {
    // keep the built-in defaults
    return { mode: 'folder' }
  }
}

// ---------------------------------------------------------------------------
// Docs shell (the share service)
// ---------------------------------------------------------------------------

type SharedDoc = {
  id: string
  kind: 'markdown' | 'pdf' | 'image'
  title: string
  content: string
  version: number
  updatedAt: string
}

/** `/d/<id>` → id, or null when the URL isn't a document route. */
function docsIdFromPath(): string | null {
  let match = /^\/d\/([^/]+)\/?$/.exec(location.pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

function showDocError(message: string, title?: string) {
  let brand = brandNode.textContent ?? 'md-share'
  let heading = document.createElement('h2')
  heading.textContent = message
  let wrap = document.createElement('div')
  wrap.className = 'doc-error'
  wrap.append(heading)
  content.replaceChildren(wrap)
  document.title = title ? `${title} - ${brand}` : brand
}

/** Docs shell: one document addressed by id, no folder picker or index. */
async function bootDocs(config: ServerConfig) {
  pageMode = 'docs'
  document.documentElement.dataset.mode = 'docs'
  if (config.brand) brandNode.textContent = config.brand

  let id = docsIdFromPath()
  if (!id) {
    showDocError('No document selected')
    return
  }

  let response: Response
  try {
    response = await fetch(`/api/docs/${encodeURIComponent(id)}`)
  } catch (error) {
    showDocError(`Could not reach the server: ${(error as Error).message}`)
    return
  }
  if (!response.ok) {
    showDocError(
      response.status === 404 ? 'Document not found' : `HTTP ${response.status}`,
    )
    return
  }

  let doc = (await response.json()) as SharedDoc
  if (doc.kind !== 'markdown') {
    showDocError('Only markdown documents are rendered so far', doc.title)
    return
  }

  currentFilePath = null
  currentIndex = null
  currentRaw = doc.content
  currentPath.textContent = doc.title
  currentPath.removeAttribute('title')
  document.title = `${doc.title} - ${brandNode.textContent ?? 'md-share'}`
  copyRawBtn.disabled = false
  copyRawBtn.title = 'Copy raw Markdown'
  copyPathBtn.disabled = true
  printBtn.disabled = false
  await renderMarkdown(doc.content, { trackChanges: false })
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
  if (config.mode === 'docs') {
    await bootDocs(config)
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
