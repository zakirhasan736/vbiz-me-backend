import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import pushService from './push.service'

/** Account alerts: security, billing, assignment. One push per owner device. */
export async function notifyOwnerAccount(input: {
  userId: string
  type: string
  title: string
  body: string
  url: string
  eventId: string
}) {
  const cards = await prisma.profile.findMany({
    where: { OR: [{ userId: input.userId }, { companyUserId: input.userId }] },
    select: { id: true },
    take: 20,
  })
  if (!cards.length) return
  pushService.notifyProfilesOnce(
    cards.map((card) => card.id),
    {
      title: input.title,
      body: input.body,
      type: input.type,
      url: input.url,
      eventId: input.eventId,
      recipient: 'owner',
    },
    { audience: 'owners', allowPrivate: true }
  )
}

export function notifyOwnerAccountSafe(input: Parameters<typeof notifyOwnerAccount>[0]) {
  void notifyOwnerAccount(input).catch((error) => logger.error('Account alert failed', { type: input.type, error }))
}
