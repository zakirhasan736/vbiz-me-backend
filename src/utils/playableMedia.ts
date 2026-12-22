import ffmpegStatic from 'ffmpeg-static'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import logger from './logger'

/**
 * Recorded and uploaded video/audio often arrives as WebM/VP8/VP9/Opus (Chrome's recorder) or
 * other formats iPhones and many phones play silently or not at all. Every such file is converted
 * to MP4 with H.264 video and AAC sound (audio-only: AAC in .m4a), which plays with sound on iPhone,
 * Android and every desktop browser. Files that already are H.264/AAC (or MP3) are left alone.
 * Any failure keeps the original file: an upload never fails because of conversion.
 */

/** Bigger files are uploaded as they are (server CPU / request time). */
export const MAX_CONVERT_BYTES = 150 * 1024 * 1024
const CONVERT_TIMEOUT_MS = 3 * 60 * 1000

let cachedFfmpeg: string | null | undefined

export function ffmpegBinary(): string | null {
  if (cachedFfmpeg !== undefined) return cachedFfmpeg
  const candidates = [process.env.FFMPEG_PATH, typeof ffmpegStatic === 'string' ? ffmpegStatic : null, 'ffmpeg']
  for (const candidate of candidates) {
    if (!candidate) continue
    if (candidate !== 'ffmpeg' && !existsSync(candidate)) continue
    try {
      execFileSync(candidate, ['-hide_banner', '-version'], { stdio: 'ignore', timeout: 10_000 })
      cachedFfmpeg = candidate
      return candidate
    } catch {
      // try the next one
    }
  }
  cachedFfmpeg = null
  return null
}

export type MediaStreams = { container: string; video: string | null; audio: string | null }

/** Reads container and codecs from `ffmpeg -i` output. */
export function parseFfmpegStreams(stderr: string): MediaStreams {
  const container = /Input #0, ([^,\n]+)/.exec(stderr)?.[1]?.trim().toLowerCase() || ''
  const video = /Stream #\d+:\d+[^\n]*?: Video: ([a-z0-9_]+)/i.exec(stderr)?.[1]?.toLowerCase() || null
  const audio = /Stream #\d+:\d+[^\n]*?: Audio: ([a-z0-9_]+)/i.exec(stderr)?.[1]?.toLowerCase() || null
  return { container, video, audio }
}

const MP4_LIKE = /mov|mp4|m4a|3gp/

/** What to do with a file, given its streams. */
export function playablePlan(streams: MediaStreams): 'keep' | 'video' | 'audio' | 'skip' {
  const { container, video, audio } = streams
  // A cover picture inside an MP3/M4A shows up as a png/mjpeg "video" stream: that's still audio.
  const realVideo = video && !['png', 'mjpeg', 'bmp', 'gif'].includes(video) ? video : null
  if (realVideo) {
    const audioOk = !audio || audio === 'aac' || audio === 'mp3'
    return realVideo === 'h264' && audioOk && MP4_LIKE.test(container) ? 'keep' : 'video'
  }
  if (audio) {
    if (audio === 'mp3' && container.includes('mp3')) return 'keep'
    if (audio === 'aac' && MP4_LIKE.test(container)) return 'keep'
    return 'audio'
  }
  return 'skip'
}

function run(bin: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: CONVERT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, _stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ code, stderr: String(stderr || '') })
    })
  })
}

export type PlayableInput = { buffer: Buffer; mimetype: string; filename: string }
export type PlayableResult = PlayableInput & { converted: boolean }

export function isConvertibleMedia(mimetype: string, filename: string): boolean {
  const mime = (mimetype || '').toLowerCase()
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return true
  return /\.(webm|weba|mkv|mov|m4v|mp4|ogg|oga|ogv|opus|wav|flac|aac|m4a|mp3|3gp|caf)$/i.test(filename || '')
}

function renamed(filename: string, ext: string): string {
  const base = path.basename(filename || 'media').replace(/\.[^.]+$/, '') || 'media'
  return `${base}.${ext}`
}

export async function makeMediaPlayable(input: PlayableInput): Promise<PlayableResult> {
  const unchanged = { ...input, converted: false }
  if (!isConvertibleMedia(input.mimetype, input.filename)) return unchanged
  if (!input.buffer.length || input.buffer.length > MAX_CONVERT_BYTES) return unchanged
  const bin = ffmpegBinary()
  if (!bin) return unchanged

  const dir = await mkdtemp(path.join(tmpdir(), 'vbiz-media-'))
  try {
    const source = path.join(dir, 'source')
    await writeFile(source, input.buffer)
    const probe = await run(bin, ['-hide_banner', '-i', source])
    const plan = playablePlan(parseFfmpegStreams(probe.stderr))
    if (plan === 'keep' || plan === 'skip') return unchanged

    const out = path.join(dir, plan === 'video' ? 'out.mp4' : 'out.m4a')
    const args =
      plan === 'video'
        ? [
            '-hide_banner',
            '-y',
            '-i',
            source,
            '-map',
            '0:v:0',
            '-map',
            '0:a:0?',
            '-c:v',
            'libx264',
            '-preset',
            'veryfast',
            '-crf',
            '23',
            '-pix_fmt',
            'yuv420p',
            // H.264 needs even sizes; keep at most 1080p.
            '-vf',
            "scale='min(1920,iw)':-2:flags=bicubic,scale=trunc(iw/2)*2:trunc(ih/2)*2",
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-movflags',
            '+faststart',
            out,
          ]
        : ['-hide_banner', '-y', '-i', source, '-vn', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]
    const result = await run(bin, args)
    if (result.code !== 0) {
      logger.warn('media: conversion failed, keeping original', { stderr: result.stderr.slice(-400) })
      return unchanged
    }
    const buffer = await readFile(out)
    if (!buffer.length) return unchanged
    return plan === 'video'
      ? { buffer, mimetype: 'video/mp4', filename: renamed(input.filename, 'mp4'), converted: true }
      : { buffer, mimetype: 'audio/mp4', filename: renamed(input.filename, 'm4a'), converted: true }
  } catch (error) {
    logger.warn('media: conversion error, keeping original', error)
    return unchanged
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}
