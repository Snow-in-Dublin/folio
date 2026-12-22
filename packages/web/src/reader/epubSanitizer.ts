import createDOMPurify from 'dompurify'
import { t } from '../i18n/index.ts'
import {
  ANCHOR_ID_PREFIX,
  localTagName,
  parseAttributes,
  resolveEpubPath,
  splitHrefAndFragment,
  stripControlAndLeadingWhitespace,
} from './epubParser.ts'

const ALLOWED_TAGS = [
  'a',
  'abbr',
  'address',
  'article',
  'aside',
  'b',
  'bdi',
  'bdo',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'main',
  'mark',
  'nav',
  'ol',
  'p',
  'pre',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'section',
  'small',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'time',
  'tr',
  'u',
  'ul',
  'var',
  'wbr',
] as const

const ALLOWED_TAG_SET = new Set<string>(ALLOWED_TAGS)

const FORBIDDEN_CONTENT_TAGS = [
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'noscript',
  'template',
  'svg',
  'math',
  'noembed',
  'noframes',
  'audio',
  'video',
  'canvas',
  'portal',
  'dialog',
] as const

const FORBIDDEN_CONTENT_TAG_SET = new Set<string>(FORBIDDEN_CONTENT_TAGS)

const VOID_TAGS = new Set<string>(['br', 'col', 'hr', 'img', 'wbr'])

const FORBIDDEN_ATTRS = [
  'style',
  'srcset',
  'formaction',
  'action',
  'xlink:href',
  'background',
  'poster',
  'ping',
  'dynsrc',
  'lowsrc',
] as const

const ALLOWED_ATTRS = [
  'alt',
  'aria-label',
  'class',
  'colspan',
  'datetime',
  'dir',
  'headers',
  'href',
  'id',
  'lang',
  'rowspan',
  'scope',
  'src',
  'start',
  'title',
  'type',
  'data-epub-href',
  'data-epub-blocked',
] as const

const ALLOWED_ATTR_SET = new Set<string>(ALLOWED_ATTRS)

export type SanitizedEpubUrlResult =
  | { kind: 'image'; src: string }
  | { kind: 'fragment'; fragment: string }
  | { kind: 'internal'; path: string; fragment?: string }
  | { kind: 'external-blocked' }
  | { kind: 'blocked' }

export interface SanitizeEpubHtmlOptions {
  readonly chapterPath: string
  readonly resolveImageUrl?: (zipPath: string) => string | undefined
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeHtmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function sanitizeAnchorId(raw: string): string {
  return raw.trim().replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128) || 'section'
}

/** Strict URL policy shared between browser DOMPurify hooks and Node unit-test sanitizer. */
export function sanitizeEpubUrl(
  rawUrl: string,
  basePath: string,
  kind: 'image' | 'link',
  resolveImageUrl?: (zipPath: string) => string | undefined,
): SanitizedEpubUrlResult {
  const cleaned = stripControlAndLeadingWhitespace(rawUrl)
  if (cleaned === '') return { kind: 'blocked' }

  if (cleaned.startsWith('//')) {
    return kind === 'link' ? { kind: 'external-blocked' } : { kind: 'blocked' }
  }

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned)
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!.toLowerCase()
    if (kind === 'link' && (scheme === 'http' || scheme === 'https')) {
      return { kind: 'external-blocked' }
    }
    if (kind === 'image' && (scheme === 'http' || scheme === 'https')) {
      return { kind: 'blocked' }
    }
    // Reject javascript:, vbscript:, data:, file:, ftp:, blob:, and unknown schemes.
    return { kind: 'blocked' }
  }

  if (kind === 'image') {
    const resolved = resolveEpubPath(basePath, cleaned)
    if (resolved === undefined || resolveImageUrl === undefined) return { kind: 'blocked' }
    const blobUrl = resolveImageUrl(resolved)
    if (blobUrl === undefined || !blobUrl.startsWith('blob:')) return { kind: 'blocked' }
    return { kind: 'image', src: blobUrl }
  }

  const { pathPart, fragment } = splitHrefAndFragment(cleaned)
  if (pathPart === '') {
    return fragment === undefined ? { kind: 'blocked' } : { kind: 'fragment', fragment }
  }
  const resolved = resolveEpubPath(basePath, pathPart)
  if (resolved === undefined) return { kind: 'blocked' }
  return fragment === undefined ? { kind: 'internal', path: resolved } : { kind: 'internal', path: resolved, fragment }
}

/** Converts `<svg><image href/xlink:href="internal.jpg"/></svg>` cover wrappers into `<img>` before sanitizing. */
function normalizeCoverSvgImages(html: string): string {
  return html.replace(/<svg\b[^>]*>([\s\S]*?)<\/svg>/gi, (_full, inner: string) => {
    const imgMatch = /<image\b[^>]*?(?:xlink:href|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*\/?>/i.exec(inner)
    if (imgMatch === null) return ''
    const rawHref = (imgMatch[1] ?? imgMatch[2] ?? imgMatch[3] ?? '').trim()
    if (rawHref === '' || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(rawHref)) return ''
    return `<img src="${escapeHtmlAttr(rawHref)}" alt="${escapeHtmlAttr(t('reader2.epubCoverAlt'))}" />`
  })
}

/**
 * Strict DOM-free allowlist HTML sanitizer used when running unit tests in Node
 * (no `window`/`document`). Browsers ALWAYS execute the DOMPurify path instead.
 */
function sanitizeEpubHtmlWithoutDom(html: string, options: SanitizeEpubHtmlOptions): string {
  const source = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<\?[\s\S]*?\?>/g, '')

  const out: string[] = []
  const openTags: string[] = []
  let skipTag: string | null = null
  let skipDepth = 0

  const tokenRe = /<(\/?)([a-zA-Z_:][a-zA-Z0-9_.:-]*)([\s\S]*?)(\/?)>/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(source)) !== null) {
    if (skipTag === null && match.index > lastIndex) {
      out.push(source.slice(lastIndex, match.index))
    }
    lastIndex = tokenRe.lastIndex

    const isClose = match[1] === '/'
    const tag = localTagName(match[2]!)
    const rawAttrs = match[3] ?? ''
    const isSelfClose = match[4] === '/'

    if (skipTag !== null) {
      if (tag === skipTag) {
        if (isClose) {
          skipDepth -= 1
          if (skipDepth <= 0) {
            skipTag = null
            skipDepth = 0
          }
        } else if (!isSelfClose) {
          skipDepth += 1
        }
      }
      continue
    }

    if (FORBIDDEN_CONTENT_TAG_SET.has(tag)) {
      if (!isClose && !isSelfClose) {
        skipTag = tag
        skipDepth = 1
      }
      continue
    }

    if (!ALLOWED_TAG_SET.has(tag)) continue

    if (isClose) {
      const idx = openTags.lastIndexOf(tag)
      if (idx !== -1) {
        while (openTags.length > idx) {
          out.push(`</${openTags.pop()!}>`)
        }
      }
      continue
    }

    const attrs = parseAttributes(rawAttrs)
    const serialized: string[] = []
    for (const [rawKey, rawVal] of Object.entries(attrs)) {
      const key = rawKey.toLowerCase()
      if (key.startsWith('on')) continue
      if (!ALLOWED_ATTR_SET.has(key) || key === 'data-epub-href' || key === 'data-epub-blocked') continue
      if (key === 'id') {
        serialized.push(`id="${escapeHtmlAttr(`${ANCHOR_ID_PREFIX}${sanitizeAnchorId(rawVal)}`)}"`)
        continue
      }
      if (key === 'src') {
        if (tag !== 'img') continue
        const res = sanitizeEpubUrl(rawVal, options.chapterPath, 'image', options.resolveImageUrl)
        if (res.kind === 'image') {
          serialized.push(`src="${escapeHtmlAttr(res.src)}"`)
        } else {
          serialized.push('data-epub-blocked="image"')
        }
        continue
      }
      if (key === 'href') {
        if (tag !== 'a') continue
        const res = sanitizeEpubUrl(rawVal, options.chapterPath, 'link')
        if (res.kind === 'fragment') {
          serialized.push('href="#"')
          serialized.push(`data-epub-href="#${escapeHtmlAttr(res.fragment)}"`)
        } else if (res.kind === 'internal') {
          const target = res.fragment === undefined ? res.path : `${res.path}#${res.fragment}`
          serialized.push('href="#"')
          serialized.push(`data-epub-href="${escapeHtmlAttr(target)}"`)
        } else {
          serialized.push('data-epub-blocked="link"')
        }
        continue
      }
      serialized.push(`${key}="${escapeHtmlAttr(rawVal)}"`)
    }

    const attrStr = serialized.length === 0 ? '' : ` ${serialized.join(' ')}`
    if (VOID_TAGS.has(tag)) {
      out.push(`<${tag}${attrStr} />`)
    } else if (isSelfClose) {
      out.push(`<${tag}${attrStr}></${tag}>`)
    } else {
      out.push(`<${tag}${attrStr}>`)
      openTags.push(tag)
    }
  }

  if (skipTag === null && lastIndex < source.length) {
    out.push(source.slice(lastIndex))
  }
  while (openTags.length > 0) {
    out.push(`</${openTags.pop()!}>`)
  }
  return out.join('')
}

/**
 * Strictly sanitizes EPUB chapter HTML.
 * In browsers this always runs `DOMPurify.sanitize` with allowlisted tags/attrs, forbidden
 * executable/external resources, `blob:` image rewriting, and safe anchor rewriting.
 */
export function sanitizeEpubHtml(html: string, options: SanitizeEpubHtmlOptions): string {
  const withoutHead = html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '')
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(withoutHead)
  const rawBody = bodyMatch === null ? withoutHead : bodyMatch[1]!
  const normalized = normalizeCoverSvgImages(rawBody)

  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return sanitizeEpubHtmlWithoutDom(normalized, options)
  }

  const purifier = createDOMPurify(window)
  if (!purifier.isSupported) {
    // Fail closed inside any browser context lacking DOMPurify support.
    return ''
  }

  purifier.addHook('afterSanitizeAttributes', node => {
    const tag = node.tagName.toLowerCase()
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on') || FORBIDDEN_ATTRS.includes(name as (typeof FORBIDDEN_ATTRS)[number])) {
        node.removeAttribute(attr.name)
      }
    }

    const id = node.getAttribute('id')
    if (id !== null) {
      node.setAttribute('id', `${ANCHOR_ID_PREFIX}${sanitizeAnchorId(id)}`)
    }

    if (tag === 'img') {
      const rawSrc = node.getAttribute('src')
      if (rawSrc === null) {
        node.setAttribute('data-epub-blocked', 'image')
      } else {
        const result = sanitizeEpubUrl(rawSrc, options.chapterPath, 'image', options.resolveImageUrl)
        if (result.kind === 'image') {
          node.setAttribute('src', result.src)
        } else {
          node.removeAttribute('src')
          node.setAttribute('data-epub-blocked', 'image')
        }
      }
    } else if (tag === 'a') {
      const rawHref = node.getAttribute('href')
      if (rawHref !== null) {
        const result = sanitizeEpubUrl(rawHref, options.chapterPath, 'link')
        if (result.kind === 'fragment') {
          node.setAttribute('href', '#')
          node.setAttribute('data-epub-href', `#${result.fragment}`)
        } else if (result.kind === 'internal') {
          node.setAttribute('href', '#')
          node.setAttribute('data-epub-href', result.fragment === undefined ? result.path : `${result.path}#${result.fragment}`)
        } else {
          node.removeAttribute('href')
          node.setAttribute('data-epub-blocked', 'link')
          if (result.kind === 'external-blocked') {
            node.setAttribute('title', t('reader2.epubExternalLinkBlocked'))
          }
        }
      }
    }
  })

  try {
    return purifier.sanitize(normalized, {
      ALLOWED_TAGS: [...ALLOWED_TAGS],
      ALLOWED_ATTR: [...ALLOWED_ATTRS],
      FORBID_TAGS: [...FORBIDDEN_CONTENT_TAGS, 'meta', 'link', 'base'],
      FORBID_CONTENTS: [...FORBIDDEN_CONTENT_TAGS],
      FORBID_ATTR: [...FORBIDDEN_ATTRS],
      ALLOW_DATA_ATTR: false,
      ALLOW_UNKNOWN_PROTOCOLS: false,
      SANITIZE_DOM: true,
      WHOLE_DOCUMENT: false,
      // Allow blob:/relative paths through DOMPurify's initial URI filter so afterSanitizeAttributes
      // can strictly rewrite internal zip images to verified blob: URLs and strip all external/JS URIs.
      ALLOWED_URI_REGEXP: /^(?:[^:]*|blob:)/i,
    })
  } finally {
    purifier.removeAllHooks()
  }
}
