import assert from 'node:assert/strict'
import test from 'node:test'
import { NODE_MISSING_LINES, windowsStartCmd } from './windows-cmd.mjs'

const cmd = windowsStartCmd()

test('start.cmd is ASCII and uses CRLF so cmd.exe on a Chinese Windows does not garble it', () => {
  assert.equal(cmd.replaceAll('\r\n', '').includes('\n'), false)
  for (const ch of cmd) assert.ok(ch.codePointAt(0) < 128, `non-ascii ${ch}`)
  assert.equal(cmd.endsWith('\r\n'), true)
  for (const line of cmd.split('\r\n')) assert.ok(line.length < 8000, `line is ${line.length} characters`)
})

test('start.cmd reads the registry PATH and the usual Node install directories', () => {
  assert.match(cmd, /HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment/)
  assert.match(cmd, /HKCU\\Environment/)
  assert.match(cmd, /call set "PATH=%FOLIO_MACHINE_PATH%;%PATH%"/)
  assert.match(cmd, /call set "PATH=%FOLIO_USER_PATH%;%PATH%"/)
  assert.match(cmd, /findstr \/I \/C:"\\WindowsApps\\"/)
  assert.match(cmd, /%ProgramFiles%\\nodejs\\node.exe/)
  assert.match(cmd, /%LocalAppData%\\Programs\\nodejs\\node.exe/)
  assert.match(cmd, /%ProgramFiles\(x86\)%\\nodejs\\node.exe/)
  assert.match(cmd, /chcp 65001 >nul/)
  assert.match(cmd, /"%NODE_EXE%" "%~dp0check-node\.cjs"/)
  assert.match(cmd, /"%NODE_EXE%" "%~dp0start\.mjs" %\*/)
})

test('the missing-Node message decodes to the Chinese lines', () => {
  const parts = [...cmd.matchAll(/Write-Host \(-join @\(([^)]*)\)\)/g)]
  assert.equal(parts.length, NODE_MISSING_LINES.length)
  const texts = parts.map(part => part[1].split(',').map(piece => {
    const hex = piece.match(/\[char\]0x([0-9A-F]+)/)
    assert.ok(hex, piece)
    return String.fromCodePoint(Number.parseInt(hex[1], 16))
  }).join(''))
  assert.deepEqual(texts, NODE_MISSING_LINES)
})
