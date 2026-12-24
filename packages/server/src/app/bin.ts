#!/usr/bin/env node
import { existsSync } from 'node:fs'
import path from 'node:path'
import { ConfigError, DEFAULT_PORT, USAGE, defaultWebRoot, parseCli } from './config.ts'
import { createWorkbenchServer } from './server.ts'
import { warmFolderPickerCache } from '../workspace/folder-picker.ts'

let chosenPort = DEFAULT_PORT

async function main(): Promise<void> {
  let parsed
  try {
    parsed = parseCli(process.argv.slice(2))
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`folio-server: ${error.message}\n\n${USAGE}`)
      process.exit(2)
    }
    throw error
  }
  if (parsed.help || parsed.config === undefined) {
    process.stdout.write(USAGE)
    return
  }

  const debug = process.env['FOLIO_DEBUG'] === '1'
  chosenPort = parsed.config.port ?? DEFAULT_PORT
  const webRoot = parsed.config.webRoot ?? defaultWebRoot()
  const server = await createWorkbenchServer(
    { ...parsed.config, webRoot },
    {
      log: message => {
        if (debug || /error|fail|crash/i.test(message)) {
          process.stderr.write(`[folio] ${message}\n`)
        }
      },
    },
  )
  const running = await server.start()
  warmFolderPickerCache()
  const webBuilt = existsSync(path.join(webRoot, 'index.html'))

  process.stdout.write(
    [
      '',
      'Folio server is running (127.0.0.1 only).',
      `  url:       ${running.url}`,
      `  workspace: ${server.unbound ? '(unbound - open on Start page)' : server.workspace.root}`,
      ...(webBuilt ? [] : [`  web UI:    ${webRoot} (not built yet: run pnpm --filter @folio/web build)`]),
      '  Press Ctrl+C to stop.',
      '',
    ].join('\n'),
  )

  let stopping = false
  const shutdown = (signal: string): void => {
    if (stopping) return
    stopping = true
    if (debug) process.stderr.write(`[folio] ${signal}, shutting down\n`)
    server.stop().then(
      () => process.exit(0),
      error => {
        process.stderr.write(`[folio] shutdown failed: ${String(error)}\n`)
        process.exit(1)
      },
    )
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

main().catch(error => {
  const code = (error as NodeJS.ErrnoException).code
  process.stderr.write(
    code === 'EADDRINUSE'
      ? `folio-server: port ${chosenPort} is already in use. Stop the process using port ${chosenPort} or pass --port <n> (or FOLIO_PORT=<n>).\n`
      : `folio-server: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exit(1)
})
