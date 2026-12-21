import type { EmailCardBranding } from '../utils/emailBranding'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import { mediaFromProfile } from './push.service'

/**
 * Card name + photo for the email header. Same photo priority as the push notification icon, so
 * the email and the lock-screen alert show the same face / logo. Never throws: an email without
 * the card strip is better than no email.
 */
export async function cardEmailBranding(profileId?: string | null): Promise<EmailCardBranding | undefined> {
  const id = profileId?.trim()
  if (!id) return undefined
  try {
    const profile = await prisma.profile.findUnique({
      where: { id },
      select: {
        name: true,
        companyName: true,
        avatar: true,
        legacyId: true,
        settings: { select: { key: true, value: true } },
        attachments: {
          select: {
            url: true,
            docName: true,
            resourceType: true,
            mimeType: true,
            attachmentType: { select: { name: true, legacyId: true } },
          },
        },
      },
    })
    if (!profile) return undefined
    return {
      cardName: profile.name?.trim() || profile.companyName?.trim() || null,
      cardImageUrl: mediaFromProfile(profile).icon || null,
    }
  } catch (error) {
    logger.warn('Card email branding lookup failed', { profileId: id, error })
    return undefined
  }
}
