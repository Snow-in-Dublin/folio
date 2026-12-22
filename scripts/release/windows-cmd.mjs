/**
 * Windows double-click launcher (`start.cmd`).
 *
 * The file is ASCII on purpose. cmd.exe reads a batch file in the system ANSI code
 * page (CP936 on a Chinese Windows). UTF-8 Chinese in the file is shown as mojibake,
 * and a lead byte can swallow the next ASCII character, so every command stays ASCII.
 * The Chinese "Node was not found" text is printed by PowerShell from code points.
 *
 * A double-clicked window inherits Explorer's environment from logon. winget and the
 * Node installer write PATH into the registry and send WM_SETTINGCHANGE, which
 * Explorer often ignores until the next logon. The script therefore re-reads the
 * machine and user PATH, then checks the usual install directories.
 */

/** One PowerShell 5.1 statement that prints `text`. The statement itself is ASCII. */
export function psWriteHost(text) {
  const chars = [...text].map(ch => {
    const code = ch.codePointAt(0)
    if (code > 0xffff) throw new Error(`unsupported character U+${code.toString(16)}`)
    return `[char]0x${code.toString(16).toUpperCase()}`
  })
  return `Write-Host (-join @(${chars.join(',')}))`
}

/** Text shown when no Node.js executable can be found. */
export const NODE_MISSING_LINES = [
  '找不到 Node.js。',
  '请安装 Node.js 22.19+ LTS 版本，然后重新双击 start.cmd。',
  '下载地址：https://nodejs.org/',
  '也可以在 PowerShell 里执行：winget install OpenJS.NodeJS.LTS',
]

export function windowsStartCmd() {
  const say = `powershell -NoProfile -Command "${NODE_MISSING_LINES.map(psWriteHost).join('; ')}"`
  const lines = [
    '@echo off',
    'setlocal EnableExtensions',
    'set "FOLIO_CALLER_CWD=%CD%"',
    'cd /d "%~dp0"',
    'rem Explorer keeps the PATH from logon. Read the registry copy winget just wrote.',
    'set "FOLIO_MACHINE_PATH="',
    'set "FOLIO_USER_PATH="',
    'for /f "tokens=2*" %%A in (\'reg query "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment" /v Path 2^>nul ^| findstr /I /C:"REG_"\') do set "FOLIO_MACHINE_PATH=%%B"',
    'for /f "tokens=2*" %%A in (\'reg query "HKCU\\Environment" /v Path 2^>nul ^| findstr /I /C:"REG_"\') do set "FOLIO_USER_PATH=%%B"',
    'rem call set expands %SystemRoot% and %USERPROFILE% left in those registry values.',
    'if defined FOLIO_MACHINE_PATH call set "PATH=%FOLIO_MACHINE_PATH%;%PATH%"',
    'if defined FOLIO_USER_PATH call set "PATH=%FOLIO_USER_PATH%;%PATH%"',
    'set "NODE_EXE="',
    'for /f "delims=" %%P in (\'where node 2^>nul\') do (',
    '  echo %%P | findstr /I /C:"\\WindowsApps\\" >nul',
    '  if errorlevel 1 if not defined NODE_EXE set "NODE_EXE=%%P"',
    ')',
    'if not defined NODE_EXE if exist "%ProgramFiles%\\nodejs\\node.exe" set "NODE_EXE=%ProgramFiles%\\nodejs\\node.exe"',
    'if not defined NODE_EXE if exist "%ProgramFiles(x86)%\\nodejs\\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\\nodejs\\node.exe"',
    'if not defined NODE_EXE if exist "%LocalAppData%\\Programs\\nodejs\\node.exe" set "NODE_EXE=%LocalAppData%\\Programs\\nodejs\\node.exe"',
    'if not defined NODE_EXE if exist "%UserProfile%\\scoop\\apps\\nodejs\\current\\node.exe" set "NODE_EXE=%UserProfile%\\scoop\\apps\\nodejs\\current\\node.exe"',
    'if not defined NODE_EXE if exist "%UserProfile%\\scoop\\apps\\nodejs-lts\\current\\node.exe" set "NODE_EXE=%UserProfile%\\scoop\\apps\\nodejs-lts\\current\\node.exe"',
    'if not defined NODE_EXE if exist "%UserProfile%\\.volta\\bin\\node.exe" set "NODE_EXE=%UserProfile%\\.volta\\bin\\node.exe"',
    'if not defined NODE_EXE goto :nonode',
    'for %%I in ("%NODE_EXE%") do set "PATH=%%~dpI;%PATH%"',
    'chcp 65001 >nul',
    '"%NODE_EXE%" "%~dp0check-node.cjs"',
    'if errorlevel 1 goto :pauseFail',
    '"%NODE_EXE%" "%~dp0start.mjs" %*',
    'if errorlevel 1 goto :pauseFail',
    'exit /b 0',
    ':nonode',
    'echo.',
    'echo Node.js was not found.',
    'echo Install Node.js 22.19+ LTS or newer, then double-click start.cmd again.',
    'echo https://nodejs.org/',
    'echo Or in PowerShell: winget install OpenJS.NodeJS.LTS',
    'echo.',
    say,
    'echo.',
    ':pauseFail',
    'pause',
    'exit /b 1',
  ]
  return lines.join('\r\n') + '\r\n'
}
