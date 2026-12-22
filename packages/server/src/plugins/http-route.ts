import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { PLUGIN_ID_RE } from '@folio/plugin-sdk'
import { SECURITY_HEADERS } from '../transport/static.ts'
import type { PluginManager } from './manager.ts'
import { readRealPluginEntry } from './registry.ts'

const PLUGIN_ASSET_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

const DECLARATIVE_BLOCKED_EXTS = new Set(['.js', '.mjs', '.svg'])

/**
 * Serves assets of active, user-trusted plugins behind `guard()`.
 * Strict allowlist excludes HTML; realpath confines files strictly inside the plugin directory.
 */
export async function handlePluginAsset(
  manager: PluginManager,
  res: ServerResponse,
  pathname: string,
  head: boolean,
): Promise<boolean> {
  const prefix = '/api/plugins/'
  if (!pathname.startsWith(prefix)) return false
  const rest = pathname.slice(prefix.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return false
  let pluginId: string
  let rawAsset: string
  try {
    pluginId = decodeURIComponent(rest.slice(0, slash))
    rawAsset = decodeURIComponent(rest.slice(slash + 1))
  } catch {
    return false
  }
  if (!PLUGIN_ID_RE.test(pluginId) || rawAsset.trim() === '') return false
  const segments = rawAsset.split('/')
  if (segments.some(seg => seg === '' || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0'))) {
    return false
  }
  const ext = path.extname(rawAsset).toLowerCase()
  const contentType = PLUGIN_ASSET_TYPES[ext]
  if (contentType === undefined) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'unsupported plugin asset type' }))
    return true
  }
  const target = manager.getActivePluginAssetTarget(pluginId)
  if (target === undefined) return false
  if (target.kind === 'declarative' && DECLARATIVE_BLOCKED_EXTS.has(ext)) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'declarative plugin cannot serve executable assets' }))
    return true
  }
  const realFile = await readRealPluginEntry(target.dir, rawAsset)
  if (realFile === null) return false
  const info = await stat(realFile).catch(() => undefined)
  if (info === undefined || !info.isFile()) return false
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': info.size,
    ...(ext === '.svg' ? { 'Content-Security-Policy': "default-src 'none'; sandbox" } : {}),
  })
  if (head) {
    res.end()
    return true
  }
  const stream = createReadStream(realFile)
  res.on('close', () => stream.destroy())
  stream.on('error', () => res.destroy()).pipe(res)
  return true
}
