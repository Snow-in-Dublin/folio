import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

/**
 * Opens the operating system's folder dialog and returns the chosen path.
 *
 * A page can call `showDirectoryPicker()`, but that handle never includes the
 * folder's path, so the local server could not open it. The dialog therefore
 * runs in this process. When the machine has no dialog, the result is
 * `unavailable` and the page keeps its own folder list.
 */

export type FolderPick =
  | { status: 'picked'; path: string }
  | { status: 'cancelled' }
  | { status: 'unavailable' }
  | { status: 'busy' }

export interface CommandResult {
  code: number | null
  stdout: string
  stderr?: string
  errorCode?: string
}

export type CommandRunner = (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => Promise<CommandResult>

export interface FolderDialogLaunch {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
}

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class WbPick {
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr ProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
}
"@
$console = [WbPick]::GetConsoleWindow()
if ($console -ne [IntPtr]::Zero) { [void][WbPick]::ShowWindow($console, 0) }
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.WindowState = 'Minimized'
$owner.Show()
$owner.Activate()
$foreground = [WbPick]::GetForegroundWindow()
$foreign = [WbPick]::GetWindowThreadProcessId($foreground, [IntPtr]::Zero)
$mine = [WbPick]::GetCurrentThreadId()
[void][WbPick]::AttachThreadInput($mine, $foreign, $true)
[void][WbPick]::SetForegroundWindow($owner.Handle)
[void][WbPick]::AttachThreadInput($mine, $foreign, $false)
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Choose Workspace Folder'
$dialog.ShowNewFolderButton = $true
$dialog.UseDescriptionForTitle = $true
$start = $env:FOLIO_PICK_INITIAL
if ($start -and (Test-Path -LiteralPath $start -PathType Container)) { $dialog.SelectedPath = $start }
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$result = $dialog.ShowDialog($owner)
$owner.Dispose()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
  [Console]::Out.WriteLine($dialog.SelectedPath)
  exit 0
}
exit 1
`

/** One argument, so the script's quotes and line breaks survive CreateProcess. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

const MAC_SCRIPT = `try
  return POSIX path of (choose folder with prompt "Choose Workspace Folder")
on error
  error number -128
end try`

/** Set to `off` where a real dialog must not open (the browser tests). */
export const NATIVE_PICK_ENV = 'FOLIO_NATIVE_FOLDER_PICK'

let busy = false

function commandExists(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const dirs = (env['PATH'] ?? '').split(path.delimiter).filter(Boolean)
  const suffixes = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const file = path.join(dir, name + suffix)
      try {
        accessSync(file, fsConstants.X_OK)
        if (statSync(file).isFile()) return true
      } catch {
        // keep looking
      }
    }
  }
  return false
}

let cachedProcVersionWsl: boolean | undefined

function isWsl(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform !== 'linux') return false
  if ((env['WSL_DISTRO_NAME'] ?? '') !== '' || (env['WSL_INTEROP'] ?? '') !== '') return true
  if (env !== process.env) return false
  if (cachedProcVersionWsl === undefined) {
    try {
      cachedProcVersionWsl = /microsoft|wsl/i.test(readFileSync('/proc/version', 'utf8'))
    } catch {
      cachedProcVersionWsl = false
    }
  }
  return cachedProcVersionWsl
}

function guiAvailable(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform === 'win32' || platform === 'darwin') return true
  if (isWsl(platform, env)) return true
  return (env['DISPLAY'] ?? '') !== '' || (env['WAYLAND_DISPLAY'] ?? '') !== ''
}

const WSL_POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'

export function folderDialogLaunch(options: {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  initial?: string
  exists?: (name: string) => boolean
}): (FolderDialogLaunch & { wslWindowsPicker?: boolean }) | undefined {
  const env = { ...options.env, FOLIO_PICK_INITIAL: options.initial ?? '' }
  const exists = options.exists ?? ((name: string) => commandExists(name, options.env, options.platform))
  if (options.platform === 'win32') {
    const root = options.env['SystemRoot'] ?? options.env['SYSTEMROOT']
    const command = root !== undefined && root !== '' ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
    return { command, args: ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)], env }
  }
  if (options.platform === 'darwin') {
    return { command: 'osascript', args: ['-e', MAC_SCRIPT], env }
  }
  // On WSL, prefer Windows native PowerShell folder picker even when DISPLAY is unset or Linux tools are absent.
  if (isWsl(options.platform, options.env)) {
    const psCmd = existsSync(WSL_POWERSHELL) ? WSL_POWERSHELL : exists('powershell.exe') ? 'powershell.exe' : undefined
    if (psCmd !== undefined) {
      return {
        command: psCmd,
        args: ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)],
        env: { ...env, FOLIO_PICK_INITIAL: '' },
        wslWindowsPicker: true,
      }
    }
  }
  const initial = options.initial ?? ''
  if (exists('zenity')) return { command: 'zenity', args: ['--file-selection', '--directory', '--title=Choose Workspace Folder'], env }
  if (exists('kdialog')) {
    const args = ['--title', 'Choose Workspace Folder', '--getexistingdirectory']
    if (initial !== '') args.push(initial)
    return { command: 'kdialog', args, env }
  }
  if (exists('yad')) return { command: 'yad', args: ['--file-selection', '--directory', '--title=Choose Workspace Folder'], env }
  return undefined
}

function absolutePath(line: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return /^[A-Za-z]:[\\/]/.test(line) || line.startsWith('\\\\')
  return line.startsWith('/')
}

function trimTrailingSeparator(line: string): string {
  if (line === '/' || /^[A-Za-z]:\\$/.test(line)) return line
  return line.replace(/[/\\]+$/, '')
}

function scriptFailed(result: CommandResult): boolean {
  if (result.errorCode !== undefined) return true
  return /FullyQualifiedErrorId|ParserError|Exception/i.test(result.stderr ?? '')
}

/**
 * Reads a dialog's stdout. A path wins. A closed dialog is `cancelled`.
 * A script error is `unavailable`, so the page can show its own folder list.
 */
export function interpretFolderPick(result: CommandResult, platform: NodeJS.Platform): FolderPick {
  if (result.errorCode === 'ENOENT' || result.errorCode === 'EACCES' || result.errorCode === 'EPERM') return { status: 'unavailable' }
  const line = result.stdout.split(/\r?\n/).map(part => part.trim()).filter(Boolean).at(-1) ?? ''
  if (absolutePath(line, platform)) return { status: 'picked', path: trimTrailingSeparator(line) }
  if (scriptFailed(result)) return { status: 'unavailable' }
  if (result.code === 0 || result.code === 1) return { status: 'cancelled' }
  return { status: 'unavailable' }
}

function defaultRun(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<CommandResult> {
  return new Promise(resolve => {
    let settled = false
    const finish = (result: CommandResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
    let stdout = ''
    let stderr = ''
    const take = (into: 'out' | 'err', chunk: string): void => {
      if (into === 'out') {
        if (stdout.length < 8192) stdout += chunk
      } else if (stderr.length < 8192) stderr += chunk
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => take('out', chunk))
    child.stderr?.on('data', (chunk: string) => take('err', chunk))
    child.once('error', error => finish({ code: null, stdout: '', stderr, errorCode: (error as NodeJS.ErrnoException).code }))
    child.once('close', code => finish({ code, stdout, stderr }))
  })
}

/** Shows one dialog. A second call while it is open returns `busy` instead of another window. */
export async function pickFolder(options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  initial?: string
  exists?: (name: string) => boolean
  run?: CommandRunner
} = {}): Promise<FolderPick> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  if (env[NATIVE_PICK_ENV] === 'off' || !guiAvailable(platform, env)) return { status: 'unavailable' }
  const launch = folderDialogLaunch({ platform, env, ...(options.initial === undefined ? {} : { initial: options.initial }), ...(options.exists === undefined ? {} : { exists: options.exists }) })
  if (launch === undefined) return { status: 'unavailable' }
  if (busy) return { status: 'busy' }
  busy = true
  try {
  const run = options.run ?? defaultRun
  const started = Date.now()
  const raw = await run(launch.command, launch.args, launch.env)
  const picked = interpretFolderPick(raw, launch.wslWindowsPicker ? 'win32' : platform)
  if (picked.status === 'picked' && launch.wslWindowsPicker) {
    const converted = await run('wslpath', ['-u', picked.path], env)
    const linuxPath = converted.stdout.split(/\r?\n/).map(p => p.trim()).filter(Boolean).at(-1) ?? ''
    if (converted.code === 0 && linuxPath.startsWith('/')) {
      return { status: 'picked', path: trimTrailingSeparator(linuxPath) }
    }
    return { status: 'unavailable' }
  }
  // A dialog the user can see cannot be closed instantly unless it failed before showing.
  // On WSL2 PowerShell, keep empty-stderr cancellations honest so active cancels never fall back.
  if (picked.status === 'cancelled' && Date.now() - started < 250 && (!launch.wslWindowsPicker || (raw.stderr ?? '').trim() !== '')) {
    return { status: 'unavailable' }
  }
  return picked
  } finally {
    busy = false
  }
}
