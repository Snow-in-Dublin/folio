#!/usr/bin/env node
/**
 * Post-packaging smoke test for the built Folio release archive.
 * Verifies archive integrity, SHA256SUMS.txt, clean extraction, real launcher startup,
 * HTTP 200 serving on /, occupied-port conflict reporting, and clean SIGTERM shutdown.
 *
 * Usage: node scripts/release/smoke-test.mjs [--require-zip]
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const releaseDir = path.join(root, 'release')
const args = process.argv.slice(2)
const requireZip = args.includes('--require-zip') || process.env.CI === 'true' || process.env.FOLIO_RELEASE_REQUIRE_ZIP === '1'

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = typeof pkg.version === 'string' && pkg.version !== '' && pkg.version !== '0.0.0' ? pkg.version : '0.1.0'
const archiveBase = `folio-${version}`

const tgzPath = path.join(releaseDir, `${archiveBase}.tar.gz`)
const zipPath = path.join(releaseDir, `${archiveBase}.zip`)
const sumsPath = path.join(releaseDir, 'SHA256SUMS.txt')

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function getDocument(url) {
  return new Promise((resolve, reject) => {
    const req = httpGet(
      url,
      {
        headers: {
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Site': 'none',
        },
      },
      res => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { body += chunk })
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          })
        })
      },
    )
    req.once('error', reject)
  })
}

function waitForExit(child, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode })
      return
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`process did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal })
    })
  })
}

assert.ok(existsSync(tgzPath) && statSync(tgzPath).size > 0, `missing release archive: ${tgzPath}`)
if (requireZip) {
  assert.ok(existsSync(zipPath) && statSync(zipPath).size > 0, `missing required zip archive: ${zipPath}`)
}
assert.ok(existsSync(sumsPath), `missing checksum manifest: ${sumsPath}`)

const sumLines = readFileSync(sumsPath, 'utf8')
  .split(/\r?\n/)
  .map(line => line.trim())
  .filter(Boolean)
assert.ok(sumLines.length >= (requireZip ? 2 : 1), `unexpected SHA256SUMS.txt entries: ${sumLines.length}`)

const seenChecksums = new Map()
for (const line of sumLines) {
  const match = line.match(/^([0-9a-f]{64})  (.+)$/)
  assert.ok(match, `invalid SHA256SUMS.txt line: ${line}`)
  const [, expectedDigest, filename] = match
  const target = path.join(releaseDir, filename)
  assert.ok(existsSync(target), `checksum entry points to missing file: ${filename}`)
  assert.equal(sha256File(target), expectedDigest, `SHA-256 mismatch for ${filename}`)
  seenChecksums.set(filename, expectedDigest)
}
assert.ok(seenChecksums.has(`${archiveBase}.tar.gz`), 'SHA256SUMS.txt missing .tar.gz entry')
if (requireZip) {
  assert.ok(seenChecksums.has(`${archiveBase}.zip`), 'SHA256SUMS.txt missing .zip entry')
}

const workDir = mkdtempSync(path.join(tmpdir(), 'folio-release-smoke-'))
const cfgPrimary = path.join(workDir, 'cfg-primary')
const cfgConflict = path.join(workDir, 'cfg-conflict')
let primaryChild

try {
  execFileSync('tar', ['-xzf', tgzPath, '-C', workDir], { stdio: 'inherit' })
  const extracted = path.join(workDir, 'folio')
  for (const rel of [
    'start.mjs',
    'start.sh',
    'start.cmd',
    'check-node.cjs',
    'app/dist/bin.js',
    'web/index.html',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'THIRD_PARTY_LICENSES.txt',
    'README.txt',
  ]) {
    assert.ok(existsSync(path.join(extracted, rel)), `extracted release missing ${rel}`)
  }

  const helpOut = execFileSync(process.execPath, [path.join(extracted, 'start.mjs'), '--help'], {
    cwd: extracted,
    encoding: 'utf8',
  })
  assert.match(helpOut, /default:\s*18787/, 'launcher --help should report default port 18787')

  primaryChild = spawn(process.execPath, [path.join(extracted, 'start.mjs'), '--no-open', '--port', '0'], {
    cwd: extracted,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FOLIO_CONFIG_DIR: cfgPrimary },
  })

  let stdout = ''
  let stderr = ''
  primaryChild.stdout.setEncoding('utf8')
  primaryChild.stderr.setEncoding('utf8')

  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`launcher timed out before printing URL.\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    }, 20_000)
    primaryChild.stdout.on('data', chunk => {
      stdout += chunk
      const match = stdout.match(/(http:\/\/127\.0\.0\.1:(\d+)\/)/)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    primaryChild.stderr.on('data', chunk => {
      stderr += chunk
    })
    primaryChild.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`launcher exited early (code=${code}, signal=${signal}).\nstdout:\n${stdout}\nstderr:\n${stderr}`))
    })
  })

  const res = await getDocument(url)
  assert.equal(res.status, 200, `expected HTTP 200 from ${url}, got ${res.status}`)
  assert.ok(Array.isArray(res.headers['set-cookie']) && res.headers['set-cookie'].length > 0, 'expected session Set-Cookie header on local document navigation')
  assert.match(res.body, /<html|id="root"/i, 'expected web UI HTML from release root URL')

  // Verify starting a second instance on the same occupied port fails clearly instead of falling back to port 0.
  const occupiedPort = new URL(url).port
  const conflictChild = spawn(process.execPath, [path.join(extracted, 'start.mjs'), '--no-open', '--port', occupiedPort], {
    cwd: extracted,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FOLIO_CONFIG_DIR: cfgConflict },
  })
  let conflictErr = ''
  conflictChild.stderr.setEncoding('utf8')
  conflictChild.stderr.on('data', chunk => {
    conflictErr += chunk
  })
  const conflictExit = await waitForExit(conflictChild, 15_000)
  assert.notEqual(conflictExit.code, 0, 'occupied-port launch must fail with non-zero exit code')
  assert.match(conflictErr, new RegExp(`port\\s+${occupiedPort}\\s+is already in use`, 'i'), `expected clear EADDRINUSE message, got:\n${conflictErr}`)

  primaryChild.kill('SIGTERM')
  const exit = await waitForExit(primaryChild, 10_000)
  assert.equal(exit.code, 0, `expected clean SIGTERM exit 0, got code=${exit.code} signal=${exit.signal}`)
  console.log(`release smoke test passed: ${archiveBase} (${url})`)
} finally {
  if (primaryChild && primaryChild.exitCode === null && primaryChild.signalCode === null) {
    primaryChild.kill('SIGKILL')
  }
  rmSync(workDir, { recursive: true, force: true })
}
