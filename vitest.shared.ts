import { defineProject } from 'vitest/config'

/**
 * Shared vitest project config. Workspace packages resolve to their TypeScript
 * sources through the `@folio/source` export condition, so tests never need
 * a prior `pnpm build`.
 */
export function folioProject(name: string) {
  return defineProject({
    resolve: { conditions: ['@folio/source'] },
    ssr: { resolve: { conditions: ['@folio/source'] } },
    test: {
      tags: [{ name: 'r1-a', description: 'Workspace and document safety contracts' }],
      name,
      include: ['test/**/*.test.ts'],
      testTimeout: 20_000,
      hookTimeout: 20_000,
    },
  })
}
