import { parseProbeResult } from '@folio/shared'
import type { ProbeResult } from '@folio/shared'
import { execCommand } from './exec.ts'
import type { FfprobeJson, ProbeStream } from './types.ts'

const PROBE_TIMEOUT_MS = 20_000

/** `N/A`, `0/0`, empty and non-numeric become undefined. */
export function numberOrUndefined(value: string | number | undefined | null): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  const text = value.trim()
  if (text === '' || text.toUpperCase() === 'N/A' || text === '0/0') return undefined
  const n = Number(text)
  return Number.isFinite(n) ? n : undefined
}

/** `avg_frame_rate` as a fraction. `0/0` and `N/A` are undefined. */
export function parseFrameRate(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const text = value.trim()
  if (text === '' || text.toUpperCase() === 'N/A' || text === '0/0') return undefined
  const slash = text.indexOf('/')
  if (slash < 0) return numberOrUndefined(text)
  const num = Number(text.slice(0, slash))
  const den = Number(text.slice(slash + 1))
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return undefined
  return num / den
}

function videoStream(streams: ProbeStream[]): ProbeStream | undefined {
  return streams.find(stream => stream.codec_type === 'video' && stream.codec_name !== 'mjpeg' && stream.codec_name !== 'png')
    ?? streams.find(stream => stream.codec_type === 'video')
}

/** Turns one ffprobe JSON document into the on-disk probe shape. */
export function normalizeProbe(json: FfprobeJson): ProbeResult {
  const streams = json.streams ?? []
  const video = videoStream(streams)
  const audio = streams.find(stream => stream.codec_type === 'audio')
  const formatDuration = numberOrUndefined(json.format?.duration)
  const streamDuration = video === undefined ? undefined : numberOrUndefined(video.duration)
  let durationSec = formatDuration ?? streamDuration
  let durationSource: ProbeResult['durationSource']
  if (formatDuration !== undefined) durationSource = 'format'
  else if (streamDuration !== undefined) durationSource = 'stream'
  else durationSource = 'unknown'
  if (durationSec === undefined) durationSec = undefined
  const subtitles = streams.filter(stream => stream.codec_type === 'subtitle').map(stream => ({
    index: stream.index ?? 0,
    codec: stream.codec_name ?? 'unknown',
    ...(stream.tags?.language !== undefined && stream.tags.language !== 'und' ? { language: stream.tags.language } : {}),
    ...(stream.tags?.title !== undefined ? { title: stream.tags.title } : {}),
    ...(stream.disposition?.default === 1 ? { default: true } : {}),
    ...(stream.disposition?.forced === 1 ? { forced: true } : {}),
  }))
  return parseProbeResult({
    ...(durationSec !== undefined ? { durationSec } : {}),
    durationSource,
    container: json.format?.format_name ?? 'unknown',
    ...(video !== undefined && video.codec_name !== undefined && video.width !== undefined && video.height !== undefined ? {
      video: {
        codec: video.codec_name,
        width: video.width,
        height: video.height,
        fps: parseFrameRate(video.avg_frame_rate) ?? parseFrameRate(video.r_frame_rate),
        streamIndex: video.index,
        startTimeSec: numberOrUndefined(video.start_time),
        bitrate: numberOrUndefined(video.bit_rate),
      },
    } : {}),
    ...(audio !== undefined && audio.codec_name !== undefined ? {
      audio: {
        codec: audio.codec_name,
        channels: audio.channels && audio.channels > 0 ? audio.channels : 1,
        sampleRate: numberOrUndefined(audio.sample_rate) ?? 1,
      },
    } : {}),
    subtitles,
  })
}

/** `ffprobe -v error -print_format json -show_format -show_streams`. `--` keeps a leading-dash name from being a flag. */
export async function probeFile(path: string, signal?: AbortSignal): Promise<FfprobeJson> {
  const result = await execCommand('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', '--', path,
  ], { timeoutMs: PROBE_TIMEOUT_MS, signal })
  return JSON.parse(result.stdout.toString('utf8')) as FfprobeJson
}

/**
 * When both durations are missing, count packets. Optional: a failure leaves
 * `durationSource: 'unknown'` and no `durationSec`.
 */
export async function probeDurationByPackets(path: string, fps: number | undefined, signal?: AbortSignal): Promise<number | undefined> {
  if (fps === undefined || fps <= 0) return undefined
  try {
    const result = await execCommand('ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=nb_read_packets', '-print_format', 'json', '--', path,
    ], { timeoutMs: PROBE_TIMEOUT_MS, signal })
    const json = JSON.parse(result.stdout.toString('utf8')) as { streams?: { nb_read_packets?: string }[] }
    const packets = numberOrUndefined(json.streams?.[0]?.nb_read_packets)
    if (packets === undefined || packets <= 0) return undefined
    return packets / fps
  } catch {
    return undefined
  }
}
