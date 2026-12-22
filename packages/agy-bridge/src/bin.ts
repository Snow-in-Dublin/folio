#!/usr/bin/env node
import { Readable, Writable } from 'node:stream'
import { ndJsonStream } from '@agentclientprotocol/sdk/experimental/v2'
import { createAgyBridge, DEFAULT_AGY_ARGS, DEFAULT_AGY_COMMAND } from './bridge.ts'
import { formatDiagnostic, redactSecrets } from './redact.ts'

interface ParsedCliArgs {
  agyPath: string
  stateDir?: string
  cwd?: string
  enableSystemPromptAppend: boolean
  args?: string[]
}

function logStderr(line: string): void {
  process.stderr.write(`${redactSecrets(line)}\n`)
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let agyPath = DEFAULT_AGY_COMMAND
  let stateDir: string | undefined
  let cwd: string | undefined
  let enableSystemPromptAppend = false
  const customArgs: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === '--') {
      customArgs.push(...argv.slice(i + 1))
      break
    }
    if (token === '--agy-path') {
      const next = argv[i + 1]
      if (next === undefined) throw new Error('Missing value for --agy-path')
      agyPath = next
      i += 1
    } else if (token === '--state-dir') {
      const next = argv[i + 1]
      if (next === undefined) throw new Error('Missing value for --state-dir')
      stateDir = next
      i += 1
    } else if (token === '--cwd') {
      const next = argv[i + 1]
      if (next === undefined) throw new Error('Missing value for --cwd')
      cwd = next
      i += 1
    } else if (token === '--arg') {
      const next = argv[i + 1]
      if (next === undefined) throw new Error('Missing value for --arg')
      customArgs.push(next)
      i += 1
    } else if (token === '--enable-system-prompt-append') {
      enableSystemPromptAppend = true
    } else {
      throw new Error(`Unknown flag: ${token}`)
    }
  }

  return {
    agyPath,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    enableSystemPromptAppend,
    ...(customArgs.length > 0 ? { args: customArgs } : {}),
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2))
  const bridge = createAgyBridge({
    command: parsed.agyPath,
    args: parsed.args ?? DEFAULT_AGY_ARGS,
    ...(parsed.stateDir !== undefined ? { stateDir: parsed.stateDir } : {}),
    ...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
    enableSystemPromptAppend: parsed.enableSystemPromptAppend,
    stderr: logStderr,
  })

  const stream = ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  )
  const connection = bridge.connect(stream)

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    await bridge.close()
  }

  const onSignal = () => {
    void shutdown().finally(() => process.exit(0))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  process.stdin.once('end', () => {
    void shutdown()
  })

  await connection.closed
  await shutdown()
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
}

main().catch((error) => {
  logStderr(`[agy-bridge] fatal: ${formatDiagnostic(error)}`)
  process.exit(1)
})
