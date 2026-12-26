import cron from 'node-cron'
import { notifyOwnerAccountSafe } from '../services/ownerAccountAlert.service'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'

let started = false

async function claimOnce(profileId: string | null, eventType: string, key: string) {
  const existing = await prisma.eventLog.findFirst({
    where: { eventType, payload: { path: ['key'], equals: key } },
    select: { id: true },
  })
  if (existing) return false
  await prisma.eventLog.create({ data: { profileId, eventType, payload: { key } } })
  return true
}

/** Daily brief at 8:00, wish reminders, and plan renewals. */
export async function runOwnerAlertJobs(now = new Date()) {
  const hour = now.getHours()
  if (hour === 8) {
    const owners = await prisma.user.findMany({
      where: { deletedAt: null, role: { in: ['VCARD_OWNER', 'CORPORATE_OWNER'] } },
      select: { id: true },
      take: 500,
    })
    const day = now.toISOString().slice(0, 10)
    for (const owner of owners) {
      if (!(await claimOnce(null, 'daily_brief', `${owner.id}:${day}`))) continue
      notifyOwnerAccountSafe({
        userId: owner.id,
        type: 'daily_brief',
        title: 'Your daily brief',
        body: 'Open vBiz Me to see today’s contacts, notes and meetings.',
        url: '/?brief=today',
        eventId: `daily_brief:${owner.id}:${day}`,
      })
    }
  }

  const soon = new Date(now.getTime() + 24 * 60 * 60 * 1000)
  const wishes = await prisma.crmEvent.findMany({
    where: { status: 'Scheduled', reminderSentAt: null, startsAt: { gt: now, lte: soon } },
    select: { id: true, profileId: true, type: true, createdById: true },
    take: 50,
  })
  for (const wish of wishes) {
    if (!wish.createdById) continue
    if (!(await claimOnce(wish.profileId, 'wish_reminder', wish.id))) continue
    notifyOwnerAccountSafe({
      userId: wish.createdById,
      type: 'wish_reminder',
      title: 'A wish goes out tomorrow',
      body: `${wish.type} is scheduled to send in the next 24 hours.`,
      url: `/crm?tab=events&event=${encodeURIComponent(wish.id)}`,
      eventId: `wish_reminder:${wish.id}`,
    })
  }

  const reminderFrom = new Date(now.getTime() + 45 * 60 * 1000)
  const reminderTo = new Date(now.getTime() + 75 * 60 * 1000)
  const upcoming = await prisma.oneOnOneMeeting.findMany({
    where: { status: { in: ['scheduled', 'rescheduled'] }, startAt: { gte: reminderFrom, lte: reminderTo } },
    select: {
      id: true,
      requestId: true,
      title: true,
      startAt: true,
      cardId: true,
      request: { select: { guestEmail: true, guestPhone: true, guestName: true, guestPushEndpointHash: true } },
    },
    take: 50,
  })
  for (const meeting of upcoming) {
    if (!(await claimOnce(meeting.cardId, 'meeting_customer_reminder', meeting.id))) continue
    const { default: exactOwnerNotifyService } = await import('../services/exactOwnerNotify.service')
    await exactOwnerNotifyService.notifyVisitorChannels({
      email: meeting.request.guestEmail,
      phone: meeting.request.guestPhone,
      title: `Reminder: ${meeting.title}`,
      body: 'Your 1-on-1 starts in about an hour.',
      pushUrl: `/1-on-1/${encodeURIComponent(meeting.requestId)}`,
      pushType: 'meeting_alert',
      allowPush: true,
      cardProfileId: meeting.cardId,
      endpointHash: meeting.request.guestPushEndpointHash,
      eventId: `meeting_customer_reminder:${meeting.id}`,
    })
  }

  for (const days of [7, 1]) {
    const from = new Date(now.getTime() + (days - 1) * 24 * 60 * 60 * 1000)
    const to = new Date(now.getTime() + days * 24 * 60 * 60 * 1000)
    const due = await prisma.subscription.findMany({
      where: {
        OR: [{ endsAt: { gte: from, lt: to } }, { trialEndsAt: { gte: from, lt: to } }],
      },
      select: { id: true, userId: true },
      take: 100,
    })
    for (const row of due) {
      if (!(await claimOnce(null, 'subscription_renewal', `${row.id}:${days}`))) continue
      notifyOwnerAccountSafe({
        userId: row.userId,
        type: 'subscription_renewal',
        title: days === 1 ? 'Your plan renews tomorrow' : 'Your plan renews in 7 days',
        body: 'Open billing to review your vBiz Me plan.',
        url: '/settings',
        eventId: `subscription_renewal:${row.id}:${days}`,
      })
    }
  }
}

export function startOwnerAlertCron() {
  if (started) return
  started = true
  cron.schedule('5 * * * *', () => {
    void runOwnerAlertJobs().catch((error) => logger.error('Owner alert cron failed', error))
  })
  logger.info('Owner alert cron scheduled')
}
