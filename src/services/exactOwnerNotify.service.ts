import config from '../configs/config'
import AppError from '../error/AppError'
import authUtils from '../utils/auth.utils'
import logger from '../utils/logger'
import { buildOwnerNotifyEmailHtml, type OwnerNotifyEmailDetail } from '../utils/ownerNotifyEmail'
import { prisma } from '../utils/prisma'
import { collectProfileNotificationEmails, resolveDirectOwnerUserId } from '../utils/profileNotificationEmails'
import { directCardOwnerId, ownerDeviceCardWhere } from '../utils/pushAudience'
import { buildOwnerBackofficePath } from '../utils/pushOwnerDeepLink'
import type { SmsTopic } from '../utils/smsMessage'
import announcementService from './announcement.service'
import { cardEmailBranding } from './cardEmailBranding.service'
import { recordNotificationDeliveryAttempt } from './notificationDeliveryAudit.service'
import { withOwnerEmailAlertsOn } from './ownerAlertPrefs.service'
import pushService, { type PushPayload } from './push.service'
import smsService from './sms.service'

type Actor = { id: string; email: string; name?: string | null }

export type NotificationTopic = 'card' | 'crm'

export type ExactCardOwner = {
  profileId: string
  slug: string | null
  cardName: string
  ownerUserId: string | null
  /** Corporate parent login when this is a linked member card. */
  companyUserId: string | null
  /** Direct owner + corporate parent emails for linked-card responsible parties. */
  emails: string[]
  displayName: string
}

async function systemActor(): Promise<Actor> {
  const admin = await prisma.user.findFirst({
    where: { role: { in: ['SUPER_ADMIN', 'ADMIN'] }, deletedAt: null },
    select: { id: true, email: true, name: true },
    orderBy: { createdAt: 'asc' },
  })
  if (admin?.email) {
    return { id: admin.id, email: admin.email, name: admin.name }
  }
  return { id: 'system', email: 'system@vbizme.com', name: 'System' }
}

/** Resolve the direct card owner only — never the corporate parent of a member card. */
export async function resolveExactCardOwner(profileId: string): Promise<ExactCardOwner | null> {
  const id = profileId.trim()
  if (!id) return null

  const profile = await prisma.profile.findUnique({
    where: { id },
    select: {
      id: true,
      name: true,
      slug: true,
      email: true,
      userId: true,
      companyUserId: true,
      user: { select: { email: true, name: true } },
      companyUser: { select: { email: true, name: true } },
    },
  })
  if (!profile) return null

  const ownerUserId = resolveDirectOwnerUserId({
    userId: profile.userId,
    companyUserId: profile.companyUserId,
  })
  // Direct owner only: a linked member card never emails the corporate parent
  // (corporate sees member-card activity in the back office dashboard instead).
  const emails = collectProfileNotificationEmails({
    profileEmail: profile.email,
    userEmail: profile.user?.email,
    companyUserEmail: profile.companyUser?.email,
  })

  return {
    profileId: profile.id,
    slug: profile.slug,
    cardName: profile.name?.trim() || profile.slug || 'your card',
    ownerUserId,
    companyUserId: profile.companyUserId?.trim() || null,
    emails,
    displayName: profile.user?.name?.trim() || profile.name?.trim() || 'vCard owner',
  }
}

export type NotifyExactCardOwnerOpts = {
  actor?: Actor
  profileId: string
  title: string
  body: string
  category?: string
  /** card backoffice vs CRM backoffice bell filtering */
  topic?: NotificationTopic
  /** Stable key for delivery audit / idempotency across channels. */
  eventKey?: string
  /** When true, announcement service also fans push via sendPush meta. Prefer explicit push below. */
  sendPushViaAnnouncement?: boolean
  push?: Pick<PushPayload, 'title' | 'body' | 'type' | 'url' | 'eventId' | 'callerLead' | 'crmOnly'>
  /** Push also reaches the company account that manages this member card (never email or text). */
  includeManagers?: boolean
  /** Email the exact card owner (Zoho when configured). */
  sendEmail?: boolean
  emailSubject?: string
  emailHtml?: string
  /** Extra identity rows in the default owner email (name, phone, etc.). */
  emailDetails?: OwnerNotifyEmailDetail[]
  href?: string
  /** SMS the card phone (owner channel), audited independently. */
  sendSms?: boolean
  smsTopic?: SmsTopic
  smsDetail?: string
  /** Optional deep link in the SMS body (wish view, calendar, etc.) — keeps MMS out. */
  smsLinkUrl?: string
}

export type NotifyExactCardOwnerResult = {
  sent: boolean
  ownerUserId: string | null
  emails: string[]
  eventKey: string
  channels: {
    inbox: 'sent' | 'failed' | 'skipped'
    push: 'queued' | 'skipped' | 'failed'
    email: 'sent' | 'failed' | 'skipped' | 'pending'
    sms: 'sent' | 'failed' | 'skipped' | 'pending'
  }
}

/**
 * In-app (inbox) + optional Web Push + optional email + optional SMS to the exact card owner.
 * Never fans out to corporate siblings or public-card savers.
 * Channel failures are independent — inbox failure does not suppress push/email/SMS.
 */
/**
 * True when `actorId` is the card's DIRECT owner (member when assigned, else corporate).
 * Used to skip "you did this" alerts, and to alert the owner when SOMEONE ELSE (corporate
 * parent, staff admin) creates or changes something on their card from the CRM.
 */
export async function actedByDirectOwner(profileId: string | null | undefined, actorId: string | null | undefined) {
  if (!profileId || !actorId) return false
  const card = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { userId: true, companyUserId: true },
  })
  return Boolean(card && directCardOwnerId(card) === actorId)
}

export async function notifyExactCardOwnerInbox(opts: NotifyExactCardOwnerOpts): Promise<NotifyExactCardOwnerResult> {
  const owner = await resolveExactCardOwner(opts.profileId)
  const eventKey = opts.eventKey?.trim() || `exact_owner:${opts.profileId}:${opts.category || 'event'}:${Date.now()}`
  const emptyChannels = {
    inbox: 'skipped' as const,
    push: 'skipped' as const,
    email: 'skipped' as const,
    sms: 'skipped' as const,
  }
  if (!owner) {
    return { sent: false, ownerUserId: null, emails: [], eventKey, channels: emptyChannels }
  }
  // Push + in-app still go out when the card has an owner account but no contact email yet.
  if (!owner.ownerUserId && !owner.emails.length) {
    return { sent: false, ownerUserId: null, emails: [], eventKey, channels: emptyChannels }
  }

  const actor = opts.actor || (await systemActor())
  const topic = opts.topic || (opts.category === 'event' || opts.category === 'note' ? 'crm' : 'card')
  const href = opts.href || (topic === 'crm' ? '/crm' : owner.slug ? `/vcards/edit/home/${owner.profileId}` : '/')
  const channels: NotifyExactCardOwnerResult['channels'] = {
    inbox: 'skipped',
    push: 'skipped',
    email: 'skipped',
    sms: 'skipped',
  }

  try {
    await announcementService.create(actor, {
      type: 'info',
      kind: 'announcement',
      title: opts.title,
      body: opts.body,
      status: 'active',
      targetType: 'specific',
      targetEmails: owner.emails,
      meta: {
        channel: 'inbox',
        onlyBackoffice: '1',
        showPublic: '0',
        category: opts.category || 'event',
        topic,
        href,
        profileId: owner.profileId,
        eventKey,
        ...(owner.ownerUserId ? { userId: owner.ownerUserId } : {}),
        ...(owner.slug ? { slug: owner.slug } : {}),
        sendPush: opts.sendPushViaAnnouncement ? '1' : '0',
      },
    })
    channels.inbox = 'sent'
    void recordNotificationDeliveryAttempt({
      eventKey,
      channel: 'inbox',
      status: 'sent',
      profileId: owner.profileId,
      recipientRole: 'card_owner',
      recipientRef: owner.ownerUserId,
      relatedRecordId: owner.profileId,
    })
  } catch (error) {
    logger.error('Exact owner inbox notice failed', { profileId: opts.profileId, error })
    channels.inbox = 'failed'
    void recordNotificationDeliveryAttempt({
      eventKey,
      channel: 'inbox',
      status: 'failed',
      profileId: owner.profileId,
      recipientRole: 'card_owner',
      error: error instanceof Error ? error.message : 'inbox_failed',
    })
    // Continue — push / email / SMS must still run independently.
  }

  if (opts.push) {
    try {
      const pushPayload = {
        title: opts.push.title,
        body: opts.push.body,
        type: opts.push.type,
        // Prefer explicit push URL, then CRM/backoffice href — never silent public-card fallback.
        url: opts.push.url || opts.href || buildOwnerBackofficePath('calendar'),
        // Same event → same notification tag on the device (a repeat replaces, never stacks).
        eventId: opts.push.eventId || eventKey,
        callerLead: opts.push.callerLead,
        crmOnly: opts.push.crmOnly,
      }
      // Web Push + SW: delivers after first Allow even when backoffice/card tab is closed.
      // Hit the event card plus every card the direct owner or corporate parent personally
      // owns, so a device registered on HQ (or the owner's other card) still receives OS push
      // without reopening. Never other members' cards in the same company (lead leak).
      const pushTargets = new Set<string>([owner.profileId])
      const ownerCardWhere = ownerDeviceCardWhere({ userId: owner.ownerUserId, companyUserId: owner.companyUserId })
      if (ownerCardWhere) {
        const relatedCards = await prisma.profile.findMany({
          where: ownerCardWhere,
          select: { id: true },
          take: 80,
        })
        for (const row of relatedCards) pushTargets.add(row.id)
      }
      let sentCount = 0
      const seenEndpoints = new Set<string>(await pushService.mutedOwnerAppEndpoints(owner.profileId))
      for (const targetProfileId of pushTargets) {
        const pushResult = await pushService.sendToProfile(targetProfileId, pushPayload, {
          audience: 'owners',
          allowPrivate: true,
          includeSavers: false,
          seenEndpoints,
          includeManagers: Boolean(opts.includeManagers) && targetProfileId === owner.profileId,
        })
        sentCount += pushResult?.sent ?? 0
      }
      channels.push = sentCount > 0 ? 'queued' : 'skipped'
      void recordNotificationDeliveryAttempt({
        eventKey,
        channel: 'push',
        status: sentCount > 0 ? 'queued' : 'skipped',
        profileId: owner.profileId,
        recipientRole: 'card_owner',
        error: sentCount > 0 ? null : 'no_eligible_owner_subscription',
        meta: { type: opts.push.type, sent: sentCount, targets: [...pushTargets] },
      })
    } catch (error) {
      channels.push = 'failed'
      void recordNotificationDeliveryAttempt({
        eventKey,
        channel: 'push',
        status: 'failed',
        profileId: owner.profileId,
        recipientRole: 'card_owner',
        error: error instanceof Error ? error.message : 'push_failed',
        meta: { type: opts.push.type },
      })
    }
  }

  if (opts.sendEmail !== false && owner.emails.length && config.ZOHO_EMAIL_USER && config.ZOHO_EMAIL_PASSWORD) {
    channels.email = 'pending'
    const subject = opts.emailSubject?.trim() || opts.title
    const html =
      opts.emailHtml ||
      buildOwnerNotifyEmailHtml({
        greetingName: owner.displayName,
        title: opts.title,
        body: opts.body,
        topic,
        href,
        cardName: owner.cardName,
        details: opts.emailDetails,
      })
    // vBiz Me logo + this card's photo and name at the top, like the push alert.
    const card = await cardEmailBranding(owner.profileId)
    // Owners who switched email alerts off (Settings → Notifications) get push/inbox only.
    for (const email of await withOwnerEmailAlertsOn(owner.emails)) {
      void authUtils
        .sendEmail({ receiverMail: email, subject, html, card })
        .then(() => {
          channels.email = 'sent'
          return recordNotificationDeliveryAttempt({
            eventKey,
            channel: 'email',
            status: 'sent',
            profileId: owner.profileId,
            recipientRole: 'card_owner',
            recipientRef: email,
          })
        })
        .catch((error) => {
          channels.email = 'failed'
          logger.error('Exact owner email notify failed', { email, error })
          void recordNotificationDeliveryAttempt({
            eventKey,
            channel: 'email',
            status: 'failed',
            profileId: owner.profileId,
            recipientRole: 'card_owner',
            recipientRef: email,
            error: error instanceof Error ? error.message : 'email_failed',
          })
        })
    }
  } else if (opts.sendEmail !== false) {
    channels.email = 'skipped'
    void recordNotificationDeliveryAttempt({
      eventKey,
      channel: 'email',
      status: 'skipped',
      profileId: owner.profileId,
      recipientRole: 'card_owner',
      error: !owner.emails.length ? 'no_owner_email' : 'email_not_configured',
    })
  }

  if (opts.sendSms) {
    channels.sms = 'pending'
    try {
      const smsResult = await smsService.notifyProfilePhone(
        owner.profileId,
        opts.smsTopic || 'Notice',
        opts.smsDetail || opts.body,
        { linkUrl: opts.smsLinkUrl || opts.href || opts.push?.url, eventKey }
      )
      channels.sms = smsResult.sent ? 'sent' : 'skipped'
    } catch (error) {
      channels.sms = 'failed'
      logger.error('Exact owner SMS notify failed', { profileId: opts.profileId, error })
    }
  }

  const anyChannel =
    channels.inbox === 'sent' ||
    channels.push === 'queued' ||
    channels.email === 'sent' ||
    channels.email === 'pending' ||
    channels.sms === 'sent' ||
    channels.sms === 'pending'

  return { sent: anyChannel, ownerUserId: owner.ownerUserId, emails: owner.emails, eventKey, channels }
}

/** In-app + email + owner push for a login user (assignee / partner), not tied to one card. */
export async function notifyUserInbox(opts: {
  actor?: Actor
  userId: string
  title: string
  body: string
  category?: string
  topic?: NotificationTopic
  href?: string
  sendEmail?: boolean
  emailSubject?: string
  emailHtml?: string
  emailDetails?: OwnerNotifyEmailDetail[]
  push?: Pick<PushPayload, 'title' | 'body' | 'type' | 'url' | 'eventId' | 'crmOnly'>
}): Promise<{ sent: boolean }> {
  const userId = opts.userId.trim()
  if (!userId) return { sent: false }

  const user = await prisma.user.findFirst({
    where: { id: userId, deletedAt: null },
    select: { id: true, email: true, name: true },
  })
  if (!user) return { sent: false }

  const email = user.email?.trim().toLowerCase() || ''
  const actor = opts.actor || (await systemActor())
  const topic = opts.topic || 'crm'
  const href = opts.href || (topic === 'crm' ? '/crm' : '/')

  try {
    await announcementService.create(actor, {
      type: 'info',
      kind: 'announcement',
      title: opts.title,
      body: opts.body,
      status: 'active',
      targetType: 'specific',
      targetEmails: email ? [email] : [],
      meta: {
        channel: 'inbox',
        onlyBackoffice: '1',
        showPublic: '0',
        category: opts.category || 'note',
        topic,
        href,
        userId: user.id,
        sendPush: '0',
      },
    })
  } catch (error) {
    logger.error('User inbox notice failed', { userId, error })
    return { sent: false }
  }

  if (opts.push) {
    const owned = await prisma.profile.findMany({
      where: { userId: user.id },
      select: { id: true },
      take: 20,
    })
    // One alert per device — every owned card used to send its own copy (3 cards = 3 pushes).
    pushService.notifyProfilesOnce(
      owned.map((profile: { id: string }) => profile.id),
      {
        title: opts.push.title,
        body: opts.push.body,
        type: opts.push.type,
        url: opts.push.url || opts.href || buildOwnerBackofficePath('crm_notes'),
        eventId: opts.push.eventId,
        crmOnly: opts.push.crmOnly,
      },
      { audience: 'owners', allowPrivate: true }
    )
  }

  if (
    opts.sendEmail !== false &&
    email &&
    config.ZOHO_EMAIL_USER &&
    config.ZOHO_EMAIL_PASSWORD &&
    (await withOwnerEmailAlertsOn([email])).length
  ) {
    const subject = opts.emailSubject?.trim() || opts.title
    const html =
      opts.emailHtml ||
      buildOwnerNotifyEmailHtml({
        greetingName: user.name?.trim() || 'there',
        title: opts.title,
        body: opts.body,
        topic,
        href,
        details: opts.emailDetails,
      })
    void authUtils
      .sendEmail({ receiverMail: email, subject, html })
      .catch((error) => logger.error('User email notify failed', { email, error }))
  }

  return { sent: true }
}

/** Notify a visitor/requester by email (+ optional push/SMS). */
export async function notifyVisitorChannels(opts: {
  email?: string | null
  phone?: string | null
  title: string
  body: string
  emailHtml?: string
  smsTopic?: SmsTopic
  /** SMS body. Falls back to `body` (push copy) when omitted. */
  smsDetail?: string
  cardName?: string
  cardUrl?: string
  /** Destination opened from recipient Web Push (usually the source public card). */
  pushUrl?: string
  /** Big picture on Android/Windows (e.g. the wish's first photo). */
  pushImage?: string
  pushType?: string
  /**
   * When true, push to devices on cards the recipient directly owns (owner audience).
   * Used for scheduled wish delivery to selected leads — not for public card-saver fan-out.
   */
  allowPush?: boolean
  /** Card the message is from: photo + name in the email header, sender "<card> via vBiz Me". */
  cardProfileId?: string | null
  /** The visitor's own phone or browser, saved with their contact or note. */
  endpointHash?: string | null
  /** Same event → same id on every device, so a repeat replaces the first. */
  eventId?: string
  /** Shared by several calls about one event: each device is alerted once. */
  seenEndpoints?: Set<string>
  /** Called once with the channels that could not be delivered. */
  onFailed?: (channels: string[]) => void
}): Promise<void> {
  const email = opts.email?.trim().toLowerCase() || ''
  const phone = opts.phone?.trim() || ''
  const seenEndpoints = opts.seenEndpoints ?? new Set<string>()

  if (opts.allowPush && opts.endpointHash && opts.cardProfileId) {
    // Their own device first: it shows the alert as a customer of this card. The owner devices of
    // a customer who has a card too are deduplicated against it below.
    await pushService
      .sendToVisitorDevice({
        endpointHash: opts.endpointHash,
        profileId: opts.cardProfileId,
        partial: {
          title: opts.title,
          body: opts.body,
          type: opts.pushType || 'meeting_alert',
          eventId: opts.eventId,
          ...(opts.pushUrl ? { url: opts.pushUrl } : {}),
          ...(opts.pushImage ? { image: opts.pushImage } : {}),
        },
        seenEndpoints,
      })
      .catch((error) => logger.error('Visitor device push failed', { error }))
  }

  if (email) {
    if (opts.emailHtml) {
      const card =
        (await cardEmailBranding(opts.cardProfileId)) || (opts.cardName ? { cardName: opts.cardName } : undefined)
      void authUtils
        .sendEmail({
          receiverMail: email,
          subject: opts.title,
          html: opts.emailHtml,
          card,
          onBehalfOfCard: Boolean(card?.cardName),
        })
        .catch((error) => {
          logger.error('Visitor email notify failed', { email, error })
          opts.onFailed?.(['email'])
        })
    }
    if (opts.allowPush) {
      // Recipient's own owner devices only — never follower/saver subscriptions on the card owner's card.
      pushService.notifyProfilesOnce(
        await pushService.profileIdsMatchingEmails([email]),
        {
          title: opts.title,
          body: opts.body,
          type: opts.pushType || 'meeting_alert',
          recipient: 'customer',
          eventId: opts.eventId,
          ...(opts.pushUrl ? { url: opts.pushUrl } : {}),
          ...(opts.pushImage ? { image: opts.pushImage } : {}),
        },
        { audience: 'owners', allowPrivate: true, seenEndpoints }
      )
    }
  }

  if (phone && opts.smsTopic) {
    smsService.sendTopicSms({
      to: phone,
      topic: opts.smsTopic,
      cardName: opts.cardName || 'vBiz card',
      cardUrl: opts.cardUrl || '',
      detail: opts.smsDetail || opts.body,
    })
  }
}

export async function requireExactCardOwner(profileId: string): Promise<ExactCardOwner> {
  const owner = await resolveExactCardOwner(profileId)
  if (!owner) throw new AppError(404, 'Profile not found')
  return owner
}

const exactOwnerNotifyService = {
  resolveExactCardOwner,
  actedByDirectOwner,
  notifyExactCardOwnerInbox,
  notifyUserInbox,
  notifyVisitorChannels,
  requireExactCardOwner,
}

export default exactOwnerNotifyService
