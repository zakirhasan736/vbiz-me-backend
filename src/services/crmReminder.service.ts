import type { Prisma } from '../../generated/prisma/client'
import config from '../configs/config'
import authUtils from '../utils/auth.utils'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import { collectProfileNotificationEmails } from '../utils/profileNotificationEmails'
import { buildOwnerItemPath } from '../utils/pushOwnerDeepLink'
import { noteOwnerPush, scheduleOwnerPush, wishLeadPush, wishOwnerDeliveredPush } from '../utils/pushRecipientCopy'
import { crmEventEmailHtml, wishMediaSummary } from '../utils/wishEmail'
import { wishFileKind, wishPageUrl } from '../utils/wishLink'
import announcementService from './announcement.service'
import crmEventService from './crmEvent.service'
import exactOwnerNotifyService from './exactOwnerNotify.service'
import pushService from './push.service'

type SystemActor = {
  id: string
  role: string
  name?: string | null
  email?: string | null
}

async function systemActor(): Promise<SystemActor> {
  const admin = await prisma.user.findFirst({
    where: { role: { in: ['SUPER_ADMIN', 'ADMIN'] }, deletedAt: null },
    select: { id: true, role: true, name: true, email: true },
    orderBy: { createdAt: 'asc' },
  })
  if (admin) {
    return {
      id: admin.id,
      role: admin.role === 'SUPER_ADMIN' ? 'super-admin' : 'admin',
      name: admin.name,
      email: admin.email || 'system@vbizme.com',
    }
  }
  return { id: 'system', role: 'super-admin', name: 'System', email: 'system@vbizme.com' }
}

async function notifyEmails(
  emails: string[],
  title: string,
  body: string,
  meta: Record<string, string>,
  options?: { sendPush?: boolean }
) {
  const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]
  if (!unique.length) return
  const actor = await systemActor()
  // Default: inbox for internal recipients. Browser push only when explicitly allowed
  // (card owner / sender). Never public-saver push for wish / schedule / event.
  const allowPush = options?.sendPush === true
  try {
    await announcementService.create(
      { id: actor.id, email: actor.email || 'system@vbizme.com', name: actor.name },
      {
        type: 'info',
        kind: 'announcement',
        title,
        body,
        status: 'active',
        targetType: 'specific',
        targetEmails: unique,
        meta: {
          ...meta,
          category: 'event',
          channel: 'inbox',
          onlyBackoffice: '1',
          showPublic: '0',
          sendPush: allowPush ? '1' : '0',
        },
      }
    )
  } catch (error) {
    logger.error('CRM reminder announcement failed', error)
  }
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;',
  }
  return value.replace(/[&<>"']/g, (character) => entities[character] || character)
}

function truncateForPush(value: string, max = 140): string {
  const trimmed = value.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Keep every media URL in the SMS. Shorten the wish text before any link is cut off. */
function fitWishSms(input: { topic: string; cardName: string; detail: string; urls: string[] }) {
  const cardName = input.cardName.replace(/\s+/g, ' ').trim() || 'vBiz card'
  const urls = input.urls.map((url) => url.trim()).filter((url) => /^https?:\/\//i.test(url))
  const linkBlock = urls.join('\n')
  let detail = input.detail.replace(/\s+/g, ' ').trim()
  const wrap = (text: string) =>
    `vBiz Me LLC\n${input.topic}: ${text}\nCard: ${cardName}\n${linkBlock}\nReply STOP to unsubscribe.`
  while (detail.length > 24 && wrap(detail).length > 320) {
    const next = `${detail.slice(0, Math.max(24, detail.length - 16)).trimEnd()}…`
    if (next.length >= detail.length) {
      detail = detail.slice(0, 24)
      break
    }
    detail = next
  }
  return { detail, cardUrl: linkBlock }
}

/** Push endpoint hash saved with the contact (set when that browser allowed notifications). */
export function wishLeadEndpointHash(meta: unknown): string | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  const value = (meta as Record<string, unknown>).pushEndpointHash
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null
}

async function resolveProfileEmails(profileId: string | null | undefined): Promise<{
  emails: string[]
  displayName: string | null
  ownerUserId: string | null
}> {
  if (!profileId) return { emails: [], displayName: null, ownerUserId: null }
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: {
      name: true,
      email: true,
      userId: true,
      companyUserId: true,
      user: { select: { email: true, name: true } },
      companyUser: { select: { email: true } },
    },
  })
  if (!profile) return { emails: [], displayName: null, ownerUserId: null }
  const emails = collectProfileNotificationEmails({
    profileEmail: profile.email,
    userEmail: profile.user?.email,
    companyUserEmail: profile.companyUser?.email,
  })
  return {
    emails,
    displayName: profile.user?.name?.trim() || profile.name?.trim() || null,
    ownerUserId: profile.userId || profile.companyUserId || null,
  }
}

function parseGroupProfileIds(value: unknown): string[] {
  if (!value) return []
  if (Array.isArray(value)) return value.map(String).filter(Boolean)
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : []
    } catch {
      return []
    }
  }
  return []
}

async function processWorkNoteReminders(leadMinutes: number) {
  const now = new Date()
  const windowEnd = new Date(now.getTime() + leadMinutes * 60 * 1000)

  const notes = await prisma.workNote.findMany({
    where: {
      status: { not: 'complete' },
      reminderSentAt: null,
      OR: [{ remindAt: { lte: now } }, { dueAt: { lte: windowEnd } }],
    },
    take: 80,
    include: {
      assignee: { select: { id: true, email: true } },
      createdBy: { select: { id: true, email: true } },
      profile: {
        select: {
          id: true,
          email: true,
          userId: true,
          user: { select: { email: true } },
        },
      },
    },
  })

  for (const note of notes) {
    const overdue = Boolean(note.dueAt && note.dueAt.getTime() < now.getTime())
    const dueLabel = note.dueAt ? note.dueAt.toLocaleString() : 'soon'
    const title = overdue ? `Overdue note: ${note.title}` : `Note reminder: ${note.title}`
    const body = overdue
      ? `"${note.title}" was due ${dueLabel}. Open CRM Notes to update it.`
      : `"${note.title}" is due ${dueLabel}. Open CRM Notes to continue.`

    // Exact people only — separate inbox rows so corporate siblings never share one blast.
    const recipients: Array<{ email: string; userId?: string; profileId?: string }> = []
    if (note.assignee?.email) {
      recipients.push({ email: note.assignee.email, userId: note.assignee.id })
    }
    if (note.createdBy.email && note.createdBy.id !== note.assignee?.id) {
      recipients.push({ email: note.createdBy.email, userId: note.createdBy.id })
    }
    if (note.profile?.userId && note.profile.user?.email) {
      if (!recipients.some((r) => r.userId === note.profile!.userId)) {
        recipients.push({
          email: note.profile.user.email,
          userId: note.profile.userId,
          profileId: note.profile.id,
        })
      }
    }

    for (const recipient of recipients) {
      await notifyEmails([recipient.email], title, body, {
        workNoteId: note.id,
        href: buildOwnerItemPath('work_note', note.id),
        ...(recipient.userId ? { userId: recipient.userId } : {}),
        ...(recipient.profileId || note.profileId ? { profileId: recipient.profileId || note.profileId || '' } : {}),
      })
    }

    if (note.profileId) {
      // Owner devices only — never content preference / saver fan-out (event_updates).
      const notePush = noteOwnerPush({
        title: note.title,
        preview: body,
        overdue,
      })
      pushService.notifyProfileUpdate(
        note.profileId,
        {
          title: notePush.title,
          body: notePush.body,
          type: 'meeting_alert',
          url: buildOwnerItemPath('work_note', note.id),
          crmOnly: true,
        },
        { audience: 'owners', allowPrivate: true }
      )
    }

    await prisma.workNote.update({
      where: { id: note.id },
      data: { reminderSentAt: now },
    })
  }
}

function meetingReminderEmailHtml(input: {
  recipientName: string
  type: string
  host: string
  date: string
  time: string
  notes?: string | null
  meetLink?: string | null
}) {
  const meetBlock = input.meetLink
    ? `<p style="margin:16px 0"><a href="${escapeHtml(input.meetLink)}" style="display:inline-block;padding:12px 20px;background:#0f766e;color:#fff;text-decoration:none;border-radius:8px;font-weight:600">Join meeting</a></p>`
    : ''
  const notesBlock = input.notes?.trim()
    ? `<p style="margin:12px 0 0;white-space:pre-wrap">${escapeHtml(input.notes.trim())}</p>`
    : ''

  return [
    '<div style="margin:0 auto;max-width:640px;font-family:Arial,sans-serif;color:#172033;line-height:1.6">',
    `<p>Hello ${escapeHtml(input.recipientName)},</p>`,
    '<p>Your scheduled session is starting now.</p>',
    '<div style="margin:20px 0;padding:16px 20px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc">',
    `<p style="margin:0 0 8px"><strong>${escapeHtml(input.type)}</strong></p>`,
    `<p style="margin:0 0 4px">With: ${escapeHtml(input.host)}</p>`,
    `<p style="margin:0 0 4px">Date: ${escapeHtml(input.date)}</p>`,
    `<p style="margin:0">Time: ${escapeHtml(input.time)}</p>`,
    notesBlock,
    '</div>',
    meetBlock,
    '<p style="margin-top:24px">Regards,<br><strong>vBiz.me Team</strong></p>',
    '</div>',
  ].join('')
}

const MEETING_CATCHUP_DAYS = 7

async function processMeetingReminders() {
  const now = new Date()
  const catchupFloor = new Date(now.getTime() - MEETING_CATCHUP_DAYS * 24 * 60 * 60 * 1000)

  const meetings = await prisma.meeting.findMany({
    where: {
      status: 'Scheduled',
      reminderSentAt: null,
      startsAt: { gte: catchupFloor, lte: now },
    },
    take: 50,
    include: {
      createdBy: { select: { id: true, email: true, name: true } },
      guestUserData: { select: { email: true, fullName: true } },
    },
  })

  for (const meeting of meetings) {
    const emails = new Set<string>()
    let displayName = meeting.host

    const guestEmail = meeting.guestUserData?.email?.trim().toLowerCase()
    if (guestEmail) emails.add(guestEmail)
    if (meeting.guestUserData?.fullName?.trim()) {
      displayName = meeting.guestUserData.fullName.trim()
    }

    if (meeting.scope === 'group') {
      const ids = parseGroupProfileIds(meeting.groupProfileIds)
      for (const profileId of ids) {
        const resolved = await resolveProfileEmails(profileId)
        for (const email of resolved.emails) emails.add(email)
        if (!meeting.guestUserData?.fullName && resolved.displayName) displayName = resolved.displayName
      }
    } else if (meeting.profileId) {
      const resolved = await resolveProfileEmails(meeting.profileId)
      for (const email of resolved.emails) emails.add(email)
      if (!meeting.guestUserData?.fullName && resolved.displayName) displayName = resolved.displayName
    }

    const recipientList = [...emails]
    const joinHint = meeting.meetLink ? ` Join: ${meeting.meetLink}` : ''
    const receiverBody = `${meeting.type} with ${meeting.host} starts at ${meeting.date} ${meeting.time}.${joinHint}`

    await notifyEmails(recipientList, `Upcoming: ${meeting.type}`, receiverBody, {
      meetingId: meeting.id,
      href: buildOwnerItemPath('meeting', meeting.id),
    })

    if (config.ZOHO_EMAIL_USER && config.ZOHO_EMAIL_PASSWORD) {
      const html = meetingReminderEmailHtml({
        recipientName: displayName || 'there',
        type: meeting.type,
        host: meeting.host,
        date: meeting.date,
        time: meeting.time,
        notes: meeting.notes,
        meetLink: meeting.meetLink,
      })
      const subject = `Session starting: ${meeting.type} — ${meeting.date} ${meeting.time}`
      for (const email of recipientList) {
        void authUtils
          .sendEmail({
            receiverMail: email,
            subject,
            html,
          })
          .catch((error) => logger.error('Meeting reminder email failed', { error, email, meetingId: meeting.id }))
      }
    }

    const schedulePush = scheduleOwnerPush({
      type: meeting.type,
      host: meeting.host,
      date: meeting.date,
      time: meeting.time,
      meetLink: meeting.meetLink,
      phase: 'starting',
    })
    const pushPayload = {
      title: schedulePush.title,
      body: schedulePush.body,
      type: 'meeting_alert' as const,
      url: buildOwnerItemPath('meeting', meeting.id),
    }

    // Once per device across all cards of the meeting.
    pushService.notifyProfilesOnce(
      meeting.scope === 'group' ? parseGroupProfileIds(meeting.groupProfileIds) : [meeting.profileId || ''],
      pushPayload,
      { audience: 'owners', allowPrivate: true }
    )

    const senderEmail = meeting.createdBy?.email?.trim().toLowerCase()
    if (senderEmail && meeting.createdBy) {
      await notifyEmails(
        [senderEmail],
        `Your session is starting: ${meeting.type}`,
        `Your ${meeting.type} with ${meeting.host} starts at ${meeting.date} ${meeting.time}.${joinHint}`,
        {
          meetingId: meeting.id,
          href: buildOwnerItemPath('meeting', meeting.id),
          userId: meeting.createdBy.id,
        }
      )
    }

    await prisma.meeting.update({
      where: { id: meeting.id },
      data: { reminderSentAt: now },
    })
  }
}

const crmEventDeliveryInclude = {
  createdBy: { select: { id: true, email: true, name: true } },
  guestUserData: { select: { email: true, fullName: true, phone: true } },
} as const

type CrmEventForDelivery = Prisma.CrmEventGetPayload<{ include: typeof crmEventDeliveryInclude }>

/**
 * Atomically take a due wish for delivery: only one caller (exact timer, sweep or the
 * 5-minute safety cron) can win, so a wish is never sent twice.
 */
export async function claimCrmEventDelivery(id: string, now: Date = new Date()): Promise<boolean> {
  const claimed = await prisma.crmEvent.updateMany({
    where: { id, status: 'Scheduled', reminderSentAt: null, startsAt: { lte: now } },
    data: { reminderSentAt: now },
  })
  return claimed.count === 1
}

/** Send one wish to its leads (email + SMS + their own devices) and confirm the card owner. */
export async function deliverCrmEvent(event: CrmEventForDelivery): Promise<void> {
  const attachments = crmEventService.parseAttachments(event.attachments)
  const description = event.description?.trim() || ''
  const tz = event.timezone || 'America/New_York'

  const ownerProfileIds: string[] = []
  if (event.scope === 'group') {
    for (const profileId of parseGroupProfileIds(event.groupProfileIds)) ownerProfileIds.push(profileId)
  }
  if (event.profileId && !ownerProfileIds.includes(event.profileId)) ownerProfileIds.push(event.profileId)

  const leadIds = (() => {
    const raw = (event as { recipientLeadIds?: unknown }).recipientLeadIds
    if (Array.isArray(raw)) return raw.map((id) => String(id || '').trim()).filter(Boolean)
    if (event.guestUserDataId) return [event.guestUserDataId]
    return []
  })()

  const leads = leadIds.length
    ? await prisma.guestUserData.findMany({
        where: { id: { in: leadIds } },
        select: { id: true, email: true, fullName: true, phone: true, profileId: true, meta: true },
      })
    : event.guestUserData
      ? [
          {
            id: event.guestUserDataId || '',
            email: event.guestUserData.email,
            fullName: event.guestUserData.fullName,
            // Single-lead wish: use the lead's phone so they get the SMS too (was always null).
            phone: event.guestUserData.phone,
            profileId: event.profileId,
          },
        ]
      : []

  const attachmentSummary = attachments.length
    ? ` Includes ${attachments.length} attachment${attachments.length === 1 ? '' : 's'}.`
    : ''
  const messageSummary = description ? ` ${truncateForPush(description, 180)}` : ''
  const ownerWishPush = wishOwnerDeliveredPush({
    type: event.type,
    leadCount: leads.length || 1,
    date: event.date,
    time: event.time,
    timezone: tz,
    description,
  })
  const confirmBody = `${ownerWishPush.body}${attachmentSummary}`

  // Leads get one link to their wish page, which plays every video, audio and recording and shows
  // photos and files. Raw storage links were long (cut off in texts), filtered by carriers, and
  // recorded .webm files would not open on many phones.
  const wishLink = wishPageUrl(event.id)
  const mediaSummary = wishMediaSummary(attachments)
  const firstImage =
    attachments.find((file) => wishFileKind(file) === 'image' && /^https:\/\//i.test(file.url))?.url || undefined
  const wishCard = event.profileId
    ? await prisma.profile.findUnique({ where: { id: event.profileId }, select: { slug: true, name: true } })
    : null

  // One wish push per device, even when two leads were saved from the same phone.
  const leadPushSeen = new Set<string>()
  for (const lead of leads) {
    const email = lead.email?.trim().toLowerCase() || ''
    const name = lead.fullName?.trim() || event.recipientName?.trim() || 'there'
    if (!email && !lead.phone) continue
    const leadPush = wishLeadPush({
      type: event.type,
      host: event.host,
      recipientName: name === 'there' ? null : name,
      date: event.date,
      time: event.time,
      description,
    })
    const html = crmEventEmailHtml({
      recipientName: name,
      type: event.type,
      host: event.host,
      date: event.date,
      time: event.time,
      description,
      attachments,
      wishUrl: wishLink,
    })
    const wishSms = fitWishSms({
      topic: 'Wish',
      cardName: wishCard?.name || event.host || 'vBiz card',
      // What's inside goes first so it survives shortening.
      detail: [mediaSummary, description || leadPush.body].filter(Boolean).join(' '),
      urls: [wishLink],
    })
    void exactOwnerNotifyService
      .notifyVisitorChannels({
        email: email || null,
        phone: lead.phone,
        title: leadPush.title,
        // Link goes in the push URL, not the text (a link in the body helps trip Chrome's spam check).
        body: mediaSummary ? `${leadPush.body} ${mediaSummary}`.trim() : leadPush.body,
        pushUrl: wishLink,
        pushImage: firstImage,
        emailHtml: html,
        smsTopic: 'Wish',
        smsDetail: wishSms.detail,
        cardName: wishCard?.name || event.host || 'vBiz card',
        cardProfileId: event.profileId,
        cardUrl: wishSms.cardUrl,
        pushType: 'meeting_alert',
        allowPush: true,
        endpointHash: wishLeadEndpointHash((lead as { meta?: unknown }).meta),
        eventId: `wish:${event.id}:${lead.id}`,
        seenEndpoints: leadPushSeen,
      })
      .catch((error) => logger.error('CRM wish lead notify failed', { error, leadId: lead.id, crmEventId: event.id }))

    // Push to the saved contact's own phone/browser (the one that allowed notifications on the
    // card), so they see the wish on the lock screen and in the notification bar right away.
    const leadEndpointHash = wishLeadEndpointHash((lead as { meta?: unknown }).meta)
    const leadCardId = lead.profileId || event.profileId
    if (leadEndpointHash && leadCardId) {
      void pushService
        .sendToVisitorDevice({
          endpointHash: leadEndpointHash,
          profileId: leadCardId,
          partial: {
            title: leadPush.title,
            body: mediaSummary ? `${leadPush.body} ${mediaSummary}`.trim() : leadPush.body,
            // meeting_alert + an https link: the tap opens the wish page with the video/audio.
            type: 'meeting_alert',
            url: wishLink,
            ...(firstImage ? { image: firstImage } : {}),
          },
          seenEndpoints: leadPushSeen,
        })
        .catch((error) => logger.error('CRM wish lead device push failed', { error, leadId: lead.id }))
    }
  }

  // Card owner only: inbox + email + push (the text goes to the person the wish is for).
  const wishHref = buildOwnerItemPath('wish', event.id)
  for (const profileId of ownerProfileIds) {
    void exactOwnerNotifyService
      .notifyExactCardOwnerInbox({
        profileId,
        title: ownerWishPush.title,
        body: confirmBody,
        category: 'event',
        topic: 'crm',
        eventKey: `crm_wish_delivered:${event.id}:${profileId}`,
        href: wishHref,
        sendEmail: true,
        // The wish is texted to the person it is for; the owner's confirmation is push + email only.
        push: {
          // One notification per device even when the owner has several cards in a group wish.
          eventId: `crm_wish_delivered:${event.id}`,
          title: ownerWishPush.title,
          body: ownerWishPush.body,
          type: 'meeting_alert',
          url: wishHref,
        },
      })
      .catch((error) => logger.error('CRM wish owner notify failed', { error, profileId, crmEventId: event.id }))
  }

  // Confirm the booker only when they are the responsible card owner — never staff admin copies.
  const senderEmail = event.createdBy?.email?.trim().toLowerCase() || ''
  if (senderEmail && event.createdBy) {
    const ownerEmailSets = await Promise.all(ownerProfileIds.map((profileId) => resolveProfileEmails(profileId)))
    const ownerEmails = new Set(ownerEmailSets.flatMap((entry) => entry.emails))
    if (ownerEmails.has(senderEmail)) {
      await notifyEmails(
        [senderEmail],
        `Your wish was delivered: ${event.type}`,
        `Your ${event.type} was sent at ${event.date} ${event.time} (${tz}) to ${leads.length || 1} lead(s).${messageSummary}`,
        {
          crmEventId: event.id,
          href: wishHref,
          topic: 'crm',
          userId: event.createdBy.id,
        },
        { sendPush: false }
      )
    }
  }
}

/** Claim and deliver one wish by id. Returns false when it was not due, already sent, or cancelled. */
export async function deliverCrmEventById(id: string): Promise<boolean> {
  if (!(await claimCrmEventDelivery(id))) return false
  const event = await prisma.crmEvent.findUnique({ where: { id }, include: crmEventDeliveryInclude })
  if (!event) return false
  await deliverCrmEvent(event)
  logger.info('CRM wish delivered', { crmEventId: id, startsAt: event.startsAt.toISOString() })
  return true
}

const CRM_EVENT_CATCHUP_DAYS = 7

/** Safety net for wishes the exact scheduler missed (e.g. the server was down at send time). */
async function processCrmEventReminders() {
  const now = new Date()
  const catchupFloor = new Date(now.getTime() - CRM_EVENT_CATCHUP_DAYS * 24 * 60 * 60 * 1000)

  const events = await prisma.crmEvent.findMany({
    where: {
      status: 'Scheduled',
      reminderSentAt: null,
      startsAt: { gte: catchupFloor, lte: now },
    },
    take: 50,
    select: { id: true },
  })

  for (const event of events) {
    // One bad wish must never block the others.
    try {
      await deliverCrmEventById(event.id)
    } catch (error) {
      logger.error('CRM wish delivery failed', { crmEventId: event.id, error })
      const failed = await prisma.crmEvent.findUnique({
        where: { id: event.id },
        select: { createdById: true, type: true, profileId: true },
      })
      if (failed?.createdById) {
        const { notifyOwnerAccountSafe } = await import('./ownerAccountAlert.service')
        notifyOwnerAccountSafe({
          userId: failed.createdById,
          type: 'wish_delivery_failed',
          title: 'A wish was not delivered',
          body: `${failed.type} could not be sent. Open the wish to try again.`,
          url: `/crm?tab=events&event=${encodeURIComponent(event.id)}`,
          eventId: `wish_delivery_failed:${event.id}`,
        })
      }
    }
  }
}

/** Run one reminder step; a failure is logged and never stops the steps after it. */
async function runStep(name: string, step: () => Promise<void>) {
  try {
    await step()
  } catch (error) {
    logger.error(`CRM reminder step failed: ${name}`, error)
  }
}

export async function runCrmReminders() {
  const leadMinutes = config.CRM_REMINDER_CRON.LEAD_MINUTES
  // Wishes first: they are the time-critical sends.
  await runStep('wishes', processCrmEventReminders)
  await runStep('meetings', processMeetingReminders)
  await runStep('work notes', () => processWorkNoteReminders(leadMinutes))
  // No schedule text reminders: texts go out only for 1-on-1, Wish & Outreach and returning customers.
}

const crmReminderService = {
  runCrmReminders,
  deliverCrmEventById,
}

export default crmReminderService
