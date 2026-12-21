import { wishFileKind } from './wishLink'

function escapeHtml(value: string): string {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  return value.replace(/[&<>"']/g, (character) => entities[character] || character)
}

type WishAttachment = { url: string; fileName: string; resourceType?: string | null; mimeType?: string | null }

/** "Video, audio and 2 photos": what the wish holds, for the text and push. */
export function wishMediaSummary(attachments: WishAttachment[]): string {
  const counts = { video: 0, audio: 0, image: 0, file: 0 }
  for (const file of attachments) counts[wishFileKind(file)] += 1
  const parts: string[] = []
  if (counts.video) parts.push(counts.video === 1 ? 'a video' : `${counts.video} videos`)
  if (counts.audio) parts.push(counts.audio === 1 ? 'audio' : `${counts.audio} audio clips`)
  if (counts.image) parts.push(counts.image === 1 ? 'a photo' : `${counts.image} photos`)
  if (counts.file) parts.push(counts.file === 1 ? 'a file' : `${counts.file} files`)
  if (!parts.length) return ''
  const list = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
  return `Includes ${list}.`
}

const WISH_BUTTON =
  'display:inline-block;padding:12px 22px;border-radius:999px;background:#be123c;color:#ffffff;font-weight:bold;text-decoration:none'
const WISH_CHIP =
  'display:inline-block;margin:4px 6px 4px 0;padding:8px 14px;border-radius:999px;border:1px solid #fecdd3;background:#ffffff;color:#be123c;font-weight:bold;text-decoration:none'

export function crmEventEmailHtml(input: {
  recipientName: string
  type: string
  host: string
  date: string
  time: string
  description?: string | null
  attachments: WishAttachment[]
  /** Wish page with players for every video, audio and recording. */
  wishUrl?: string
}) {
  const description = input.description?.trim()
  const descriptionBlock = description
    ? [
        '<p style="margin:16px 0 8px"><strong>Message</strong></p>',
        `<p style="margin:0;white-space:pre-wrap">${escapeHtml(description)}</p>`,
      ].join('')
    : ''

  const images = input.attachments.filter((file) => wishFileKind(file) === 'image')
  const others = input.attachments.filter((file) => wishFileKind(file) !== 'image')
  const wishUrl = input.wishUrl ? escapeHtml(input.wishUrl) : ''
  // Email apps cannot play video or audio, so players live on the wish page; photos show inline.
  const imageBlock = images
    .map(
      (file) =>
        `<a href="${wishUrl || escapeHtml(file.url)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(file.url)}" alt="${escapeHtml(file.fileName)}" style="display:block;width:100%;max-width:560px;height:auto;margin:12px 0 0;border-radius:12px;border:0"></a>`
    )
    .join('')
  const chipBlock = others.length
    ? [
        '<p style="margin:16px 0 4px">',
        ...others.map((file) => {
          const kind = wishFileKind(file)
          const label = kind === 'video' ? '&#9654; Watch video' : kind === 'audio' ? '&#9654; Play audio' : 'Open file'
          // Video and audio open the page with a player (works on every phone); files download.
          const href = kind === 'file' || !wishUrl ? escapeHtml(file.url) : wishUrl
          return `<a href="${href}" target="_blank" rel="noopener noreferrer" style="${WISH_CHIP}">${label}</a>`
        }),
        '</p>',
      ].join('')
    : ''
  const openBlock =
    wishUrl && input.attachments.length
      ? `<p style="margin:20px 0 4px;text-align:center"><a href="${wishUrl}" target="_blank" rel="noopener noreferrer" style="${WISH_BUTTON}">Open your ${escapeHtml(input.type)}</a></p>`
      : ''
  const fileList = others.length
    ? `<p style="margin:12px 0 0;color:#64748b;font-size:12px">${others
        .map(
          (file) =>
            `<a href="${escapeHtml(file.url)}" target="_blank" rel="noopener noreferrer" style="color:#64748b">${escapeHtml(file.fileName)}</a>`
        )
        .join(' &middot; ')}</p>`
    : ''

  return [
    '<div style="margin:0 auto;max-width:640px;font-family:Arial,sans-serif;color:#172033;line-height:1.6">',
    `<p>Hello ${escapeHtml(input.recipientName)},</p>`,
    `<p>${escapeHtml(input.host)} sent you a ${escapeHtml(input.type)} through vBiz Me.</p>`,
    '<div style="margin:20px 0;padding:16px 20px;border:1px solid #ffe4e6;border-radius:12px;background:#fff1f2">',
    `<p style="margin:0 0 8px"><strong>${escapeHtml(input.type)}</strong></p>`,
    `<p style="margin:0 0 4px">From: ${escapeHtml(input.host)}</p>`,
    `<p style="margin:0">${escapeHtml(input.date)} &middot; ${escapeHtml(input.time)}</p>`,
    descriptionBlock,
    imageBlock,
    chipBlock,
    fileList,
    openBlock,
    '</div>',
    '<p style="margin-top:24px">Regards,<br><strong>vBiz.me Team</strong></p>',
    '</div>',
  ].join('')
}
