import { test as base, expect } from '@playwright/test'
import type { Page } from '@playwright/test'
import { startServer } from './server.ts'
import type { TestServer } from './server.ts'

export { expect }
export type { TestServer }

export const WELCOME = `# 欢迎

这是一篇**测试**笔记，里面有*强调*和[链接](https://example.com)。

锚点：[12:30](folio://m/demo?t=750) 和 [第 42 页](folio://m/demo-book?page=42)。

短跳转：[0:08](folio://m/demo?t=8)。

> 引用块

- 列表项
`

export interface Fixtures {
  /** A fresh server with a temporary workspace (files from `workspaceFiles`). */
  server: TestServer
  workspaceFiles: Record<string, string>
  /** Start the mock backend with `--apply-edits`, so accepted edits really change `mock-note.md`. */
  applyEdits: boolean
  /** Launcher report handed to the server. `ready` is what shows the model form. */
  /** The mock backend lists no models. */
  emptyModels: boolean
  /** The mock backend does not advertise image prompt capability. */
  noImage: boolean
  /** The app, opened at the local root and connected. */
  app: Page
  /** Console errors and uncaught exceptions of the page, including CSP violations. */
  problems: string[]
}

export const test = base.extend<Fixtures>({
  workspaceFiles: [{ 'welcome.md': WELCOME }, { option: true }],
  applyEdits: [false, { option: true }],
  emptyModels: [false, { option: true }],
  noImage: [false, { option: true }],

  server: async ({ workspaceFiles, applyEdits, emptyModels, noImage }, use) => {
    const server = await startServer(workspaceFiles, { applyEdits, emptyModels, noImage })
    await use(server)
    await server.stop()
  },

  problems: async ({}, use) => {
    await use([])
  },

  app: async ({ page, server, problems }, use) => {
    page.on('console', message => {
      if (message.type() === 'error') problems.push(`console: ${message.text()}`)
    })
    page.on('pageerror', error => problems.push(`pageerror: ${error.message}`))
    await page.goto(server.url)
    expect(server.url).toBe(`${server.origin}/`)
    await expect(page).toHaveURL(`${server.origin}/`)
    await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
    await use(page)
  },
})

/** Opens the settings dialog from the sidebar, optionally at one of its sections. */
export async function openSettings(page: Page, section?: string) {
  const sidebar = page.getByRole('complementary', { name: '工作区侧栏' })
  // Below 800px the sidebar starts collapsed.
  if ((page.viewportSize()?.width ?? 0) < 800) await page.getByRole('button', { name: '展开侧栏' }).click()
  await sidebar.getByRole('button', { name: '设置', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  await expect(dialog).toBeVisible()
  if (section !== undefined) await dialog.getByRole('button', { name: section, exact: true }).click()
  return dialog
}
