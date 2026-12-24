#!/usr/bin/env node
/**
 * Folio release launcher. Checks Node.js and ffmpeg, starts the local server, and opens the browser.
 * Usage: node start.mjs [workspace-dir] [--port <n>] [--driver codex|agy] [--agy-path <path>] [--no-open] [--install-desktop] [--uninstall-desktop]
 */
import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { accessSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.join(here, 'app')
const webDir = path.join(here, 'web')
const FFMPEG_URL = 'https://ffmpeg.org/download.html'
const DEFAULT_PORT = '18787'

const args = process.argv.slice(2)
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(
    [
      'Usage: node start.mjs [workspace-dir] [options]',
      '',
      'Options:',
      `  --port <n>           Port to listen on (env FOLIO_PORT, default: ${DEFAULT_PORT}; 0 = random free port)`,
      '  --driver <codex|agy> AI backend driver override',
      '  --agy-path <path>    Explicit path to the agy CLI binary',
      '  --no-open            Do not automatically open the browser',
      '  --install-desktop    Install a Linux .desktop menu entry (Linux only)',
      '  --uninstall-desktop  Remove the Linux .desktop menu entry (Linux only)',
      '  -h, --help           Show this help message',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const noOpen = args.includes('--no-open')
const installDesktop = args.includes('--install-desktop')
const uninstallDesktop = args.includes('--uninstall-desktop')

function fail(message) {
  process.stderr.write(message.endsWith('\n') ? message : message + '\n')
  process.exit(1)
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (!Number.isFinite(major) || major < 22 || (major === 22 && (!Number.isFinite(minor) || minor < 19))) {
  fail(
    [
      'Node.js 22.19 or newer is required (found ' + process.version + ').',
      'Download Node.js 22.19+ LTS from https://nodejs.org/ and restart your terminal.',
    ].join('\n'),
  )
}

function hasBin(name) {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  return dirs.some(dir => suffixes.some(suffix => {
    try {
      accessSync(path.join(dir, name + suffix), fsConstants.X_OK)
      return true
    } catch {
      return false
    }
  }))
}

const missing = ['ffmpeg', 'ffprobe'].filter(name => !hasBin(name))
if (missing.length > 0) {
  process.stderr.write(
    [
      'Warning: ' + missing.join(' and ') + ' not found on PATH. Video preprocessing requires ffmpeg/ffprobe; document reading and notes still work.',
      'To enable video import and preprocessing, install ffmpeg from ' + FFMPEG_URL + ' and add it to PATH:',
      '  Windows: extract ffmpeg and add its bin/ folder (containing ffmpeg.exe) to PATH, then reopen this terminal.',
      '  macOS:   brew install ffmpeg',
      '  Linux:   install the system ffmpeg package (including ffprobe).',
      '',
    ].join('\n'),
  )
}

function desktopFile() {
  const base = process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share')
  return path.join(base, 'applications', 'folio.desktop')
}

if (installDesktop || uninstallDesktop) {
  if (process.platform !== 'linux') {
    fail('--install-desktop and --uninstall-desktop are only supported on Linux.')
  }
  const file = desktopFile()
  if (uninstallDesktop) {
    rmSync(file, { force: true })
    process.stdout.write('Removed desktop entry: ' + file + '\n')
  }
  if (installDesktop) {
    mkdirSync(path.dirname(file), { recursive: true })
    const exec = path.join(here, 'start.sh')
    const quotedExec = '"' + exec.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
    writeFileSync(
      file,
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Folio',
        'Exec=' + quotedExec,
        'Terminal=true',
        'Categories=Education;',
        '',
      ].join('\n'),
    )
    process.stdout.write('Installed desktop entry: ' + file + '\n')
    process.stdout.write('Close the terminal window to stop Folio.\n')
  }
  process.exit(0)
}

// Production launcher: never falls back to mock.
// Users choose `codex` (default, bundled ACP v2 adapter) or `agy` (user-installed CLI via bundled folio-agy-bridge).
let explicitDriver
let explicitAgyPath
let explicitPort = process.env.FOLIO_PORT && process.env.FOLIO_PORT.trim() !== ''
  ? process.env.FOLIO_PORT.trim()
  : DEFAULT_PORT
let workspace
function parsePortValue(raw) {
  if (!raw || !/^\d{1,5}$/.test(raw)) fail('Invalid --port value (expected an integer between 0 and 65535).')
  const num = Number(raw)
  if (num < 0 || num > 65535) fail('Invalid --port value (expected an integer between 0 and 65535).')
  return String(num)
}
for (let i = 0; i < args.length; i++) {
  const arg = args[i]
  if (arg === '--no-open' || arg === '--install-desktop' || arg === '--uninstall-desktop') continue
  if (arg === '--port') {
    explicitPort = parsePortValue(args[++i])
    continue
  }
  if (arg.startsWith('--port=')) {
    explicitPort = parsePortValue(arg.slice('--port='.length))
    continue
  }
  if (arg === '--driver') {
    const val = args[++i]
    if (!val || val.startsWith('-')) fail('Missing value for --driver (supported: codex or agy).')
    explicitDriver = val
    continue
  }
  if (arg.startsWith('--driver=')) {
    const val = arg.slice('--driver='.length)
    if (!val) fail('Missing value for --driver (supported: codex or agy).')
    explicitDriver = val
    continue
  }
  if (arg === '--agy-path') {
    const val = args[++i]
    if (!val || val.startsWith('-')) fail('Missing value for --agy-path.')
    explicitAgyPath = val
    continue
  }
  if (arg.startsWith('--agy-path=')) {
    const val = arg.slice('--agy-path='.length)
    if (!val) fail('Missing value for --agy-path.')
    explicitAgyPath = val
    continue
  }
  if (arg.startsWith('-')) {
    fail('Unknown option: ' + arg + ' (run with --help for usage)')
  }
  if (workspace === undefined) workspace = arg
}
if (explicitDriver !== undefined && explicitDriver !== 'codex' && explicitDriver !== 'agy') {
  fail('Invalid --driver value: ' + explicitDriver + ' (supported: codex or agy).')
}
explicitPort = parsePortValue(explicitPort)
const callerCwd = process.env.FOLIO_CALLER_CWD || process.cwd()
const resolvedWorkspace = workspace === undefined ? undefined : path.resolve(callerCwd, workspace)
// Never create a dummy default workspace folder when launched without a path.
// Pass `--launch-mode resume` so Folio reopens lastActiveId if accessible, otherwise enters the unbound Start page.
const workspaceArgs = resolvedWorkspace === undefined
  ? ['--launch-mode', 'resume']
  : ['--workspace', resolvedWorkspace, '--create-workspace']
if (resolvedWorkspace !== undefined) mkdirSync(resolvedWorkspace, { recursive: true })

const driverArgs = [
  ...(explicitDriver === undefined ? [] : ['--driver', explicitDriver]),
  ...(explicitAgyPath === undefined ? [] : ['--agy-path', explicitAgyPath]),
]

if (explicitDriver !== 'agy' && !process.env.CODEX_PATH && !hasBin('codex')) {
  process.stderr.write(
    [
      'Note: `codex` was not found on PATH. Local notes, video, and book reading still work.',
      'To use the default Codex AI backend, install the official Codex CLI (`npm install -g @openai/codex`) and run `codex login` (or set CODEX_PATH).',
      '',
    ].join('\n'),
  )
}

const serverBin = path.join(appDir, 'dist', 'bin.js')
const server = spawn(
  process.execPath,
  [
    serverBin,
    ...workspaceArgs,
    '--port', explicitPort,
    '--web-root', webDir,
    ...driverArgs,
  ],
  {
    cwd: appDir,
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    env: { ...process.env },
  },
)

let url = ''
let buffer = ''
server.stdout.setEncoding('utf8')
server.stdout.on('data', chunk => {
  buffer += chunk
  const match =
    buffer.match(/^\s*url:\s+(http:\/\/127\.0\.0\.1:\d+\/?)\s*$/m) ??
    buffer.match(/^Open in browser: (http:\/\/127\.0\.0\.1:\d+\/?)\r?\n/m)
  if (match !== null && url === '') {
    url = match[1].endsWith('/') ? match[1] : match[1] + '/'
    process.stdout.write('\nFolio is running. Open in your browser:\n  ' + url + '\n')
    process.stdout.write('Workspace: ' + (resolvedWorkspace === undefined ? 'Start page (or resume last workspace)' : resolvedWorkspace) + '\n')
    process.stdout.write('Close this window or press Ctrl+C to stop.\n\n')
    if (!noOpen) openBrowser(url)
  }
})

function openBrowser(target) {
  let command
  let commandArgs
  if (process.platform === 'win32') {
    command = 'cmd'
    commandArgs = ['/c', 'start', '', target]
  } else if (process.platform === 'darwin') {
    command = 'open'
    commandArgs = [target]
  } else if (isWsl() && hasBin('wslview')) {
    command = 'wslview'
    commandArgs = [target]
  } else if (isWsl() && hasBin('cmd.exe')) {
    command = 'cmd.exe'
    commandArgs = ['/c', 'start', '', target]
  } else if (hasBin('xdg-open')) {
    command = 'xdg-open'
    commandArgs = [target]
  } else {
    process.stdout.write('Open the URL above in your browser.\n')
    return
  }
  const child = spawn(command, commandArgs, { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => process.stdout.write('Open the URL above in your browser.\n'))
  child.unref()
}

function isWsl() {
  try {
    return readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft')
  } catch {
    return false
  }
}

function stop() {
  if (server.killed || server.exitCode !== null) return
  server.kill('SIGTERM')
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
server.on('exit', code => {
  if (url === '') fail('Folio failed to start.')
  process.exit(code ?? 0)
})
