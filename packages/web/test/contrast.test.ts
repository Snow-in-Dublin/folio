import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readText } from './read-text.ts'

function collectCssFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...collectCssFiles(full))
    else if (name.endsWith('.css')) out.push(full)
  }
  return out
}

/** WCAG 2 relative luminance and contrast, sRGB. */
function channel(value: number): number {
  const c = value / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const h = hex.replace('#', '')
  const r = channel(parseInt(h.slice(0, 2), 16))
  const g = channel(parseInt(h.slice(2, 4), 16))
  const b = channel(parseInt(h.slice(4, 6), 16))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrast(foreground: string, background: string): number {
  const lighter = Math.max(luminance(foreground), luminance(background))
  const darker = Math.min(luminance(foreground), luminance(background))
  return (lighter + 0.05) / (darker + 0.05)
}

function token(source: string, name: string): string {
  const at = source.indexOf(`${name}:`)
  if (at < 0) throw new Error(`missing ${name}`)
  const value = source.slice(at + name.length + 1).trim().slice(0, 7)
  if (!/^#[0-9a-fA-F]{6}$/.test(value)) throw new Error(`bad ${name}: ${value}`)
  return value
}

describe('text contrast and static governance of the design tokens', () => {
  const css = readText('../src/styles/tokens.css')
  const supporting = token(css, '--text-supporting')
  const reading = token(css, '--text-reading')
  const meta = token(css, '--text-meta')
  const primaryButton = token(css, '--button-primary-bg')
  const primaryHover = token(css, '--button-primary-bg-hover')
  const danger = token(css, '--button-danger-bg')
  const dangerHover = token(css, '--button-danger-bg-hover')
  const white = token(css, '--text-on-accent')

  it('keeps supporting, reading and meta text at 4.5:1 on every surface they are used on', () => {
    for (const surface of ['--bg-elevated', '--bg-sidebar', '--bg-app', '--bg-input']) {
      const bg = token(css, surface)
      expect(contrast(supporting, bg), `supporting on ${surface}`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(reading, bg), `reading on ${surface}`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(meta, bg), `meta on ${surface}`).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('keeps white text at 4.5:1 on primary and danger buttons, including hover', () => {
    expect(contrast(white, primaryButton)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(white, primaryHover)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(white, danger)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(white, dangerHover)).toBeGreaterThanOrEqual(4.5)
  })

  it('defines the R3.2 spacing rhythm and semantic surface tokens', () => {
    for (const name of [
      '--space-1',
      '--space-2',
      '--space-3',
      '--space-4',
      '--space-6',
      '--text-reading',
      '--text-meta',
      '--surface-attention',
      '--surface-success-soft',
      '--surface-danger-soft',
    ]) {
      expect(css, `tokens.css should define ${name}`).toContain(`${name}:`)
    }
  })

  it('blocks undefined CSS custom property references across ALL src CSS files', () => {
    const srcDir = join(import.meta.dirname, '..', 'src')
    const cssFiles = collectCssFiles(srcDir)
    expect(cssFiles.length).toBeGreaterThan(25)

    // Collect every declared custom property across tokens.css and component stylesheets (e.g. scoped local vars).
    const defined = new Set<string>(['--radix-tooltip-content-transform-origin'])
    for (const file of cssFiles) {
      const content = readFileSync(file, 'utf8')
      for (const match of content.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
        if (match[1] !== undefined) defined.add(match[1])
      }
    }

    const undefinedRefs: string[] = []
    for (const file of cssFiles) {
      const content = readFileSync(file, 'utf8')
      for (const match of content.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)\s*(?:,|\))/g)) {
        const name = match[1]
        if (name !== undefined && !defined.has(name)) {
          undefinedRefs.push(`${file}: ${name}`)
        }
      }
    }
    expect(undefinedRefs, 'all var(--...) references must resolve to a defined CSS token').toEqual([])
  })

  it('keeps dark-theme supporting, reading, meta, and button contrast at 4.5:1', () => {
    const darkStart = css.indexOf(":root[data-theme='dark']")
    expect(darkStart).toBeGreaterThan(-1)
    const darkCss = css.slice(darkStart)
    const dSupporting = token(darkCss, '--text-supporting')
    const dReading = token(darkCss, '--text-reading')
    const dMeta = token(darkCss, '--text-meta')
    const dPrimary = token(darkCss, '--button-primary-bg')
    const dPrimaryHover = token(darkCss, '--button-primary-bg-hover')
    const dDanger = token(darkCss, '--button-danger-bg')
    const dDangerHover = token(darkCss, '--button-danger-bg-hover')
    const dWhite = token(darkCss, '--text-on-accent')
    for (const surface of ['--bg-elevated', '--bg-sidebar', '--bg-app', '--bg-input']) {
      const bg = token(darkCss, surface)
      expect(contrast(dSupporting, bg), `dark supporting on ${surface}`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dReading, bg), `dark reading on ${surface}`).toBeGreaterThanOrEqual(4.5)
      expect(contrast(dMeta, bg), `dark meta on ${surface}`).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast(dWhite, dPrimary)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dWhite, dPrimaryHover)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dWhite, dDanger)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(dWhite, dDangerHover)).toBeGreaterThanOrEqual(4.5)
  })
})
