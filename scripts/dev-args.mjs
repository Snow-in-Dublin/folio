/**
 * Pulls `--backend <name>` out of the arguments `pnpm dev` forwards.
 * A missing flag lets the server use the configured driver (default: codex).
 * `--` separators are dropped. Only the flag and its value are removed.
 */
export function parseDevArgs(argv) {
  const rawArgs = argv.filter(arg => arg !== '--')
  const serverArgs = []
  let backendName
  let backendError
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (arg === '--backend') {
      const next = rawArgs[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        backendName = next
        i += 1
      } else {
        backendError = 'missing value for --backend: use "codex" or "agy".'
      }
      continue
    }
    if (arg.startsWith('--backend=')) {
      const value = arg.slice('--backend='.length)
      if (value !== '') backendName = value
      else backendError = 'empty value for --backend: use "codex" or "agy".'
      continue
    }
    serverArgs.push(arg)
  }
  return { backendName, backendError, serverArgs }
}
