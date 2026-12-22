import type JSZip from 'jszip'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'

export const MIN_FONT_SIZE = 13
export const MAX_FONT_SIZE = 24
export const DEFAULT_FONT_SIZE = 16
export const MAX_CHAPTER_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_CHAPTER_IMAGE_TOTAL_BYTES = 120 * 1024 * 1024
export const ANCHOR_ID_PREFIX = 'epub-anchor-'

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
}

export interface EpubManifestItem {
  readonly id: string
  readonly href: string
  readonly resolvedPath: string
  readonly mediaType: string
  readonly properties: readonly string[]
}

export interface EpubSpineItem {
  readonly idref: string
  readonly path: string
  readonly mediaType: string
  readonly linear: boolean
}

export interface EpubTocItem {
  readonly label: string
  readonly href: string
  readonly path: string
  readonly fragment?: string
  readonly children: readonly EpubTocItem[]
}

export interface EpubManifestBook {
  readonly title: string
  readonly creator?: string
  readonly language?: string
  readonly opfPath: string
  readonly manifest: ReadonlyMap<string, EpubManifestItem>
  readonly spine: readonly EpubSpineItem[]
  readonly navPath?: string
  readonly ncxPath?: string
}

export interface SavedEpubState {
  chapterIndex: number
  fontSize: number
  scrollRatio: number
  wide: boolean
}

export interface FlattenedTocItem {
  key: string
  label: string
  path: string
  fragment?: string
  depth: number
}

export interface LoadedEpub {
  zip: JSZip
  zipEntries: Map<string, JSZip.JSZipObject>
  book: EpubManifestBook
  manifestByPath: Map<string, EpubManifestItem>
  toc: FlattenedTocItem[]
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#([0-9]+);/g, (_match, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

export function stripControlAndLeadingWhitespace(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) continue
    out += value[i]
  }
  return out.trim()
}

export function localTagName(rawName: string): string {
  const lower = rawName.toLowerCase()
  const colon = lower.indexOf(':')
  return colon === -1 ? lower : lower.slice(colon + 1)
}

export function splitHrefAndFragment(raw: string): { pathPart: string; fragment?: string } {
  const hash = raw.indexOf('#')
  if (hash === -1) return { pathPart: raw }
  const pathPart = raw.slice(0, hash)
  const rawFrag = raw.slice(hash + 1)
  if (rawFrag === '') return { pathPart }
  try {
    return { pathPart, fragment: decodeURIComponent(rawFrag) }
  } catch {
    return { pathPart, fragment: rawFrag }
  }
}

/**
 * Safely resolves an EPUB internal relative path against `basePath`.
 * Rejects path traversal escaping the zip root, backslashes, null bytes, and malformed encodings.
 */
export function resolveEpubPath(basePath: string, relativePath: string): string | undefined {
  const cleaned = stripControlAndLeadingWhitespace(relativePath)
  if (cleaned === '') return undefined
  const queryIdx = cleaned.search(/[?#]/)
  const rawWithoutSuffix = queryIdx === -1 ? cleaned : cleaned.slice(0, queryIdx)
  if (rawWithoutSuffix === '') return undefined
  if (rawWithoutSuffix.includes('\\') || rawWithoutSuffix.includes('\0')) return undefined

  let decoded: string
  try {
    decoded = decodeURIComponent(rawWithoutSuffix)
  } catch {
    return undefined
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return undefined

  const baseDir = basePath.includes('/') ? basePath.slice(0, basePath.lastIndexOf('/')) : ''
  const combined = decoded.startsWith('/') ? decoded.slice(1) : baseDir === '' ? decoded : `${baseDir}/${decoded}`

  const segments: string[] = []
  for (const part of combined.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (segments.length === 0) return undefined
      segments.pop()
      continue
    }
    segments.push(part)
  }
  return segments.length === 0 ? undefined : segments.join('/')
}

interface ParsedXmlNode {
  tag: string
  attrs: Record<string, string>
  children: Array<ParsedXmlNode | string>
}

export function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
  let match: RegExpExecArray | null
  while ((match = re.exec(attrText)) !== null) {
    const key = match[1]!.toLowerCase()
    const value = decodeXmlEntities(match[2] ?? match[3] ?? match[4] ?? '')
    attrs[key] = value
  }
  return attrs
}

function parseXmlTree(source: string): ParsedXmlNode[] {
  const stripped = source
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
  const root: ParsedXmlNode = { tag: '#root', attrs: {}, children: [] }
  const stack: ParsedXmlNode[] = [root]
  const tokenRe = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/?)([a-zA-Z_:][a-zA-Z0-9_.:-]*)([\s\S]*?)(\/?)>/g
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = tokenRe.exec(stripped)) !== null) {
    if (match.index > lastIndex) {
      const text = decodeXmlEntities(stripped.slice(lastIndex, match.index))
      if (text !== '') stack[stack.length - 1]!.children.push(text)
    }
    lastIndex = tokenRe.lastIndex

    if (match[1] !== undefined) {
      stack[stack.length - 1]!.children.push(match[1])
      continue
    }

    const isClose = match[2] === '/'
    const rawTag = match[3]!
    const attrText = match[4] ?? ''
    const isSelfClose = match[5] === '/'
    const tag = localTagName(rawTag)

    if (isClose) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tag === tag) {
          stack.length = i
          break
        }
      }
      continue
    }

    const node: ParsedXmlNode = { tag, attrs: parseAttributes(attrText), children: [] }
    stack[stack.length - 1]!.children.push(node)
    if (!isSelfClose) stack.push(node)
  }

  if (lastIndex < stripped.length) {
    const tail = decodeXmlEntities(stripped.slice(lastIndex))
    if (tail !== '') stack[stack.length - 1]!.children.push(tail)
  }

  return root.children.filter((c): c is ParsedXmlNode => typeof c !== 'string')
}

function findFirstElement(nodes: readonly ParsedXmlNode[], tag: string): ParsedXmlNode | undefined {
  for (const node of nodes) {
    if (node.tag === tag) return node
    const nested = findFirstElement(childElements(node), tag)
    if (nested !== undefined) return nested
  }
  return undefined
}

function childElements(node: ParsedXmlNode): ParsedXmlNode[] {
  return node.children.filter((c): c is ParsedXmlNode => typeof c !== 'string')
}

function textContentOf(node: ParsedXmlNode): string {
  let out = ''
  for (const child of node.children) {
    out += typeof child === 'string' ? child : textContentOf(child)
  }
  return out.trim()
}

/** Extracts the OPF package path from `META-INF/container.xml`. */
export function parseContainerXml(xml: string): string | undefined {
  const nodes = parseXmlTree(xml)
  const rootfile = findFirstElement(nodes, 'rootfile')
  const fullPath = rootfile?.attrs['full-path']
  if (fullPath === undefined) return undefined
  return resolveEpubPath('', fullPath)
}

/** Parses an EPUB OPF package document into metadata, manifest, spine, and TOC paths. */
export function parseOpfDocument(opfXml: string, opfPath: string): EpubManifestBook {
  const nodes = parseXmlTree(opfXml)
  const pkg = findFirstElement(nodes, 'package')
  const pkgChildren = pkg === undefined ? nodes : childElements(pkg)
  const metadataNode = findFirstElement(pkgChildren, 'metadata')
  const manifestNode = findFirstElement(pkgChildren, 'manifest')
  const spineNode = findFirstElement(pkgChildren, 'spine')

  const titleNode = metadataNode === undefined ? undefined : findFirstElement(childElements(metadataNode), 'title')
  const creatorNode = metadataNode === undefined ? undefined : findFirstElement(childElements(metadataNode), 'creator')
  const langNode = metadataNode === undefined ? undefined : findFirstElement(childElements(metadataNode), 'language')

  const manifest = new Map<string, EpubManifestItem>()
  let navPath: string | undefined
  let ncxPath: string | undefined

  if (manifestNode !== undefined) {
    for (const itemNode of childElements(manifestNode)) {
      if (itemNode.tag !== 'item') continue
      const id = itemNode.attrs['id']?.trim()
      const href = itemNode.attrs['href']?.trim()
      const mediaType = itemNode.attrs['media-type']?.trim() ?? ''
      if (id === undefined || id === '' || href === undefined || href === '') continue
      const resolvedPath = resolveEpubPath(opfPath, href)
      if (resolvedPath === undefined) continue
      const properties = (itemNode.attrs['properties'] ?? '')
        .split(/\s+/)
        .map(p => p.trim())
        .filter(Boolean)
      const entry: EpubManifestItem = { id, href, resolvedPath, mediaType, properties }
      manifest.set(id, entry)
      if (navPath === undefined && properties.includes('nav')) navPath = resolvedPath
      if (ncxPath === undefined && mediaType === 'application/x-dtbncx+xml') ncxPath = resolvedPath
    }
  }

  const spineTocId = spineNode?.attrs['toc']?.trim()
  if (spineTocId !== undefined && spineTocId !== '') {
    const referenced = manifest.get(spineTocId)
    if (referenced !== undefined) ncxPath = referenced.resolvedPath
  }

  const spine: EpubSpineItem[] = []
  if (spineNode !== undefined) {
    for (const refNode of childElements(spineNode)) {
      if (refNode.tag !== 'itemref') continue
      const idref = refNode.attrs['idref']?.trim()
      if (idref === undefined || idref === '') continue
      const item = manifest.get(idref)
      if (item === undefined) continue
      const linear = refNode.attrs['linear']?.toLowerCase() !== 'no'
      spine.push({
        idref,
        path: item.resolvedPath,
        mediaType: item.mediaType,
        linear,
      })
    }
  }

  const title = titleNode !== undefined && textContentOf(titleNode) !== '' ? textContentOf(titleNode) : basename(opfPath)
  const creator = creatorNode !== undefined && textContentOf(creatorNode) !== '' ? textContentOf(creatorNode) : undefined
  const language = langNode !== undefined && textContentOf(langNode) !== '' ? textContentOf(langNode) : undefined

  return {
    title,
    ...(creator === undefined ? {} : { creator }),
    ...(language === undefined ? {} : { language }),
    opfPath,
    manifest,
    spine,
    ...(navPath === undefined ? {} : { navPath }),
    ...(ncxPath === undefined ? {} : { ncxPath }),
  }
}

function parseNavList(olNode: ParsedXmlNode, navPath: string): EpubTocItem[] {
  const items: EpubTocItem[] = []
  for (const li of childElements(olNode)) {
    if (li.tag !== 'li') continue
    const children = childElements(li)
    const anchor = children.find(child => child.tag === 'a')
    const nestedOl = children.find(child => child.tag === 'ol')
    const nested = nestedOl === undefined ? [] : parseNavList(nestedOl, navPath)
    if (anchor === undefined) {
      items.push(...nested)
      continue
    }
    const rawHref = anchor.attrs['href'] ?? ''
    const { pathPart, fragment } = splitHrefAndFragment(rawHref)
    const resolved = pathPart === '' ? navPath : resolveEpubPath(navPath, pathPart)
    if (resolved === undefined) continue
    const label = textContentOf(anchor) || t('reader2.untitledChapter')
    items.push({
      label,
      href: rawHref,
      path: resolved,
      ...(fragment === undefined ? {} : { fragment }),
      children: nested,
    })
  }
  return items
}

/** Parses EPUB 3 `nav.xhtml` table of contents. */
export function parseNavXhtml(navXml: string, navPath: string): EpubTocItem[] {
  const nodes = parseXmlTree(navXml)
  const navs: ParsedXmlNode[] = []
  const collectNavs = (list: readonly ParsedXmlNode[]): void => {
    for (const node of list) {
      if (node.tag === 'nav') navs.push(node)
      collectNavs(childElements(node))
    }
  }
  collectNavs(nodes)
  const tocNav =
    navs.find(nav => (nav.attrs['epub:type'] ?? nav.attrs['type'] ?? '').toLowerCase().split(/\s+/).includes('toc')) ??
    navs[0]
  if (tocNav === undefined) return []
  const ol = findFirstElement(childElements(tocNav), 'ol')
  return ol === undefined ? [] : parseNavList(ol, navPath)
}

function parseNcxPoints(parent: ParsedXmlNode, ncxPath: string): EpubTocItem[] {
  const items: EpubTocItem[] = []
  for (const point of childElements(parent)) {
    if (point.tag !== 'navpoint') continue
    const pointChildren = childElements(point)
    const navLabel = pointChildren.find(child => child.tag === 'navlabel')
    const labelTextNode = navLabel === undefined ? undefined : findFirstElement(childElements(navLabel), 'text')
    const contentNode = pointChildren.find(child => child.tag === 'content')
    const rawSrc = contentNode?.attrs['src'] ?? ''
    const { pathPart, fragment } = splitHrefAndFragment(rawSrc)
    const resolved = resolveEpubPath(ncxPath, pathPart)
    const children = parseNcxPoints(point, ncxPath)
    if (resolved === undefined) {
      items.push(...children)
      continue
    }
    const label = labelTextNode === undefined ? '' : textContentOf(labelTextNode)
    items.push({
      label: label || t('reader2.untitledChapter'),
      href: rawSrc,
      path: resolved,
      ...(fragment === undefined ? {} : { fragment }),
      children,
    })
  }
  return items
}

/** Parses EPUB 2 `toc.ncx` table of contents. */
export function parseNcxXml(ncxXml: string, ncxPath: string): EpubTocItem[] {
  const nodes = parseXmlTree(ncxXml)
  const navMap = findFirstElement(nodes, 'navmap')
  return navMap === undefined ? [] : parseNcxPoints(navMap, ncxPath)
}

export function clampFontSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_FONT_SIZE
  return Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, Math.round(size)))
}

export function parseSavedEpubState(raw: unknown): SavedEpubState {
  if (typeof raw !== 'object' || raw === null) {
    return { chapterIndex: 0, fontSize: DEFAULT_FONT_SIZE, scrollRatio: 0, wide: false }
  }
  const record = raw as Record<string, unknown>
  const chapterIndex =
    typeof record['chapterIndex'] === 'number' && Number.isFinite(record['chapterIndex'])
      ? Math.max(0, Math.round(record['chapterIndex']))
      : 0
  const fontSize = typeof record['fontSize'] === 'number' ? clampFontSize(record['fontSize']) : DEFAULT_FONT_SIZE
  const scrollRatio =
    typeof record['scrollRatio'] === 'number' && Number.isFinite(record['scrollRatio'])
      ? Math.max(0, Math.min(1, record['scrollRatio']))
      : 0
  const wide = typeof record['wide'] === 'boolean' ? record['wide'] : false
  return { chapterIndex, fontSize, scrollRatio, wide }
}

export function formatEpubExcerpt(relativePath: string, section: string, label: string, selectedText: string, materialId?: string): string {
  const href = materialId !== undefined && materialId !== ''
    ? `folio://m/${materialId}?cfi=${encodeURIComponent(section)}`
    : `folio://file?path=${encodeURIComponent(relativePath)}#section=${encodeURIComponent(section)}`
  const link = `[${label.replace(/[\\[\]]/g, c => `\\${c}`)}](${href})`
  const trimmed = selectedText.trim()
  if (trimmed === '') return `${link}\n`
  const quoted = trimmed
    .split(/\r?\n/)
    .map(line => `> ${line}`)
    .join('\n')
  return `${quoted}\n> — ${basename(relativePath)} ${link}\n`
}

export function flattenToc(items: readonly EpubTocItem[], depth = 0, out: FlattenedTocItem[] = []): FlattenedTocItem[] {
  for (const item of items) {
    if (out.length >= 2000) break
    out.push({
      key: `epub-toc-${out.length}`,
      label: item.label,
      path: item.path,
      ...(item.fragment === undefined ? {} : { fragment: item.fragment }),
      depth: Math.min(depth, 5),
    })
    if (item.children.length > 0) flattenToc(item.children, depth + 1, out)
  }
  return out
}

export function guessImageMime(zipPath: string, manifestByPath: ReadonlyMap<string, EpubManifestItem>): string {
  const declared = manifestByPath.get(zipPath)?.mediaType
  if (declared !== undefined && declared.startsWith('image/')) return declared
  const dot = zipPath.lastIndexOf('.')
  const ext = dot === -1 ? '' : zipPath.slice(dot + 1).toLowerCase()
  return MIME_BY_EXT[ext] ?? 'application/octet-stream'
}

export function extractImageRefs(html: string): string[] {
  const refs = new Set<string>()
  const re = /<(?:img|image)\b[^>]*?(?:src|xlink:href|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (raw !== '') refs.add(raw)
  }
  return Array.from(refs)
}

export function lookupZipEntry(entries: ReadonlyMap<string, JSZip.JSZipObject>, targetPath: string): JSZip.JSZipObject | undefined {
  return entries.get(targetPath) ?? entries.get(targetPath.normalize('NFC'))
}

export async function readZipEntryText(entry: JSZip.JSZipObject): Promise<string> {
  const bytes = await entry.async('uint8array')
  if (bytes.byteLength > MAX_CHAPTER_BYTES) {
    throw new Error(t('reader2.epubChapterTooLarge'))
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}
