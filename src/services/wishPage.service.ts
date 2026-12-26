import AppError from '../error/AppError'
import { prisma } from '../utils/prisma'
import { verifyWishToken, wishFileKind, type WishFileKind } from '../utils/wishLink'
import { cardEmailBranding } from './cardEmailBranding.service'
import crmEventService from './crmEvent.service'

export type PublicWishFile = { url: string; fileName: string; mimeType: string | null; kind: WishFileKind }

export type PublicWish = {
  type: string
  from: string
  message: string
  date: string
  time: string
  timezone: string
  files: PublicWishFile[]
  card: { name: string | null; slug: string | null; photo: string | null } | null
}

/**
 * The page a lead opens from a wish text, email or push: message + video, audio, recordings,
 * images and files. Only for wishes that were actually delivered and not cancelled.
 */
export async function getPublicWish(token: string): Promise<PublicWish> {
  const id = verifyWishToken(token)
  if (!id) throw new AppError(404, 'Wish not found')
  const event = await prisma.crmEvent.findUnique({
    where: { id },
    select: {
      type: true,
      host: true,
      description: true,
      date: true,
      time: true,
      timezone: true,
      status: true,
      reminderSentAt: true,
      attachments: true,
      profileId: true,
      profile: { select: { name: true, slug: true } },
    },
  })
  if (!event || !event.reminderSentAt || event.status === 'Cancelled') throw new AppError(404, 'Wish not found')

  if (event.profileId) {
    const opened = await prisma.eventLog.findFirst({
      where: { profileId: event.profileId, eventType: 'wish_opened', payload: { path: ['eventId'], equals: id } },
      select: { id: true },
    })
    if (!opened) {
      await prisma.eventLog.create({
        data: { profileId: event.profileId, eventType: 'wish_opened', payload: { eventId: id } },
      })
      const wish = await prisma.crmEvent.findUnique({
        where: { id },
        select: { createdById: true, type: true },
      })
      if (wish?.createdById) {
        const { notifyOwnerAccountSafe } = await import('./ownerAccountAlert.service')
        notifyOwnerAccountSafe({
          userId: wish.createdById,
          type: 'wish_opened',
          title: 'Your wish was opened',
          body: `${wish.type} was opened for the first time.`,
          url: `/crm?tab=events&event=${encodeURIComponent(id)}`,
          eventId: `wish_opened:${id}`,
        })
      }
    }
  }

  const files = crmEventService
    .parseAttachments(event.attachments)
    .filter((file) => /^https:\/\//i.test(file.url))
    .map((file) => ({
      url: file.url,
      fileName: file.fileName,
      mimeType: file.mimeType ?? null,
      kind: wishFileKind(file),
    }))
  const branding = await cardEmailBranding(event.profileId)

  return {
    type: event.type,
    from: event.profile?.name?.trim() || event.host,
    message: event.description?.trim() || '',
    date: event.date,
    time: event.time,
    timezone: event.timezone,
    files,
    card: event.profile
      ? { name: event.profile.name ?? null, slug: event.profile.slug ?? null, photo: branding?.cardImageUrl ?? null }
      : null,
  }
}

export default { getPublicWish }
