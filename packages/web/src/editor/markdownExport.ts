import { getLocale } from '../i18n/index.ts'
import { parseMarkdownTable, resolveSafeImageUrl } from './livePreview.ts'
import { renderMathToHtml } from './math.ts'
import { buildStandaloneMermaidSvg, getCachedMermaidSvg, parseMermaidFenceInfo } from './mermaid.ts'

export interface HeadingItem {
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
  /** 1-based line number */
  line: number
  /** Character offset of line start */
  from: number
}

/** Extracts H1–H4 ATX headings from Markdown source while ignoring fenced code blocks. */
export function extractHeadings(doc: string): HeadingItem[] {
  const headings: HeadingItem[] = []
  const fmMatch = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(doc)
  const startOffset = fmMatch ? fmMatch[0].length : 0
  const body = startOffset > 0 ? doc.slice(startOffset) : doc
  const startLineNum = startOffset > 0 ? doc.slice(0, startOffset).split('\n').length : 1
  const lines = body.split('\n')
  let offset = startOffset
  let fence: string | null = null
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const trimmed = line.trimStart()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!
      if (fence === null) fence = marker[0]!.repeat(marker.length)
      else if (trimmed.startsWith(fence)) fence = null
    } else if (fence === null) {
      const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
      if (match !== null) {
        const level = match[1]!.length as 1 | 2 | 3 | 4 | 5 | 6
        headings.push({ level, text: match[2]!, line: startLineNum + i, from: offset })
      }
    }
    offset += raw.length + 1
  }
  return headings
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function safeExportHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  if (/^(?:https?:|mailto:|#)/i.test(trimmed)) return trimmed
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('//')) return null
  return trimmed
}

function renderInlineHtml(text: string, docPath?: string): string {
  let out = escapeHtml(text)
  // Inline code first via placeholders so inner markers stay literal.
  const codeTokens: string[] = []
  out = out.replace(/`([^`\n]+)`/g, (_, code: string) => {
    const idx = codeTokens.length
    codeTokens.push(`<code>${code}</code>`)
    return `\u0000CODE${idx}\u0000`
  })
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt: string, url: string) => {
    const decoded = url.replaceAll('&amp;', '&')
    const resolved = resolveSafeImageUrl(decoded, docPath)
    if (resolved === null) return `[${alt}]`
    return `<img src="${escapeHtml(resolved)}" alt="${alt}" />`
  })
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => {
    const decoded = url.replaceAll('&amp;', '&')
    const href = safeExportHref(decoded)
    if (href === null) return label
    return `<a href="${escapeHtml(href)}">${label}</a>`
  })
  const mathTokens: string[] = []
  out = out.replace(/\$([^$\n]+)\$/g, (_, latex: string) => {
    const idx = mathTokens.length
    mathTokens.push(renderMathToHtml(latex.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>'), false))
    return `\u0000MATH${idx}\u0000`
  })
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  out = out.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
  out = out.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
  out = out.replace(/==([^=\n]+)==/g, '<mark>$1</mark>')
  out = out.replace(/\u0000MATH(\d+)\u0000/g, (_, idx: string) => mathTokens[Number(idx)] ?? '')
  out = out.replace(/\u0000CODE(\d+)\u0000/g, (_, idx: string) => codeTokens[Number(idx)] ?? '')
  return out
}

/** Converts Markdown source to a self-contained, escaped HTML document suitable for download. */
export function renderSimpleMarkdownHtml(title: string, markdown: string, docPath?: string): string {
  const normalized = markdown.replace(/\r\n/g, '\n')
  const stripped = normalized.replace(/^---\n[\s\S]*?\n---(?:\n|$)/, '')
  const lines = stripped.split('\n')
  const parts: string[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const trimmed = line.trimStart()
    if (trimmed === '$$') {
      const mathLines: string[] = []
      i += 1
      while (i < lines.length && lines[i]!.trim() !== '$$') {
        mathLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      parts.push(`<div class="math-block">${renderMathToHtml(mathLines.join('\n'), true)}</div>`)
      continue
    }
    const singleMath = /^\$\$(.+?)\$\$$/.exec(trimmed)
    if (singleMath !== null) {
      parts.push(`<div class="math-block">${renderMathToHtml(singleMath[1]!, true)}</div>`)
      i += 1
      continue
    }
    const fence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (fence !== null) {
      const marker = fence[1]![0]!.repeat(fence[1]!.length)
      const lang = fence[2]!.trim()
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !lines[i]!.trimStart().startsWith(marker)) {
        codeLines.push(lines[i]!)
        i += 1
      }
      i += 1
      const codeText = codeLines.join('\n')
      if (parseMermaidFenceInfo(lang).isMermaid) {
        const cached = getCachedMermaidSvg(codeText)
        const standalone = cached !== undefined ? buildStandaloneMermaidSvg(cached) : null
        if (standalone !== null) {
          parts.push(`<div class="mermaid-block">${standalone}</div>`)
          continue
        }
      }
      const langAttr = lang ? ` class="language-${escapeHtml(lang)}"` : ''
      parts.push(`<pre><code${langAttr}>${escapeHtml(codeText)}</code></pre>`)
      continue
    }
    if (trimmed === '') {
      i += 1
      continue
    }
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      parts.push('<hr />')
      i += 1
      continue
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading !== null) {
      const lvl = heading[1]!.length
      parts.push(`<h${lvl}>${renderInlineHtml(heading[2]!, docPath)}</h${lvl}>`)
      i += 1
      continue
    }
    if (line.includes('|') && i + 1 < lines.length) {
      let end = i + 1
      while (end < lines.length && lines[end]!.includes('|') && lines[end]!.trim() !== '') end += 1
      const parsed = parseMarkdownTable(lines.slice(i, end).join('\n'))
      if (parsed !== null) {
        const thead = parsed.headers
          .map((h, idx) => {
            const align = parsed.alignments[idx]
            const style = align && align !== 'none' ? ` style="text-align:${align}"` : ''
            return `<th${style}>${renderInlineHtml(h, docPath)}</th>`
          })
          .join('')
        const tbody = parsed.rows
          .map(row => `<tr>${row.map((c, idx) => {
            const align = parsed.alignments[idx]
            const style = align && align !== 'none' ? ` style="text-align:${align}"` : ''
            return `<td${style}>${renderInlineHtml(c, docPath)}</td>`
          }).join('')}</tr>`)
          .join('')
        parts.push(`<table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`)
        i = end
        continue
      }
    }
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''))
        i += 1
      }
      parts.push(`<blockquote>${quoteLines.map(q => renderInlineHtml(q, docPath)).join('<br />')}</blockquote>`)
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        const content = lines[i]!.replace(/^\s*[-*+]\s+/, '')
        const task = /^\[([ xX])\]\s*(.*)$/.exec(content)
        if (task !== null) {
          const checked = task[1]!.toLowerCase() === 'x' ? ' checked' : ''
          items.push(`<li class="task"><input type="checkbox" disabled${checked} /> ${renderInlineHtml(task[2]!, docPath)}</li>`)
        } else {
          items.push(`<li>${renderInlineHtml(content, docPath)}</li>`)
        }
        i += 1
      }
      parts.push(`<ul>${items.join('')}</ul>`)
      continue
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(`<li>${renderInlineHtml(lines[i]!.replace(/^\s*\d+\.\s+/, ''), docPath)}</li>`)
        i += 1
      }
      parts.push(`<ol>${items.join('')}</ol>`)
      continue
    }
    const paraLines: string[] = []
    while (i < lines.length && lines[i]!.trim() !== '' && !/^(?:#{1,6}\s|```|~~~|\s*>\s?|\s*[-*+]\s+|\s*\d+\.\s+)/.test(lines[i]!)) {
      paraLines.push(lines[i]!)
      i += 1
    }
    parts.push(`<p>${paraLines.map(p => renderInlineHtml(p, docPath)).join('<br />')}</p>`)
  }
  return `<!doctype html>
<html lang="${getLocale()}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { max-width: 780px; margin: 2rem auto; padding: 0 1.25rem; font-family: system-ui, -apple-system, 'Noto Sans SC', sans-serif; line-height: 1.7; }
  pre { overflow-x: auto; padding: 12px 14px; border-radius: 6px; background: rgba(127,127,127,0.12); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.92em; }
  blockquote { margin: 1em 0; padding: 0.25em 1em; border-left: 3px solid #2f5fa8; background: rgba(47,95,168,0.06); }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  th, td { border: 1px solid rgba(127,127,127,0.35); padding: 6px 10px; }
  mark { background: rgba(229,192,123,0.35); padding: 0 2px; border-radius: 2px; }
  img { max-width: 100%; height: auto; border-radius: 4px; }
  .mermaid-block { margin: 1.25em 0; text-align: center; overflow-x: auto; }
  .mermaid-block svg { max-width: 100%; height: auto; }
  li.task { list-style: none; margin-left: -1.2em; }
</style>
</head>
<body>
${parts.join('\n')}
</body>
</html>`
}
