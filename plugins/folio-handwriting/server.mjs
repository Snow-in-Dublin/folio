const ALLOWED_INK_FILE_RE = /(?:\.svg|\.overlay\.ink\.json)$/i

function assertInkPath(raw) {
  if (typeof raw !== 'string') throw new Error('手写文件路径无效')
  const rel = raw.trim()
  if (
    rel === ''
    || rel.startsWith('/')
    || rel.includes('\\')
    || rel.includes('\0')
    || rel.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new Error(`非法手写文件路径：${raw}`)
  }
  if (rel.split('/').some(seg => seg.toLowerCase() === '.folio')) {
    throw new Error('不允许访问 .folio/ 内部目录')
  }
  if (!ALLOWED_INK_FILE_RE.test(rel)) {
    throw new Error('手写插件仅允许读写 .svg 或 .overlay.ink.json 文件')
  }
  return rel
}

function isNotFoundError(err) {
  if (!err || typeof err !== 'object') return false
  return err.code === 'not_found' || err.code === 'ENOENT'
}

export function activate(ctx) {
  const disposeRead = ctx.registerCommand('ink:readText', async args => {
    const rel = assertInkPath(args?.path)
    if (!ctx.workspaceRead) throw new Error('缺少 workspace:read 权限')
    try {
      if (typeof ctx.workspaceRead.readTextWithMeta === 'function') {
        const file = await ctx.workspaceRead.readTextWithMeta(rel)
        return {
          exists: true,
          content: file.content,
          ...(args?.withMeta ? { mtimeMs: file.mtimeMs, size: file.size } : {}),
        }
      }
      const content = await ctx.workspaceRead.readText(rel)
      return { exists: true, content }
    } catch (error) {
      if (isNotFoundError(error)) {
        return args?.withMeta ? { exists: false, content: null, mtimeMs: null, size: 0 } : { exists: false, content: null }
      }
      throw error
    }
  })

  const disposeWrite = ctx.registerCommand('ink:writeText', async args => {
    const rel = assertInkPath(args?.path)
    if (typeof args?.content !== 'string') throw new Error('写入内容必须为字符串')
    if (!ctx.workspaceWrite) throw new Error('缺少 workspace:write 权限')
    const expectedMtimeMs = typeof args?.expectedMtimeMs === 'number' && Number.isFinite(args.expectedMtimeMs)
      ? args.expectedMtimeMs
      : undefined
    const createExclusive = args?.createExclusive === true
    if (typeof ctx.workspaceWrite.writeTextWithMeta === 'function') {
      const res = await ctx.workspaceWrite.writeTextWithMeta(rel, args.content, {
        ...(expectedMtimeMs === undefined ? {} : { expectedMtimeMs }),
        ...(createExclusive ? { createExclusive: true } : {}),
      })
      return {
        ok: true,
        path: rel,
        ...(args?.withMeta ? { mtimeMs: res.mtimeMs, size: res.size } : {}),
      }
    }
    await ctx.workspaceWrite.writeText(rel, args.content)
    return { ok: true, path: rel }
  })

  const disposeDelete = ctx.registerCommand('ink:deleteFile', async args => {
    const rel = assertInkPath(args?.path)
    if (!ctx.workspaceWrite) throw new Error('缺少 workspace:write 权限')
    if (!ctx.workspaceWrite.deleteFile) return { deleted: false }
    const expectedMtimeMs = typeof args?.expectedMtimeMs === 'number' && Number.isFinite(args.expectedMtimeMs)
      ? args.expectedMtimeMs
      : undefined
    const deleted = await ctx.workspaceWrite.deleteFile(
      rel,
      expectedMtimeMs === undefined ? undefined : { expectedMtimeMs },
    )
    return { deleted }
  })

  ctx.onDispose(() => {
    disposeRead()
    disposeWrite()
    disposeDelete()
  })
}
