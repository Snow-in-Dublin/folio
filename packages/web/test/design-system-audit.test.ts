import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const SRC_DIR = join(import.meta.dirname, '..', 'src')

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full, exts))
    else if (exts.some(ext => name.endsWith(ext))) out.push(full)
  }
  return out.sort()
}

function stripCssComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '')
}

function relPosix(file: string): string {
  return relative(SRC_DIR, file).replaceAll('\\', '/')
}

describe('Folio Design System v2 — Strict Zero-Bypass Audit', () => {
  const cssFiles = walk(SRC_DIR, ['.css'])
  const nonTokenCss = cssFiles.filter(f => relPosix(f) !== 'styles/tokens.css')
  const tsxFiles = walk(SRC_DIR, ['.ts', '.tsx'])

  it('blocks raw hex, rgb(), and rgba() colors outside tokens.css', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        if (/#[0-9a-fA-F]{3,8}\b/.test(line) || /\brgba?\s*\(/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'No raw colors outside tokens.css').toEqual([])
  })

  it('blocks half-pixel font sizes across all CSS files', () => {
    const violations: string[] = []
    for (const file of cssFiles) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        if (/font-size\s*:\s*\d+\.\d+px/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'No half-pixel font sizes').toEqual([])
  })

  it('blocks raw numeric font-weight outside tokens.css (must use var(--fw-*))', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        if (/font-weight\s*:\s*\d{3}\b/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--fw-*) instead of raw numeric font-weight').toEqual([])
  })

  it('blocks raw numeric z-index outside tokens.css (must use var(--z-*))', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        if (/z-index\s*:\s*-?\d+/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--z-*) instead of raw numeric z-index').toEqual([])
  })

  it('blocks parallel --vp-* token namespace across all CSS files', () => {
    const violations: string[] = []
    for (const file of cssFiles) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        if (/--vp-[a-zA-Z0-9-]+/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Merge --vp-* into core tokens.css').toEqual([])
  })

  it('requires every icon to come from src/ui/Icon.tsx (no direct lucide-react imports or raw UI <svg>)', () => {
    const violations: string[] = []
    for (const file of tsxFiles) {
      const rel = relPosix(file)
      if (rel === 'ui/Icon.tsx') continue
      const text = readFileSync(file, 'utf8')
      if (/from\s+['"]lucide-react['"]/.test(text)) {
        violations.push(`${rel}: direct lucide-react import (use Icon from ui/Icon.tsx)`)
      }
      // Strip block/line comments and regex literals before checking for JSX <svg>
      const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/\/[^/\n]+\/[gimsuy]*/g, '')
      if (/<svg[\s>]/.test(stripped)) {
        violations.push(`${rel}: raw <svg> element (register icon in ui/Icon.tsx)`)
      }
    }
    expect(violations, 'All icons must come from ui/Icon.tsx').toEqual([])
  })

  it('blocks undefined CSS custom property var(--...) references across all CSS files', () => {
    const defined = new Set<string>()
    for (const file of cssFiles) {
      const content = readFileSync(file, 'utf8')
      for (const m of content.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
        if (m[1]) defined.add(m[1])
      }
    }
    // Runtime CSS vars set by Radix/libraries
    defined.add('--radix-tooltip-content-transform-origin')
    defined.add('--radix-popover-content-transform-origin')
    const undefinedRefs: string[] = []
    for (const file of cssFiles) {
      const rel = relative(SRC_DIR, file)
      const content = readFileSync(file, 'utf8')
      for (const m of content.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
        const name = m[1]
        if (name && !defined.has(name)) {
          undefinedRefs.push(`${rel}: ${name}`)
        }
      }
    }
    expect(undefinedRefs, 'Every var(--...) must resolve to a defined token').toEqual([])
  })

  it('blocks visual inline style={{ ... }} literals in TSX (allows dynamic geometry/vars only)', () => {
    const bannedProps = /\b(color|background|backgroundColor|border|borderColor|borderRadius|fontSize|fontWeight|boxShadow|zIndex)\s*:/
    const violations: string[] = []
    for (const file of tsxFiles) {
      const rel = relative(SRC_DIR, file)
      const lines = readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, idx) => {
        if (line.includes('style={{') && bannedProps.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 120)}`)
        }
      })
    }
    expect(violations, 'Move visual inline styles into CSS module with DS v2 tokens').toEqual([])
  })

  it('enforces DS v2.1 layout rhythm tokens and unified SidebarFilterBar across sidebar panels', () => {
    const tokens = readFileSync(join(SRC_DIR, 'styles', 'tokens.css'), 'utf8')
    for (const name of [
      '--page-pad-top',
      '--section-header-pb',
      '--section-header-mb',
      '--section-group-gap',
      '--row-pad-y',
      '--sidebar-toolbar-py',
      '--sidebar-toolbar-px',
    ]) {
      expect(tokens, `tokens.css must define layout token ${name}`).toContain(`${name}:`)
    }
    for (const panel of ['explorer/Explorer.tsx', 'library/Library.tsx', 'search/SearchPanel.tsx']) {
      const src = readFileSync(join(SRC_DIR, panel), 'utf8')
      expect(src, `${panel} must use canonical SidebarFilterBar`).toContain('SidebarFilterBar')
    }
    for (const page of ['settings/ApprovalCard.tsx', 'settings/ShortcutsCard.tsx', 'presets/PresetPanel.tsx']) {
      const src = readFileSync(join(SRC_DIR, page), 'utf8')
      expect(src, `${page} must use canonical SearchInput`).toContain('SearchInput')
    }
    const themeSrc = readFileSync(join(SRC_DIR, 'editor', 'theme.ts'), 'utf8')
    expect(themeSrc, 'editor/theme.ts must use var(--fw-*) tokens instead of raw weights').not.toMatch(/fontWeight:\s*['"]\d{3}['"]/)
  })

  it('blocks raw font-size px outside tokens.css (must use var(--fs-*))', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        if (/^\s*font-size\s*:\s*\d+(?:\.\d+)?px\s*;/.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--fs-*) instead of raw font-size px').toEqual([])
  })

  it('blocks raw border-radius >= 3px outside tokens.css (must use var(--radius-*))', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        const m = /^\s*border(?:-[a-z]+)?-radius\s*:\s*([^;]+);/.exec(line)
        if (m && m[1] && /\b([3-9]|[1-9]\d+)px\b/.test(m[1])) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--radius-*) instead of raw border-radius px').toEqual([])
  })

  it('blocks raw gap >= 3px outside tokens.css (must use var(--space-*) / layout tokens)', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        const m = /^\s*(?:row-|column-)?gap\s*:\s*([^;]+);/.exec(line)
        if (m && m[1] && /\b([3-9]|[1-9]\d+)px\b/.test(m[1]) && !m[1].includes('calc(')) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--space-*) instead of raw gap px').toEqual([])
  })

  it('blocks raw padding/margin 3px..56px outside tokens.css (must use var(--space-*) / layout tokens)', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        const m = /^\s*(?:padding|margin)(?:-(?:top|right|bottom|left))?\s*:\s*([^;]+);/.exec(line)
        if (m && m[1] && !m[1].includes('calc(')) {
          const hits = [...m[1].matchAll(/\b(\d+(?:\.\d+)?)px\b/g)].map(x => Number(x[1])).filter(n => n >= 3 && n <= 56)
          if (hits.length > 0) violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--space-*) or layout tokens instead of raw padding/margin px').toEqual([])
  })

  it('blocks raw transition durations outside tokens.css (must use var(--dur-*))', () => {
    const violations: string[] = []
    for (const file of nonTokenCss) {
      const rel = relative(SRC_DIR, file)
      const lines = stripCssComments(readFileSync(file, 'utf8')).split('\n')
      lines.forEach((line, idx) => {
        const m = /^\s*transition\s*:\s*([^;]+);/.exec(line)
        if (m && m[1] && /\b\d+(?:\.\d+)?m?s\b/.test(m[1])) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`)
        }
      })
    }
    expect(violations, 'Use var(--dur-*) instead of raw transition durations').toEqual([])
  })

  it('requires every styles[key] reference in TSX to exist in its imported CSS Module', () => {
    const violations: string[] = []
    for (const file of tsxFiles) {
      if (!file.endsWith('.tsx')) continue
      const src = readFileSync(file, 'utf8')
      for (const [, varName = '', cssImport = ''] of src.matchAll(/import\s+(\w+)\s+from\s+['"](\.[^'"]+\.module\.css)['"]/g)) {
        const css = stripCssComments(readFileSync(join(file, '..', cssImport), 'utf8'))
        const defined = new Set([...css.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g)].map(x => x[1]))
        const used = new Set([...src.matchAll(new RegExp(`\\b${varName}(?:\\[['"]([^'"]+)['"]\\]|\\.([a-zA-Z_][\\w-]*))`, 'g'))].map(hit => hit[1] ?? hit[2]!))
        for (const cls of used) {
          if (!defined.has(cls)) violations.push(`${relative(SRC_DIR, file)}: ${varName}['${cls}'] is not defined in ${cssImport}`)
        }
      }
    }
    expect(violations, 'Every CSS Module class referenced in TSX must exist').toEqual([])
  })
})

describe('no leftovers', () => {
  const files = walk(SRC_DIR, ['.ts', '.tsx'])
  const isMessages = (file: string): boolean => relPosix(file).startsWith('i18n/')
  const code = files.filter(file => !isMessages(file)).map(file => readFileSync(file, 'utf8'))

  it('uses every message key', () => {
    const all = code.join('\n')
    // `permission.kind.${kind}` counts as a use of every key below `permission.kind.`.
    const prefixes = [...all.matchAll(/`([a-zA-Z][\w.]*\.)\$\{/g)].map(match => match[1]!)
    const keys = new Set(files.filter(isMessages).flatMap(file =>
      [...readFileSync(file, 'utf8').matchAll(/^\s+'([\w.-]+)':/gm)].map(match => match[1]!)))
    const unused = [...keys].filter(key =>
      !prefixes.some(prefix => key.startsWith(prefix)) && !['\'', '"', '`'].some(quote => all.includes(`${quote}${key}${quote}`)))
    expect(unused).toEqual([])
  })

  it('uses every class of every CSS module', () => {
    const unused = walk(SRC_DIR, ['.module.css']).flatMap(file => {
      const css = stripCssComments(readFileSync(file, 'utf8'))
      const users = code.filter(source => source.includes(basename(file))).join('\n')
      const names = new Set([...css.replace(/:global\([^)]*\)/g, '').replace(/\{[^{}]*\}/g, '{}').matchAll(/\.([a-zA-Z_][\w-]*)/g)].map(match => match[1]!))
      return [...names]
        .filter(name => !new RegExp(`['"\`.]${name}\\b`).test(users) && !new RegExp(`composes:[^;]*\\b${name}\\b`).test(css))
        .map(name => `${relative(SRC_DIR, file)}: .${name}`)
    })
    expect(unused).toEqual([])
  })
})
