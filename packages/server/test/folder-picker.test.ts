import { describe, expect, it } from 'vitest'
import { folderDialogLaunch, interpretFolderPick, pickFolder } from '../src/workspace/folder-picker.ts'
import type { CommandResult } from '../src/workspace/folder-picker.ts'

const env = { PATH: '/usr/bin', DISPLAY: ':0' }

describe('folderDialogLaunch', () => {
  it('asks Windows PowerShell for the system folder dialog and keeps the start path out of the command', () => {
    const launch = folderDialogLaunch({ platform: 'win32', env: { ...env, SystemRoot: 'C:\\Windows' }, initial: 'C:\\课程\\资料' })
    expect(launch?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(launch?.args).toContain('-STA')
    expect(launch?.args).not.toContain('-WindowStyle')
    const encoded = launch?.args[launch.args.indexOf('-EncodedCommand') + 1] ?? ''
    const script = Buffer.from(encoded, 'base64').toString('utf16le')
    expect(script).toContain('FolderBrowserDialog')
    expect(script).toContain('SetForegroundWindow')
    expect(script).not.toContain('C:\\课程\\资料')
    expect(launch?.env['FOLIO_PICK_INITIAL']).toBe('C:\\课程\\资料')
  })

  it('uses the first Linux dialog program it can find', () => {
    expect(folderDialogLaunch({ platform: 'linux', env, exists: name => name === 'kdialog' })?.command).toBe('kdialog')
    expect(folderDialogLaunch({ platform: 'linux', env, exists: () => false })).toBeUndefined()
    expect(folderDialogLaunch({ platform: 'linux', env, initial: '/tmp/课程', exists: name => name === 'kdialog' })?.args).toContain('/tmp/课程')
  })
})

describe('interpretFolderPick', () => {
  it('reads an absolute path and treats a closed dialog as cancelled', () => {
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
})
