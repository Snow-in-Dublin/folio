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

const B64_PREFIX = 'FOLIO_PICK_B64:'

/**
 * Compatible with both Windows PowerShell 5.1 (.NET Framework 4.x, C# 5.0 `csc.exe`)
 * and PowerShell 7+ (.NET 8+).
 *
 * 1. Uses the modern Windows Vista/10/11 Explorer folder picker (`IFileDialog` + `FOS_PICKFOLDERS`),
 *    which supports Quick Access, address bar, and the Windows 11 Linux/WSL sidebar.
 * 2. Falls back to `System.Windows.Forms.FolderBrowserDialog` if COM / `Add-Type` is blocked
 *    (guarding `UseDescriptionForTitle`, which only exists in .NET Core 3.0+ and throws on PS 5.1).
 * 3. Emits the picked path as pure-ASCII UTF-8 Base64 (`FOLIO_PICK_B64:...`) so Chinese paths
 *    never garble under GBK/CP936 and `[Console]::OutputEncoding` never throws on headless handles.
 */
const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$nativeReady = $false
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class FolioWinPick {
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr ProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

  public static void HideConsole() {
    IntPtr console = GetConsoleWindow();
    if (console != IntPtr.Zero) ShowWindow(console, 0);
  }

  public static void FocusWindow(IntPtr hwnd) {
    IntPtr foreground = GetForegroundWindow();
    uint foreign = GetWindowThreadProcessId(foreground, IntPtr.Zero);
    uint mine = GetCurrentThreadId();
    if (foreign != 0 && foreign != mine) AttachThreadInput(mine, foreign, true);
    SetForegroundWindow(hwnd);
    if (foreign != 0 && foreign != mine) AttachThreadInput(mine, foreign, false);
  }

  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  private class FileOpenDialogCom {}

  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IFileDialog {
    [PreserveSig] int Show(IntPtr hwndOwner);
    [PreserveSig] int SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    [PreserveSig] int SetFileTypeIndex(uint iFileType);
    [PreserveSig] int GetFileTypeIndex(out uint piFileType);
    [PreserveSig] int Advise(IntPtr pfde, out uint pdwCookie);
    [PreserveSig] int Unadvise(uint dwCookie);
    [PreserveSig] int SetOptions(uint fos);
    [PreserveSig] int GetOptions(out uint pfos);
    [PreserveSig] int SetDefaultFolder(IShellItem psi);
    [PreserveSig] int SetFolder(IShellItem psi);
    [PreserveSig] int GetFolder(out IShellItem ppsi);
    [PreserveSig] int GetCurrentSelection(out IShellItem ppsi);
    [PreserveSig] int SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    [PreserveSig] int GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
    [PreserveSig] int SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    [PreserveSig] int SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    [PreserveSig] int SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    [PreserveSig] int GetResult(out IShellItem ppsi);
    [PreserveSig] int AddPlace(IShellItem psi, uint fdap);
    [PreserveSig] int SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    [PreserveSig] int Close(int hr);
    [PreserveSig] int SetClientGuid(ref Guid guid);
    [PreserveSig] int ClearClientData();
    [PreserveSig] int SetFilter(IntPtr pFilter);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IShellItem {
    [PreserveSig] int BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    [PreserveSig] int GetParent(out IShellItem ppsi);
    [PreserveSig] int GetDisplayName(uint sigdnName, out IntPtr ppszName);
    [PreserveSig] int GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    [PreserveSig] int Compare(IShellItem psi, uint hint, out int piOrder);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  private static extern int SHCreateItemFromParsingName(
    [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
    IntPtr pbc,
    ref Guid riid,
    [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);

  private const uint FOS_NOCHANGEDIR = 0x00000008u;
  private const uint FOS_PICKFOLDERS = 0x00000020u;
  private const uint FOS_FORCEFILESYSTEM = 0x00000040u;
  private const uint SIGDN_FILESYSPATH = 0x80058000u;
  private const int ERROR_CANCELLED = unchecked((int)0x800704C7);

  private static string ReadShellPath(IShellItem item) {
    IntPtr ptr = IntPtr.Zero;
    int hr = item.GetDisplayName(SIGDN_FILESYSPATH, out ptr);
    if (hr < 0 || ptr == IntPtr.Zero) Marshal.ThrowExceptionForHR(hr < 0 ? hr : unchecked((int)0x80004005));
    try {
      return Marshal.PtrToStringUni(ptr);
    } finally {
      Marshal.FreeCoTaskMem(ptr);
    }
  }

  public static string PickFolder(IntPtr owner, string title, string initialPath, bool dryRun) {
    IFileDialog dialog = (IFileDialog)new FileOpenDialogCom();
    try {
      uint options = 0;
      int hr = dialog.GetOptions(out options);
      if (hr < 0) Marshal.ThrowExceptionForHR(hr);
      hr = dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR);
      if (hr < 0) Marshal.ThrowExceptionForHR(hr);
      if (!string.IsNullOrEmpty(title)) {
        dialog.SetTitle(title);
      }
      if (!string.IsNullOrEmpty(initialPath)) {
        Guid iid = new Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe");
        IShellItem folderItem = null;
        if (SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref iid, out folderItem) == 0 && folderItem != null) {
          try {
            dialog.SetFolder(folderItem);
          } finally {
            Marshal.ReleaseComObject(folderItem);
          }
        }
      }
      if (dryRun) {
        IShellItem current = null;
        hr = dialog.GetFolder(out current);
        if (hr < 0 || current == null) Marshal.ThrowExceptionForHR(hr < 0 ? hr : unchecked((int)0x80004005));
        try {
          return ReadShellPath(current);
        } finally {
          Marshal.ReleaseComObject(current);
        }
      }
      hr = dialog.Show(owner);
      if (hr == ERROR_CANCELLED) return null;
      if (hr < 0) Marshal.ThrowExceptionForHR(hr);
      IShellItem resultItem = null;
      hr = dialog.GetResult(out resultItem);
      if (hr < 0 || resultItem == null) Marshal.ThrowExceptionForHR(hr < 0 ? hr : unchecked((int)0x80004005));
      try {
        return ReadShellPath(resultItem);
      } finally {
        Marshal.ReleaseComObject(resultItem);
      }
    } finally {
      Marshal.ReleaseComObject(dialog);
    }
  }
}
"@
  $nativeReady = $true
} catch {
  if ($env:FOLIO_PICK_DRY_RUN -eq '1') { throw }
}

if ($nativeReady) {
  try { [FolioWinPick]::HideConsole() } catch {}
}

function Emit-PickedPath([string]$p) {
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($p))
  Write-Output ("${B64_PREFIX}" + $b64)
}

function New-FallbackDialog([string]$initial) {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = 'Choose Workspace Folder'
  $d.ShowNewFolderButton = $true
  if ($d.PSObject.Properties['UseDescriptionForTitle']) {
    $d.UseDescriptionForTitle = $true
  }
  if ($initial) { $d.SelectedPath = $initial }
  return $d
}

$start = $env:FOLIO_PICK_INITIAL
if ($start -and -not (Test-Path -LiteralPath $start -PathType Container)) { $start = '' }
$dryRun = $env:FOLIO_PICK_DRY_RUN -eq '1'

$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = 'None'
$owner.StartPosition = 'Manual'
$owner.Location = New-Object System.Drawing.Point(-32000, -32000)
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
try {
  if (-not $dryRun) {
    $owner.Show()
    $owner.Activate()
    if ($nativeReady) {
      try { [FolioWinPick]::FocusWindow($owner.Handle) } catch {}
    }
  }
  if ($dryRun) {
    $fallback = New-FallbackDialog $start
    $fallback.Dispose()
  }
  if ($nativeReady) {
    try {
      $ownerHandle = if ($dryRun) { [IntPtr]::Zero } else { $owner.Handle }
      $picked = [FolioWinPick]::PickFolder($ownerHandle, 'Choose Workspace Folder', $start, $dryRun)
      if ($picked) {
        Emit-PickedPath $picked
        exit 0
      }
      exit 1
    } catch {
      if ($dryRun) { throw }
    }
  }
  $dialog = New-FallbackDialog $start
  try {
    if ($dryRun) {
      if ($dialog.SelectedPath) { Emit-PickedPath $dialog.SelectedPath }
      exit 0
    }
    $result = $dialog.ShowDialog($owner)
    if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) {
      Emit-PickedPath $dialog.SelectedPath
      exit 0
    }
    exit 1
  } finally {
    $dialog.Dispose()
  }
} finally {
  $owner.Dispose()
}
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

function hasLinuxDisplay(env: NodeJS.ProcessEnv): boolean {
  return (env['DISPLAY'] ?? '') !== '' || (env['WAYLAND_DISPLAY'] ?? '') !== ''
}

function guiAvailable(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  if (platform === 'win32' || platform === 'darwin') return true
  if (isWsl(platform, env)) return true
  return hasLinuxDisplay(env)
}

const WSL_POWERSHELL = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'

function appendWslEnv(existing: string | undefined, entry: string): string {
  if (existing === undefined || existing.trim() === '') return entry
  const key = entry.split('/')[0] ?? entry
  const parts = existing.split(':').filter(Boolean)
  if (parts.some(p => (p.split('/')[0] ?? p) === key)) return existing
  return `${existing}:${entry}`
}

function linuxDialogLaunch(initial: string, env: NodeJS.ProcessEnv, exists: (name: string) => boolean): FolderDialogLaunch | undefined {
  if (exists('zenity')) {
    const args = ['--file-selection', '--directory', '--title=Choose Workspace Folder']
    if (initial !== '') args.push(`--filename=${initial.endsWith('/') ? initial : `${initial}/`}`)
    return { command: 'zenity', args, env }
  }
  if (exists('kdialog')) {
    const args = ['--title', 'Choose Workspace Folder', '--getexistingdirectory']
    if (initial !== '') args.push(initial)
    return { command: 'kdialog', args, env }
  }
  if (exists('yad')) {
    const args = ['--file-selection', '--directory', '--title=Choose Workspace Folder']
    if (initial !== '') args.push(`--filename=${initial.endsWith('/') ? initial : `${initial}/`}`)
    return { command: 'yad', args, env }
  }
  return undefined
}

export function folderDialogLaunch(options: {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  initial?: string
  exists?: (name: string) => boolean
  fileExists?: (filePath: string) => boolean
}): (FolderDialogLaunch & { wslWindowsPicker?: boolean }) | undefined {
  const env = { ...options.env, FOLIO_PICK_INITIAL: options.initial ?? '' }
  const exists = options.exists ?? ((name: string) => commandExists(name, options.env, options.platform))
  const fileExists = options.fileExists ?? existsSync
  if (options.platform === 'win32') {
    const root = options.env['SystemRoot'] ?? options.env['SYSTEMROOT']
    const command = root !== undefined && root !== '' ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
    return { command, args: ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)], env }
  }
  if (options.platform === 'darwin') {
    return { command: 'osascript', args: ['-e', MAC_SCRIPT], env }
  }
  // On WSL, prefer Windows native PowerShell Explorer folder picker even when DISPLAY is unset or Linux tools are absent.
  if (isWsl(options.platform, options.env)) {
    const psCmd = fileExists(WSL_POWERSHELL)
      ? WSL_POWERSHELL
      : exists('powershell.exe')
        ? 'powershell.exe'
        : exists('pwsh.exe')
          ? 'pwsh.exe'
          : undefined
    if (psCmd !== undefined) {
      return {
        command: psCmd,
        args: ['-NoProfile', '-STA', '-EncodedCommand', encodePowerShell(WINDOWS_SCRIPT)],
        env: { ...env, FOLIO_PICK_INITIAL: '' },
        wslWindowsPicker: true,
      }
    }
  }
  return linuxDialogLaunch(options.initial ?? '', env, exists)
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

function decodePickedLine(stdout: string): string {
  const lines = stdout.split(/\r?\n/).map(part => part.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? ''
    if (line.startsWith(B64_PREFIX)) {
      const raw = line.slice(B64_PREFIX.length).trim()
      if (raw !== '') {
        try {
          return Buffer.from(raw, 'base64').toString('utf8').trim()
        } catch {
          return ''
        }
      }
    }
  }
  return lines.at(-1) ?? ''
}

/**
 * Reads a dialog's stdout. A path wins. A closed dialog is `cancelled`.
 * A script error is `unavailable`, so the page can show its own folder list.
 */
export function interpretFolderPick(result: CommandResult, platform: NodeJS.Platform): FolderPick {
  if (result.errorCode === 'ENOENT' || result.errorCode === 'EACCES' || result.errorCode === 'EPERM') return { status: 'unavailable' }
  const line = decodePickedLine(result.stdout)
  if (absolutePath(line, platform)) return { status: 'picked', path: trimTrailingSeparator(line) }
  if (scriptFailed(result)) return { status: 'unavailable' }
  if (result.code === 0 || result.code === 1) return { status: 'cancelled' }
  return { status: 'unavailable' }
}

function fallbackWindowsToWslPath(winPath: string, fileExists: (filePath: string) => boolean): string | undefined {
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(winPath)
  if (match === null) return undefined
  const drive = match[1]?.toLowerCase()
  const rest = (match[2] ?? '').replaceAll('\\', '/').replace(/^\/+/, '')
  if (drive === undefined) return undefined
  const mount = `/mnt/${drive}`
  if (!fileExists(mount)) return undefined
  return rest === '' ? mount : `${mount}/${rest}`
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
  fileExists?: (filePath: string) => boolean
  run?: CommandRunner
  log?: (message: string) => void
} = {}): Promise<FolderPick> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const fileExists = options.fileExists ?? existsSync
  const exists = options.exists ?? ((name: string) => commandExists(name, env, platform))
  if (env[NATIVE_PICK_ENV] === 'off' || !guiAvailable(platform, env)) return { status: 'unavailable' }
  const launch = folderDialogLaunch({
    platform,
    env,
    ...(options.initial === undefined ? {} : { initial: options.initial }),
    exists,
    fileExists,
  })
  if (launch === undefined) return { status: 'unavailable' }
  if (busy) return { status: 'busy' }
  busy = true
  try {
    const run = options.run ?? defaultRun
    const wslPathBin = fileExists('/usr/bin/wslpath') ? '/usr/bin/wslpath' : 'wslpath'
    const launchEnv = { ...launch.env }
    if (launch.wslWindowsPicker && options.initial !== undefined && options.initial !== '') {
      if (absolutePath(options.initial, 'win32')) {
        launchEnv['FOLIO_PICK_INITIAL'] = options.initial
        launchEnv['WSLENV'] = appendWslEnv(launchEnv['WSLENV'], 'FOLIO_PICK_INITIAL')
      } else if (options.initial.startsWith('/')) {
        const winInit = await run(wslPathBin, ['-w', options.initial], env)
        const convertedInit = winInit.stdout.split(/\r?\n/).map(p => p.trim()).filter(Boolean).at(-1) ?? ''
        if (winInit.code === 0 && absolutePath(convertedInit, 'win32')) {
          launchEnv['FOLIO_PICK_INITIAL'] = convertedInit
          launchEnv['WSLENV'] = appendWslEnv(launchEnv['WSLENV'], 'FOLIO_PICK_INITIAL')
        }
      }
    }

    const started = Date.now()
    const raw = await run(launch.command, launch.args, launchEnv)
    let picked = interpretFolderPick(raw, launch.wslWindowsPicker ? 'win32' : platform)
    if (picked.status === 'picked' && launch.wslWindowsPicker) {
      const converted = await run(wslPathBin, ['-u', picked.path], env)
      const linuxPath = converted.stdout.split(/\r?\n/).map(p => p.trim()).filter(Boolean).at(-1) ?? ''
      if (converted.code === 0 && linuxPath.startsWith('/')) {
        return { status: 'picked', path: trimTrailingSeparator(linuxPath) }
      }
      const fallbackPath = fallbackWindowsToWslPath(picked.path, fileExists)
      if (fallbackPath !== undefined) {
        return { status: 'picked', path: trimTrailingSeparator(fallbackPath) }
      }
      options.log?.(`folder-picker wslpath conversion failed for "${picked.path}": ${(converted.stderr ?? '').trim()}`)
      return { status: 'unavailable' }
    }
    // A dialog the user can see cannot be closed instantly unless it failed before showing.
    // On WSL2 PowerShell, keep empty-stderr cancellations honest so active cancels never fall back.
    if (picked.status === 'cancelled' && Date.now() - started < 250 && (!launch.wslWindowsPicker || (raw.stderr ?? '').trim() !== '')) {
      picked = { status: 'unavailable' }
    }
    if (picked.status === 'unavailable' && (raw.stderr ?? '').trim() !== '') {
      options.log?.(`folder-picker unavailable (${launch.command}): ${(raw.stderr ?? '').trim().slice(0, 400)}`)
    }
    // If WSL interop to Windows PowerShell is unavailable, fall back to a Linux dialog when WSLg/X11 display is present.
    if (picked.status === 'unavailable' && launch.wslWindowsPicker && hasLinuxDisplay(env)) {
      const linuxFallback = linuxDialogLaunch(options.initial ?? '', { ...env, FOLIO_PICK_INITIAL: options.initial ?? '' }, exists)
      if (linuxFallback !== undefined) {
        const fbStart = Date.now()
        const fbRaw = await run(linuxFallback.command, linuxFallback.args, linuxFallback.env)
        const fbPicked = interpretFolderPick(fbRaw, 'linux')
        if (fbPicked.status === 'cancelled' && Date.now() - fbStart < 250) return { status: 'unavailable' }
        return fbPicked
      }
    }
    return picked
  } finally {
    busy = false
  }
}
