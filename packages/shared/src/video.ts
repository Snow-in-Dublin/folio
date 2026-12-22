/** Video files the workbench will open. One list, shared by the server and the pipeline. */
export const VIDEO_EXTENSIONS = [
  'mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'flv', 'ts', 'm2ts', 'mts',
  'mpg', 'mpeg', 'wmv', 'asf', 'ogv', '3gp',
] as const

const VIDEO_EXT = new Set<string>(VIDEO_EXTENSIONS.map(ext => `.${ext}`))

/** True when the path's extension is a video we accept. Comparison ignores case. */
export function isVideoPath(filePath: string): boolean {
  const base = filePath.replaceAll('\\', '/').split('/').at(-1) ?? filePath
  const dot = base.lastIndexOf('.')
  if (dot < 0) return false
  return VIDEO_EXT.has(base.slice(dot).toLowerCase())
}
