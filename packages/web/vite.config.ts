import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { defaultClientConditions, defineConfig } from 'vite'

const require = createRequire(import.meta.url)
const rootPkg = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../../package.json'), 'utf8')) as { version?: string }

function resolveMermaidMinJs(): string {
  const pkgJson = require.resolve('mermaid/package.json')
  return path.join(path.dirname(pkgJson), 'dist', 'mermaid.min.js')
}

function copyMermaidSandboxAsset(outDir: string) {
  return {
    name: 'folio-copy-mermaid-sandbox',
    closeBundle() {
      const src = resolveMermaidMinJs()
      if (!existsSync(src)) return
      const destDir = path.resolve(import.meta.dirname, outDir, 'sandbox')
      mkdirSync(destDir, { recursive: true })
      copyFileSync(src, path.join(destDir, 'mermaid.min.js'))
    },
  }
}

// The built app is served by @folio/server with a local browser session (see
// packages/server/src/static.ts). `vite build --watch` is the dev loop: there is no
// dev server, so the auth and Host/Origin checks of the real server stay in force.
export default defineConfig(({ mode }) => {
  const isE2e = mode === 'e2e' || process.env['FOLIO_E2E'] === '1'
  const outDir = isE2e ? 'dist-e2e' : 'dist'
  return {
    root: import.meta.dirname,
    base: '/',
    plugins: [copyMermaidSandboxAsset(outDir)],
    define: {
      __WB_E2E__: JSON.stringify(isE2e),
      __FOLIO_VERSION__: JSON.stringify(rootPkg.version ?? '0.0.0'),
    },
    // Workspace packages resolve to their TypeScript sources, like the tests do.
    resolve: { conditions: ['@folio/source', ...defaultClientConditions] },
    build: {
      // The e2e build carries a test hook (__WB_E2E__); keep it out of the dist the server serves.
      outDir,
      target: 'es2023',
      sourcemap: true,
      // CodeMirror, pdfjs, KaTeX and the Markdown renderer live in a localhost-served bundle.
      chunkSizeWarningLimit: 2400,
      rolldownOptions: {
        onLog(level, log, defaultHandler) {
          // lucide-react marks its modules "use client"; irrelevant outside React Server Components.
          if (log.code === 'MODULE_LEVEL_DIRECTIVE') return
          defaultHandler(level, log)
        },
      },
    },
  }
})
