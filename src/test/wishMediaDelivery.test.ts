import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crmEventEmailHtml, wishMediaSummary } from '../utils/wishEmail'
import { verifyWishToken, wishFileKind, wishPageUrl, wishToken } from '../utils/wishLink'

const files = [
  {
    url: 'https://cdn.example.com/a.webm',
    fileName: 'wish-video-1.webm',
    resourceType: 'video',
    mimeType: 'video/webm',
  },
  {
    url: 'https://cdn.example.com/b.webm',
    fileName: 'wish-audio-1.webm',
    resourceType: 'audio',
    mimeType: 'audio/webm',
  },
  { url: 'https://cdn.example.com/c.jpg', fileName: 'cake.jpg', resourceType: 'image', mimeType: 'image/jpeg' },
  { url: 'https://cdn.example.com/d.pdf', fileName: 'card.pdf', resourceType: null, mimeType: 'application/pdf' },
]

test('wish page tokens verify and reject tampering', () => {
  const token = wishToken('cmabc123')
  assert.equal(verifyWishToken(token), 'cmabc123')
  assert.equal(verifyWishToken(token.replace('cmabc123', 'cmabc124')), null)
  assert.equal(verifyWishToken('cmabc123'), null)
  assert.equal(verifyWishToken(`${token}x`), null)
  assert.match(wishPageUrl('cmabc123'), /\/wish\/cmabc123\.[A-Za-z0-9_-]{16}$/)
})

test('file kinds: recorded audio in .webm is audio, not video', () => {
  assert.deepEqual(
    files.map((file) => wishFileKind(file)),
    ['video', 'audio', 'image', 'file']
  )
})

test('summary lists what the wish holds', () => {
  assert.equal(wishMediaSummary(files), 'Includes a video, audio, a photo and a file.')
  assert.equal(wishMediaSummary([]), '')
})

test('email shows photos inline and opens video/audio on the wish page', () => {
  const wishUrl = 'https://app.vbizme.com/wish/x.abcdefghijklmnop'
  const html = crmEventEmailHtml({
    recipientName: 'Ada',
    type: 'Birthday Wish',
    host: 'MC',
    date: '2026-12-22',
    time: '10:00 AM',
    description: 'Happy birthday!',
    attachments: files,
    wishUrl,
  })
  assert.match(html, /<img src="https:\/\/cdn\.example\.com\/c\.jpg"/)
  assert.match(html, new RegExp(`href="${wishUrl.replace(/\./g, '\\.')}"[^>]*>&#9654; Watch video`))
  assert.match(html, new RegExp(`href="${wishUrl.replace(/\./g, '\\.')}"[^>]*>&#9654; Play audio`))
  assert.match(html, /href="https:\/\/cdn\.example\.com\/d\.pdf"[^>]*>Open file/)
  assert.match(html, /Open your Birthday Wish/)
})

test('delivery sends the wish page link in text, email and push', () => {
  const source = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../services/crmReminder.service.ts'),
    'utf8'
  )
  assert.match(source, /urls: \[wishLink\]/)
  assert.match(source, /wishUrl: wishLink/)
  assert.match(source, /pushUrl: wishLink/)
  assert.match(source, /pushImage: firstImage/)
})
