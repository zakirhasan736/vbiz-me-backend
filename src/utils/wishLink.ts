import crypto from 'node:crypto'
import config from '../configs/config'

/**
 * Public "your wish" page link: /wish/{id}.{sig}. The signature keeps the page private to people
 * who were sent the link (wish ids are not secret enough on their own).
 */
function secret(): string {
  return `${config.ACCESS_TOKEN.SECRET || 'vbiz-wish'}:wish-page`
}

function sign(id: string): string {
  return crypto.createHmac('sha256', secret()).update(id).digest('base64url').slice(0, 16)
}

export function wishToken(id: string): string {
  return `${id}.${sign(id)}`
}

/** Returns the wish id when the token is genuine, otherwise null. */
export function verifyWishToken(token: string | null | undefined): string | null {
  const value = (token || '').trim()
  const dot = value.lastIndexOf('.')
  if (dot <= 0) return null
  const id = value.slice(0, dot)
  const sig = value.slice(dot + 1)
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || sig.length !== 16) return null
  const expected = Buffer.from(sign(id))
  const given = Buffer.from(sig)
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  return id
}

export function wishPageUrl(id: string): string {
  const base = (config.FRONTEND_URL || 'https://app.vbizme.com').replace(/\/$/, '')
  return `${base}/wish/${wishToken(id)}`
}

export type WishFileKind = 'image' | 'video' | 'audio' | 'file'

export function wishFileKind(file: {
  fileName?: string | null
  resourceType?: string | null
  mimeType?: string | null
}) {
  const kind = `${file.resourceType || ''} ${file.mimeType || ''}`.toLowerCase()
  if (kind.includes('video')) return 'video' as const
  if (kind.includes('audio')) return 'audio' as const
  if (kind.includes('image')) return 'image' as const
  const name = (file.fileName || '').toLowerCase()
  if (/\.(mp4|mov|webm|m4v)$/.test(name)) return 'video' as const
  if (/\.(mp3|m4a|aac|wav|ogg|oga|opus)$/.test(name)) return 'audio' as const
  if (/\.(png|jpe?g|gif|webp|bmp|heic)$/.test(name)) return 'image' as const
  return 'file' as const
}
