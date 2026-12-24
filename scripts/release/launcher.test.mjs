import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const launcherSrc = fileURLToPath(new URL('./launcher.mjs', import.meta.url))

function createStubReleaseDir(stubBinSource) {
  const dir = mkdtempSync(path.join(tmpdir(), 'folio-launcher-test-'))
  mkdirSync(path.join(dir, 'app', 'dist'), { recursive: true })
  mkdirSync(path.join(dir, 'web'), { recursive: true })
  copyFileSync(launcherSrc, path.join(dir, 'start.mjs'))
  writeFileSync(path.join(dir, 'app', 'dist', 'bin.js'), stubBinSource, 'utf8')
  return dir
}

test('launcher --help advertises default port 18787 instead of 0', () => {
  const out = execFileSync(process.execPath, [launcherSrc, '--help'], { encoding: 'utf8' })
  assert.match(out, /default:\s*18787/)
  assert.doesNotMatch(out, /default:\s*0/)
})

test('launcher rejects invalid --port and FOLIO_PORT values', () => {
  for (const args of [['--port', '70000'], ['--port=abc'], ['--port', '-1']]) {
    const res = spawnSync(process.execPath, [launcherSrc, ...args], { encoding: 'utf8' })
    assert.equal(res.status, 1)
    assert.match(res.stderr, /Invalid --port value/)
  }
  const envRes = spawnSync(process.execPath, [launcherSrc, '--no-open'], {
    encoding: 'utf8',
    env: { ...process.env, FOLIO_PORT: '99999' },
  })
  assert.equal(envRes.status, 1)
  assert.match(envRes.stderr, /Invalid --port value/)
})

test('launcher defaults to port 18787, respects FOLIO_PORT, and lets --port override', () => {
  const dir = createStubReleaseDir(`
    const portIndex = process.argv.indexOf('--port')
    const port = portIndex >= 0 ? process.argv[portIndex + 1] : ''
    process.stdout.write('  url:       http://127.0.0.1:' + port + '/\\n')
    process.exit(0)
  `)
  try {
    const cleanEnv = { ...process.env }
    delete cleanEnv.FOLIO_PORT

    const def = spawnSync(process.execPath, [path.join(dir, 'start.mjs'), '--no-open'], {
      cwd: dir,
      encoding: 'utf8',
      env: cleanEnv,
    })
    assert.equal(def.status, 0, def.stderr)
    assert.match(def.stdout, /http:\/\/127\.0\.0\.1:18787\//)

    const fromEnv = spawnSync(process.execPath, [path.join(dir, 'start.mjs'), '--no-open'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...cleanEnv, FOLIO_PORT: '19999' },
    })
    assert.equal(fromEnv.status, 0, fromEnv.stderr)
    assert.match(fromEnv.stdout, /http:\/\/127\.0\.0\.1:19999\//)

    const fromFlag = spawnSync(process.execPath, [path.join(dir, 'start.mjs'), '--no-open', '--port', '20001'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...cleanEnv, FOLIO_PORT: '19999' },
    })
    assert.equal(fromFlag.status, 0, fromFlag.stderr)
    assert.match(fromFlag.stdout, /http:\/\/127\.0\.0\.1:20001\//)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('launcher exits non-zero and preserves occupied-port error from server', () => {
  const dir = createStubReleaseDir(`
    const portIndex = process.argv.indexOf('--port')
    const port = portIndex >= 0 ? process.argv[portIndex + 1] : '18787'
    process.stderr.write('folio-server: port ' + port + ' is already in use. Stop the process using port ' + port + ' or pass --port <n> (or FOLIO_PORT=<n>).\\n')
    process.exit(1)
  `)
  try {
    const cleanEnv = { ...process.env }
    delete cleanEnv.FOLIO_PORT
    const res = spawnSync(process.execPath, [path.join(dir, 'start.mjs'), '--no-open'], {
      cwd: dir,
      encoding: 'utf8',
      env: cleanEnv,
    })
    assert.equal(res.status, 1)
    assert.match(res.stderr, /port 18787 is already in use/)
    assert.match(res.stderr, /Folio failed to start\./)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
