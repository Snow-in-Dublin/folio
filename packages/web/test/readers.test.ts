import { describe, expect, it } from 'vitest'
import {
  clampFontSize,
  formatEpubExcerpt,
  parseContainerXml,
  parseNavXhtml,
  parseNcxXml,
  parseOpfDocument,
  parseSavedEpubState,
  resolveEpubPath,
  sanitizeEpubHtml,
  sanitizeEpubUrl,
} from '../src/reader/EpubReader.tsx'
import {
  clampPage,
  clampZoom,
  formatPdfExcerpt,
  parseSavedPdfState,
  readerStorageKey,
  workspaceFileUrl,
} from '../src/reader/PdfReader.tsx'
import { BookReaderRegistry } from '../src/reader/registry.ts'
import type { BookReaderProps } from '../src/reader/registry.ts'
import { registerDefaultBookReaders } from '../src/reader/registerDefaults.ts'

describe('EPUB safe path resolution', () => {
  it('resolves relative paths inside the zip root', () => {
    expect(resolveEpubPath('OEBPS/text/ch1.xhtml', '../images/fig%201.png')).toBe('OEBPS/images/fig 1.png')
    expect(resolveEpubPath('OEBPS/content.opf', './text/ch1.xhtml#sec2')).toBe('OEBPS/text/ch1.xhtml')
    expect(resolveEpubPath('', 'META-INF/container.xml')).toBe('META-INF/container.xml')
  })

  it('rejects traversal escaping zip root, backslashes, null bytes, and malformed encodings', () => {
    expect(resolveEpubPath('OEBPS/text/ch1.xhtml', '../../../etc/passwd')).toBeUndefined()
    expect(resolveEpubPath('OEBPS/content.opf', '..\\secret.txt')).toBeUndefined()
    expect(resolveEpubPath('OEBPS/content.opf', 'bad%00name.xhtml')).toBeUndefined()
    expect(resolveEpubPath('OEBPS/content.opf', '%E0%A4%A')).toBeUndefined()
    expect(resolveEpubPath('OEBPS/content.opf', '   ')).toBeUndefined()
  })
})

describe('EPUB container, OPF, and TOC parsers', () => {
  it('extracts rootfile path from META-INF/container.xml', () => {
    const xml = `<?xml version="1.0"?>
      <container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
        <rootfiles>
          <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
        </rootfiles>
      </container>`
    expect(parseContainerXml(xml)).toBe('OEBPS/content.opf')
    expect(parseContainerXml('<container><rootfiles><rootfile full-path="../evil.opf"/></rootfiles></container>')).toBeUndefined()
  })

  it('parses OPF metadata, manifest, spine, EPUB3 nav, and EPUB2 ncx paths', () => {
    const opf = `<?xml version="1.0" encoding="utf-8"?>
      <package xmlns="http://www.idpf.org/2007/opf" version="3.0">
        <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title>线性代数 &amp; 几何</dc:title>
          <dc:creator>张老师</dc:creator>
          <dc:language>zh-CN</dc:language>
        </metadata>
        <manifest>
          <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
          <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
          <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
          <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
          <item id="evil" href="../../escape.xhtml" media-type="application/xhtml+xml"/>
        </manifest>
        <spine toc="ncx">
          <itemref idref="ch1"/>
          <itemref idref="ch2" linear="no"/>
          <itemref idref="evil"/>
        </spine>
      </package>`
    const book = parseOpfDocument(opf, 'OEBPS/content.opf')
    expect(book.title).toBe('线性代数 & 几何')
    expect(book.creator).toBe('张老师')
    expect(book.language).toBe('zh-CN')
    expect(book.navPath).toBe('OEBPS/nav.xhtml')
    expect(book.ncxPath).toBe('OEBPS/toc.ncx')
    expect(book.manifest.has('evil')).toBe(false)
    expect(book.spine).toEqual([
      { idref: 'ch1', path: 'OEBPS/text/ch1.xhtml', mediaType: 'application/xhtml+xml', linear: true },
      { idref: 'ch2', path: 'OEBPS/text/ch2.xhtml', mediaType: 'application/xhtml+xml', linear: false },
    ])
  })

  it('parses nested EPUB 3 nav.xhtml and EPUB 2 toc.ncx', () => {
    const nav = `<html><body>
      <nav epub:type="toc">
        <ol>
          <li><a href="text/ch1.xhtml#intro">第一章</a>
            <ol><li><a href="text/ch1.xhtml#sec1">1.1 定义</a></li></ol>
          </li>
          <li><a href="text/ch2.xhtml">第二章</a></li>
        </ol>
      </nav>
    </body></html>`
    expect(parseNavXhtml(nav, 'OEBPS/nav.xhtml')).toEqual([
      {
        label: '第一章',
        href: 'text/ch1.xhtml#intro',
        path: 'OEBPS/text/ch1.xhtml',
        fragment: 'intro',
        children: [
          {
            label: '1.1 定义',
            href: 'text/ch1.xhtml#sec1',
            path: 'OEBPS/text/ch1.xhtml',
            fragment: 'sec1',
            children: [],
          },
        ],
      },
      { label: '第二章', href: 'text/ch2.xhtml', path: 'OEBPS/text/ch2.xhtml', children: [] },
    ])

    const ncx = `<ncx><navMap>
      <navPoint id="p1">
        <navLabel><text>前言</text></navLabel>
        <content src="Text/preface.xhtml#top"/>
        <navPoint id="p2">
          <navLabel><text>致谢</text></navLabel>
          <content src="Text/thanks.xhtml"/>
        </navPoint>
      </navPoint>
    </navMap></ncx>`
    expect(parseNcxXml(ncx, 'OEBPS/toc.ncx')).toEqual([
      {
        label: '前言',
        href: 'Text/preface.xhtml#top',
        path: 'OEBPS/Text/preface.xhtml',
        fragment: 'top',
        children: [
          { label: '致谢', href: 'Text/thanks.xhtml', path: 'OEBPS/Text/thanks.xhtml', children: [] },
        ],
      },
    ])
  })
})

describe('EPUB URL and HTML sanitizer', () => {
  it('blocks dangerous schemes and external URLs while rewriting internal zip images and chapter links', () => {
    const blobs = new Map<string, string>([['OEBPS/images/diagram.png', 'blob:local/1']])
    const resolveImage = (p: string) => blobs.get(p)

    expect(sanitizeEpubUrl('https://evil.example/a.png', 'OEBPS/text/ch1.xhtml', 'image', resolveImage)).toEqual({
      kind: 'blocked',
    })
    expect(sanitizeEpubUrl('//evil.example/a.png', 'OEBPS/text/ch1.xhtml', 'image', resolveImage)).toEqual({
      kind: 'blocked',
    })
    expect(sanitizeEpubUrl('data:image/png;base64,AAAA', 'OEBPS/text/ch1.xhtml', 'image', resolveImage)).toEqual({
      kind: 'blocked',
    })
    expect(sanitizeEpubUrl('../images/diagram.png', 'OEBPS/text/ch1.xhtml', 'image', resolveImage)).toEqual({
      kind: 'image',
      src: 'blob:local/1',
    })
    expect(sanitizeEpubUrl('java\tscript:alert(1)', 'OEBPS/text/ch1.xhtml', 'link')).toEqual({ kind: 'blocked' })
    expect(sanitizeEpubUrl('https://example.com', 'OEBPS/text/ch1.xhtml', 'link')).toEqual({
      kind: 'external-blocked',
    })
    expect(sanitizeEpubUrl('#sec-1', 'OEBPS/text/ch1.xhtml', 'link')).toEqual({ kind: 'fragment', fragment: 'sec-1' })
    expect(sanitizeEpubUrl('ch2.xhtml#top', 'OEBPS/text/ch1.xhtml', 'link')).toEqual({
      kind: 'internal',
      path: 'OEBPS/text/ch2.xhtml',
      fragment: 'top',
    })
  })

  it('strips scripts, iframes, objects, embeds, forms, inline event handlers, styles, and remote resources', () => {
    const blobs = new Map<string, string>([['OEBPS/images/cover.jpg', 'blob:local/cover']])
    const dirty = `<!doctype html><html><head><title>bad</title><style>body{background:url(https://evil.test/x)}</style></head>
      <body>
        <h1 id="sec1" onclick="alert(1)">标题</h1>
        <script>alert("xss")</script>
        <iframe src="https://evil.test/frame">frame text</iframe>
        <object data="evil.swf"><embed src="evil.swf" /></object>
        <form action="https://evil.test"><input name="pw" /><button>提交</button></form>
        <p style="color:red" onmouseover="steal()">正文</p>
        <img src="https://evil.test/tracker.png" onerror="alert(2)" />
        <img src="../images/cover.jpg" alt="封面" />
        <svg><image xlink:href="../images/cover.jpg"/></svg>
        <a href="javascript:alert(3)">坏链接</a>
        <a href="https://evil.test">外链文本</a>
        <a href="ch2.xhtml#part1">下一节</a>
        <a href="#sec1">回到顶部</a>
      </body></html>`

    const clean = sanitizeEpubHtml(dirty, {
      chapterPath: 'OEBPS/text/ch1.xhtml',
      resolveImageUrl: p => blobs.get(p),
    })

    expect(clean).not.toMatch(/<script/i)
    expect(clean).not.toMatch(/alert\(/i)
    expect(clean).not.toMatch(/<iframe/i)
    expect(clean).not.toMatch(/<object/i)
    expect(clean).not.toMatch(/<embed/i)
    expect(clean).not.toMatch(/<form/i)
    expect(clean).not.toMatch(/<input/i)
    expect(clean).not.toMatch(/<style/i)
    expect(clean).not.toMatch(/onclick|onerror|onmouseover/i)
    expect(clean).not.toMatch(/javascript:/i)
    expect(clean).not.toMatch(/https:\/\/evil\.test/i)
    expect(clean).not.toMatch(/style=/i)

    expect(clean).toContain('id="epub-anchor-sec1"')
    expect(clean).toContain('src="blob:local/cover"')
    expect(clean).toContain('data-epub-blocked="image"')
    expect(clean).toContain('data-epub-blocked="link"')
    expect(clean).toContain('外链文本')
    expect(clean).toContain('data-epub-href="OEBPS/text/ch2.xhtml#part1"')
    expect(clean).toContain('data-epub-href="#sec1"')
    expect(clean).toContain('正文')
  })
})

describe('reader URL, storage, excerpt, and registry helpers', () => {
  it('builds authenticated same-origin file URLs and storage keys', () => {
    expect(workspaceFileUrl('books/线性代数 讲义.pdf')).toBe(
      `/api/workspace-file?path=${encodeURIComponent('books/线性代数 讲义.pdf')}`,
    )
    expect(readerStorageKey('books/a.pdf')).toBe('folio:reader:books/a.pdf')
  })

  it('clamps and parses saved PDF and EPUB reading state', () => {
    expect(clampPage(-2, 10)).toBe(1)
    expect(clampPage(99, 10)).toBe(10)
    expect(clampZoom(0.1)).toBe(0.5)
    expect(clampZoom(9)).toBe(3)
    expect(parseSavedPdfState({ page: 12, zoom: 1.5, fitWidth: false })).toEqual({ page: 12, zoom: 1.5, fitWidth: false })
    expect(parseSavedPdfState(null)).toEqual({ page: 1, zoom: 1, fitWidth: true })

    expect(clampFontSize(8)).toBe(13)
    expect(clampFontSize(40)).toBe(24)
    expect(parseSavedEpubState({ chapterIndex: 3, fontSize: 18, scrollRatio: 0.4, wide: true })).toEqual({
      chapterIndex: 3,
      fontSize: 18,
      scrollRatio: 0.4,
      wide: true,
    })
  })

  it('formats Markdown excerpts with folio://file anchors', () => {
    const pdfExcerpt = formatPdfExcerpt('books/demo.pdf', 7, '特征值定义\n第二行')
    expect(pdfExcerpt).toContain('> 特征值定义\n> 第二行')
    expect(pdfExcerpt).toContain('[第 7 页](folio://file?path=books%2Fdemo.pdf#page=7)')

    const epubExcerpt = formatEpubExcerpt('books/demo.epub', 'OEBPS/ch1.xhtml', '第一章', '重要结论')
    expect(epubExcerpt).toContain('> 重要结论')
    expect(epubExcerpt).toContain('[第一章](folio://file?path=books%2Fdemo.epub#section=OEBPS%2Fch1.xhtml)')
  })

  it('registers default pdf.js and jszip-dompurify readers and keeps foliate-js compatible', () => {
    const registry = new BookReaderRegistry()
    const dispose = registerDefaultBookReaders(registry)
    expect(registry.resolve('pdf')?.engine).toBe('pdf.js')
    expect(registry.resolve('epub')?.engine).toBe('jszip-dompurify')
    expect(registry.readiness()).toMatchObject({ ready: true, pdfReady: true, epubReady: true })
    dispose()
    expect(registry.readiness()).toMatchObject({ ready: false, pdfReady: false, epubReady: false })

    const Dummy = (_props: BookReaderProps) => null
    const off = registry.register({ kind: 'epub', engine: 'foliate-js', pageAnchorsReady: true, Component: Dummy })
    expect(registry.resolve('epub')?.engine).toBe('foliate-js')
    off()
  })
})
