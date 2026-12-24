import { mkdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { folderDialogLaunch, interpretFolderPick, pickFolder } from '../src/workspace/folder-picker.ts'
import type { CommandResult } from '../src/workspace/folder-picker.ts'
import { realTempDir } from './fs-fixtures.ts'

const env = { PATH: '/usr/bin', DISPLAY: ':0' }

describe('folderDialogLaunch', () => {
  it('asks Windows PowerShell for the modern IFileDialog folder picker with PS 5.1-safe fallback and base64 output', () => {
    const launch = folderDialogLaunch({ platform: 'win32', env: { ...env, SystemRoot: 'C:\\Windows' }, initial: 'C:\\课程\\资料' })
    expect(launch?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(launch?.args).toContain('-STA')
    expect(launch?.args).not.toContain('-WindowStyle')
    const encoded = launch?.args[launch.args.indexOf('-EncodedCommand') + 1] ?? ''
    const script = Buffer.from(encoded, 'base64').toString('utf16le')
    expect(script).toContain('IFileDialog')
    expect(script).toContain('FOS_PICKFOLDERS')
    expect(script).toContain('dialog.Show(IntPtr.Zero)')
    expect(script).toContain('FolioWinPick-')
    expect(script).toContain('FolderBrowserDialog')
    expect(script).toContain("PSObject.Properties['UseDescriptionForTitle']")
    expect(script).toContain('FOLIO_PICK_B64:')
    expect(script).not.toContain('ShowInTaskbar = $false')
    expect(script).not.toContain('[Console]::OutputEncoding')
    expect(script).not.toContain('C:\\课程\\资料')
    expect(launch?.env['FOLIO_PICK_INITIAL']).toBe('C:\\课程\\资料')
  })

  it('prefers Windows PowerShell on WSL even without DISPLAY', () => {
    const launch = folderDialogLaunch({
      platform: 'linux',
      env: { PATH: '/usr/bin', WSL_DISTRO_NAME: 'Ubuntu' },
      fileExists: p => p.endsWith('powershell.exe'),
      exists: () => false,
    })
    expect(launch?.wslWindowsPicker).toBe(true)
    expect(launch?.command).toBe('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
    expect(launch?.args).toContain('-STA')
  })

  it('uses the first Linux dialog program it can find', () => {
    expect(folderDialogLaunch({ platform: 'linux', env, exists: name => name === 'kdialog' })?.command).toBe('kdialog')
    expect(folderDialogLaunch({ platform: 'linux', env, exists: () => false })).toBeUndefined()
    expect(folderDialogLaunch({ platform: 'linux', env, initial: '/tmp/课程', exists: name => name === 'kdialog' })?.args).toContain('/tmp/课程')
  })
})

describe('interpretFolderPick', () => {
  it('decodes base64 UTF-8 paths and plain paths, and treats a closed dialog as cancelled', () => {
    const b64Win = Buffer.from('C:\\Users\\me\\课程\\笔记', 'utf8').toString('base64')
    const b64Unc = Buffer.from('\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\笔记\\', 'utf8').toString('base64')
    expect(interpretFolderPick({ code: 0, stdout: `FOLIO_PICK_B64:${b64Win}\r\n` }, 'win32')).toEqual({
      status: 'picked',
      path: 'C:\\Users\\me\\课程\\笔记',
    })
    expect(interpretFolderPick({ code: 0, stdout: `FOLIO_PICK_B64:${b64Unc}\r\n` }, 'win32')).toEqual({
      status: 'picked',
      path: '\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\笔记',
    })
    expect(interpretFolderPick({ code: 0, stdout: 'C:\\Users\\me\\课程\r\n' }, 'win32')).toEqual({ status: 'picked', path: 'C:\\Users\\me\\课程' })
    expect(interpretFolderPick({ code: 0, stdout: '/Users/me/课程/\n' }, 'darwin')).toEqual({ status: 'picked', path: '/Users/me/课程' })
    expect(interpretFolderPick({ code: 1, stdout: '' }, 'linux')).toEqual({ status: 'cancelled' })
    expect(interpretFolderPick({ code: 1, stdout: '', stderr: 'FullyQualifiedErrorId : CommandNotFoundException' }, 'win32')).toEqual({ status: 'unavailable' })
    expect(interpretFolderPick({ code: null, stdout: '', errorCode: 'ENOENT' }, 'win32')).toEqual({ status: 'unavailable' })
    expect(interpretFolderPick({ code: 127, stdout: 'zenity: error\n' }, 'linux')).toEqual({ status: 'unavailable' })
  })
})

describe('pickFolder', () => {
  it('does not open a dialog when native pick is off or the machine has no display', async () => {
    const run = (): Promise<CommandResult> => Promise.reject(new Error('dialog was started'))
    expect(await pickFolder({ platform: 'linux', env: { ...env, FOLIO_NATIVE_FOLDER_PICK: 'off' }, run })).toEqual({ status: 'unavailable' })
    expect(await pickFolder({ platform: 'linux', env: { PATH: '/usr/bin' }, exists: () => true, run })).toEqual({ status: 'unavailable' })
  })

  it('returns the chosen path and refuses a second dialog while the first is open', async () => {
    let release: (result: CommandResult) => void = () => undefined
    const pending = new Promise<CommandResult>(resolve => {
      release = resolve
    })
    const first = pickFolder({ platform: 'linux', env, exists: name => name === 'zenity', run: () => pending })
    try {
      expect(await pickFolder({ platform: 'linux', env, exists: () => true, run: () => pending })).toEqual({ status: 'busy' })
      release({ code: 0, stdout: '/tmp/课程\n' })
      expect(await first).toEqual({ status: 'picked', path: '/tmp/课程' })
    } finally {
      release({ code: 1, stdout: '' })
    }
    expect(await pickFolder({ platform: 'linux', env, exists: name => name === 'zenity', run: async () => ({ code: 1, stdout: '' }) })).toEqual({ status: 'unavailable' })
  })

  it('forwards initial path via wslpath + WSLENV and translates Windows/WSL picked paths back to Linux paths', async () => {
    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv }> = []
    const b64Picked = Buffer.from('\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\课程', 'utf8').toString('base64')
    const picked = await pickFolder({
      platform: 'linux',
      env: { PATH: '/usr/bin', WSL_DISTRO_NAME: 'Ubuntu' },
      initial: '/home/ubuntu/notes',
      fileExists: p => p.endsWith('powershell.exe') || p === '/usr/bin/wslpath',
      exists: () => false,
      run: async (command, args, runEnv) => {
        calls.push({ command, args, env: runEnv })
        if (command.endsWith('wslpath') && args[0] === '-w') {
          return { code: 0, stdout: '\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\notes\n' }
        }
        if (command.endsWith('powershell.exe')) {
          return { code: 0, stdout: `FOLIO_PICK_B64:${b64Picked}\r\n` }
        }
        if (command.endsWith('wslpath') && args[0] === '-u') {
          return { code: 0, stdout: '/home/ubuntu/课程\n' }
        }
        return { code: 1, stdout: '' }
      },
    })
    expect(picked).toEqual({ status: 'picked', path: '/home/ubuntu/课程' })
    const psCall = calls.find(c => c.command.endsWith('powershell.exe'))
    expect(psCall?.env['FOLIO_PICK_INITIAL']).toBe('\\\\wsl.localhost\\Ubuntu\\home\\ubuntu\\notes')
    expect(psCall?.env['WSLENV']).toContain('FOLIO_PICK_INITIAL')
  })

  it('falls back to /mnt/<drive> on WSL if wslpath -u fails for a drive path', async () => {
    const b64Drive = Buffer.from('D:\\Study\\笔记\\', 'utf8').toString('base64')
    const picked = await pickFolder({
      platform: 'linux',
      env: { PATH: '/usr/bin', WSL_DISTRO_NAME: 'Ubuntu' },
      fileExists: p => p.endsWith('powershell.exe') || p === '/mnt/d',
      exists: () => false,
      run: async (command) => {
        if (command.endsWith('powershell.exe')) return { code: 0, stdout: `FOLIO_PICK_B64:${b64Drive}\r\n` }
        return { code: 1, stdout: '', stderr: 'wslpath failed' }
      },
    })
    expect(picked).toEqual({ status: 'picked', path: '/mnt/d/Study/笔记' })
  })

  it.skipIf(process.platform !== 'win32')('compiles and runs the Windows PowerShell picker dry-run cleanly with a Chinese folder path', async () => {
    const base = await realTempDir('folio-pick-win-')
    const target = path.join(base, '课程资料')
    await mkdir(target, { recursive: true })
    const canonicalTarget = await realpath(target)
    try {
      const first = await pickFolder({
        platform: 'win32',
        env: { ...process.env, FOLIO_PICK_DRY_RUN: '1' },
        initial: canonicalTarget,
      })
      expect(first.status).toBe('picked')
      if (first.status === 'picked') {
        expect((await realpath(first.path)).toLowerCase()).toBe(canonicalTarget.toLowerCase())
      }
      // Second call exercises the cached DLL fast path (no csc.exe recompile).
      const second = await pickFolder({
        platform: 'win32',
        env: { ...process.env, FOLIO_PICK_DRY_RUN: '1' },
        initial: canonicalTarget,
      })
      expect(second.status).toBe('picked')
      if (second.status === 'picked') {
        expect((await realpath(second.path)).toLowerCase()).toBe(canonicalTarget.toLowerCase())
      }
    } finally {
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }, 30_000)
})
