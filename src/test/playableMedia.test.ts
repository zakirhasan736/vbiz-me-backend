import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ffmpegBinary, makeMediaPlayable, parseFfmpegStreams, playablePlan } from '../utils/playableMedia'

const chromeWebm = `Input #0, matroska,webm, from 'source':
  Stream #0:0(eng): Audio: opus, 48000 Hz, mono, fltp (default)
  Stream #0:1(eng): Video: vp8, yuv420p(progressive), 640x480, SAR 1:1 DAR 4:3, 30 fps`

test('reads container and codecs from ffmpeg output', () => {
  assert.deepEqual(parseFfmpegStreams(chromeWebm), { container: 'matroska', video: 'vp8', audio: 'opus' })
})

test('only phone-safe files are kept as they are', () => {
  assert.equal(playablePlan({ container: 'matroska', video: 'vp8', audio: 'opus' }), 'video')
  assert.equal(playablePlan({ container: 'mov', video: 'vp9', audio: 'opus' }), 'video')
  assert.equal(playablePlan({ container: 'mov', video: 'h264', audio: 'opus' }), 'video')
  assert.equal(playablePlan({ container: 'mov', video: 'h264', audio: 'aac' }), 'keep')
  assert.equal(playablePlan({ container: 'matroska', video: null, audio: 'opus' }), 'audio')
  assert.equal(playablePlan({ container: 'mov', video: null, audio: 'opus' }), 'audio')
  assert.equal(playablePlan({ container: 'wav', video: null, audio: 'pcm_s16le' }), 'audio')
  assert.equal(playablePlan({ container: 'mp3', video: 'mjpeg', audio: 'mp3' }), 'keep')
  assert.equal(playablePlan({ container: 'mov', video: null, audio: 'aac' }), 'keep')
  assert.equal(playablePlan({ container: 'png_pipe', video: null, audio: null }), 'skip')
})

test('non-media files pass through untouched', async () => {
  const buffer = Buffer.from('%PDF-1.4')
  const out = await makeMediaPlayable({ buffer, mimetype: 'application/pdf', filename: 'menu.pdf' })
  assert.equal(out.converted, false)
  assert.equal(out.buffer, buffer)
})

const bin = ffmpegBinary()
test('a Chrome-style WebM recording becomes H.264/AAC MP4 with its sound', { skip: !bin }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'playable-'))
  const src = join(dir, 'wish-video-1.webm')
  execFileSync(bin!, [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=320x240:rate=15',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440',
    '-t',
    '1',
    '-c:v',
    'libvpx',
    '-c:a',
    'libopus',
    src,
  ])
  const out = await makeMediaPlayable({
    buffer: readFileSync(src),
    mimetype: 'video/webm',
    filename: 'wish-video-1.webm',
  })
  assert.equal(out.converted, true)
  assert.equal(out.mimetype, 'video/mp4')
  assert.equal(out.filename, 'wish-video-1.mp4')
  const probe = (() => {
    try {
      execFileSync(bin!, ['-hide_banner', '-i', 'pipe:0'], { input: out.buffer, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      return String((error as { stderr?: Buffer }).stderr || '')
    }
    return ''
  })()
  const streams = parseFfmpegStreams(probe)
  assert.equal(streams.video, 'h264')
  assert.equal(streams.audio, 'aac')
})
