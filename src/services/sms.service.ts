import config from '../configs/config'
import { buildFrontendPublicCardUrl } from '../constants/frontendPublicCardPath'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import { excludedCorporateOwnerId, ownerDeviceCardWhere } from '../utils/pushAudience'
import { buildVbizSms, toE164, type SmsTopic } from '../utils/smsMessage'
import { recordNotificationDeliveryAttempt } from './notificationDeliveryAudit.service'
import { ownerChannelOnForProfile } from './ownerAlertPrefs.service'
import smsQuotaService from './smsQuota.service'

type SendResult = { sent: boolean; reason?: string }

function cardUrl(slug?: string | null) {
  const base = (config.FRONTEND_URL || 'https://vbiz.me').replace(/\/$/, '')
  if (!slug?.trim()) return base
  return buildFrontendPublicCardUrl(base, slug.trim())
}

function twilioReady() {
  return Boolean(
    config.TWILIO.ACCOUNT_SID &&
    config.TWILIO.AUTH_TOKEN &&
    (config.TWILIO.FROM_NUMBER || config.TWILIO.MESSAGING_SERVICE_SID)
  )
}

async function deliverSms(
  to: string | null | undefined,
  body: string,
  countryCode?: string | null
): Promise<SendResult> {
  const phone = toE164(to, countryCode)
  if (!phone) return { sent: false, reason: 'bad_phone' }
  if (!twilioReady()) {
    logger.warn('SMS skipped: Twilio account, token, and from-number are not configured')
    return { sent: false, reason: 'not_configured' }
  }

  const params = new URLSearchParams()
  params.set('To', phone)
  params.set('Body', body)
  if (config.TWILIO.MESSAGING_SERVICE_SID) params.set('MessagingServiceSid', config.TWILIO.MESSAGING_SERVICE_SID)
  else if (config.TWILIO.FROM_NUMBER) params.set('From', config.TWILIO.FROM_NUMBER)

  const sid = config.TWILIO.ACCOUNT_SID
  const token = config.TWILIO.AUTH_TOKEN
  try {
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
    })
    if (!response.ok) {
      const detail = await response.text()
      logger.error('Twilio SMS failed', { status: response.status, detail: detail.slice(0, 400), to: phone })
      return { sent: false, reason: 'twilio_error' }
    }
    return { sent: true }
  } catch (error) {
    logger.error('Twilio SMS request failed', error)
    return { sent: false, reason: 'network' }
  }
}

const sendTopicSms = (input: {
  to?: string | null
  countryCode?: string | null
  topic: SmsTopic
  cardName: string
  cardUrl: string
  detail: string
}) => {
  const body = buildVbizSms(input)
  void deliverSms(input.to, body, input.countryCode).catch((error) => logger.error('SMS send failed', error))
}

const phoneSelect = {
  phone: true,
  userId: true,
  companyUserId: true,
  countryCode: true,
  name: true,
  slug: true,
  addresses: { orderBy: { isPrimary: 'desc' as const }, select: { country: true }, take: 1 },
}

function regionHint(profile: { countryCode?: string | null; addresses?: { country: string | null }[] }) {
  return profile.countryCode?.trim() || profile.addresses?.[0]?.country?.trim() || null
}

const phoneDigits = (value?: string | null) => (value || '').replace(/\D/g, '').slice(-10)

/**
 * Owner SMS follows the same rule as push/email: a linked member card never texts the
 * corporate parent. Member cards copied from the corporate card often keep the corporate
 * phone — skip the text when it matches a phone on the corporate parent's own cards.
 */
async function isCorporateParentPhone(card: {
  phone: string | null
  userId: string | null
  companyUserId: string | null
}) {
  const corporateId = excludedCorporateOwnerId(card)
  const digits = phoneDigits(card.phone)
  if (!corporateId || digits.length < 7) return false
  const where = ownerDeviceCardWhere({ userId: corporateId })
  if (!where) return false
  const corporateCards = await prisma.profile.findMany({ where, select: { phone: true }, take: 80 })
  return corporateCards.some((row) => phoneDigits(row.phone) === digits)
}

async function auditSkippedOwnerSms(input: { eventKey: string; profileId: string; topic: SmsTopic; error: string }) {
  await recordNotificationDeliveryAttempt({
    eventKey: input.eventKey,
    channel: 'sms',
    status: 'skipped',
    profileId: input.profileId,
    recipientRole: 'card_owner',
    error: input.error,
    meta: { topic: input.topic },
  })
}

/**
 * Owner SMS only. A monthly credit is reserved before Twilio is called.
 * Guest texts use notifyGuestPhone and do not touch this quota.
 */
const notifyProfilePhone = async (
  profileId: string,
  topic: SmsTopic,
  detail: string,
  options?: { linkUrl?: string | null; eventKey?: string | null }
): Promise<SendResult> => {
  const eventKey = options?.eventKey?.trim() || `owner_sms:${profileId}:${topic}:${Date.now()}`
  // Owner switched text alerts off in Settings → Notifications: no text, no quota used.
  if (!(await ownerChannelOnForProfile(profileId, 'sms'))) {
    await auditSkippedOwnerSms({ eventKey, profileId, topic, error: 'owner_turned_off_texts' })
    return { sent: false, reason: 'owner_turned_off_texts' }
  }
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: phoneSelect,
  })
  if (!profile?.phone?.trim()) {
    await auditSkippedOwnerSms({ eventKey, profileId, topic, error: 'missing_phone' })
    return { sent: false, reason: 'missing_phone' }
  }
  if (await isCorporateParentPhone(profile)) {
    await auditSkippedOwnerSms({ eventKey, profileId, topic, error: 'corporate_parent_phone' })
    return { sent: false, reason: 'corporate_parent_phone' }
  }

  const region = regionHint(profile)
  const phone = toE164(profile.phone, region)
  if (!phone) {
    await auditSkippedOwnerSms({ eventKey, profileId, topic, error: 'bad_phone' })
    return { sent: false, reason: 'bad_phone' }
  }
  if (!twilioReady()) {
    await auditSkippedOwnerSms({ eventKey, profileId, topic, error: 'not_configured' })
    return { sent: false, reason: 'not_configured' }
  }

  const reservation = await smsQuotaService.reserveOwnerSmsSlot({
    profileId,
    eventKey,
    topic,
    recipientRef: phone,
  })
  if (!reservation.allowed || !reservation.reservationId) {
    await auditSkippedOwnerSms({
      eventKey,
      profileId,
      topic,
      error: reservation.reason || 'sms_not_included',
    })
    return { sent: false, reason: reservation.reason || 'sms_not_included' }
  }

  const link = options?.linkUrl?.trim() || cardUrl(profile.slug)
  const body = buildVbizSms({
    topic,
    cardName: profile.name?.trim() || 'vBiz card',
    cardUrl: link,
    detail,
  })
  try {
    const result = await deliverSms(profile.phone, body, region)
    if (!result.sent) {
      await smsQuotaService.releaseOwnerSmsSlot(reservation.reservationId, result.reason || 'sms_not_sent')
    }
    return result
  } catch (error) {
    await smsQuotaService.releaseOwnerSmsSlot(
      reservation.reservationId,
      error instanceof Error ? error.message : 'sms_failed'
    )
    return { sent: false, reason: 'sms_failed' }
  }
}

/** Owner text when a back-office meeting/schedule is booked — never texts staff admins. */
const notifyOwnerScheduleAlert = async (input: {
  profileId?: string | null
  groupProfileIds?: unknown
  detail: string
  linkUrl?: string | null
}): Promise<{ sent: number }> => {
  const ids = scheduleProfileIds(input.profileId, input.groupProfileIds)
  let sent = 0
  for (const profileId of ids) {
    const result = await notifyProfilePhone(profileId, 'Schedule', input.detail, {
      linkUrl: input.linkUrl,
    })
    if (result.sent) sent += 1
  }
  return { sent }
}

type ScheduleCard = {
  name: string | null
  slug: string | null
  phone: string | null
  countryCode: string | null
  addresses?: { country: string | null }[]
}

const scheduleCardSelect = {
  name: true,
  slug: true,
  phone: true,
  countryCode: true,
  addresses: { orderBy: { isPrimary: 'desc' as const }, select: { country: true }, take: 1 },
}

function scheduleProfileIds(profileId?: string | null, groupProfileIds?: unknown) {
  const ids = new Set<string>()
  if (profileId) ids.add(profileId)
  const rawList = (() => {
    if (Array.isArray(groupProfileIds)) return groupProfileIds
    if (typeof groupProfileIds !== 'string' || !groupProfileIds.trim()) return []
    try {
      const parsed = JSON.parse(groupProfileIds) as unknown
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  })()
  for (const id of rawList) {
    if (typeof id === 'string' && id.trim()) ids.add(id.trim())
  }
  return [...ids]
}

async function loadScheduleCards(profileId?: string | null, groupProfileIds?: unknown) {
  const ids = scheduleProfileIds(profileId, groupProfileIds)
  if (!ids.length) return [] as ScheduleCard[]
  return prisma.profile.findMany({
    where: { id: { in: ids } },
    select: scheduleCardSelect,
  })
}

/**
 * Text only the guest/lead phone for a schedule conversation.
 * Never falls back to the card-owner phone — owners use notifyOwnerScheduleAlert (quota).
 */
async function notifyGuestScheduleSms(input: {
  guestUserDataId?: string | null
  profileId?: string | null
  groupProfileIds?: unknown
  detail: string
  linkUrl?: string | null
}): Promise<Set<string>> {
  const sent = new Set<string>()
  if (!input.guestUserDataId?.trim()) return sent

  const cards = await loadScheduleCards(input.profileId, input.groupProfileIds)
  const card = cards[0] || { name: 'vBiz card', slug: null, phone: null, countryCode: null }
  const guest = await prisma.guestUserData.findUnique({
    where: { id: input.guestUserDataId },
    select: { phone: true },
  })
  const phone = toE164(guest?.phone, regionHint(card))
  if (!phone) return sent

  sendTopicSms({
    to: phone,
    countryCode: regionHint(card),
    topic: 'Schedule',
    cardName: card.name?.trim() || 'vBiz card',
    cardUrl: input.linkUrl?.trim() || cardUrl(card.slug),
    detail: input.detail,
  })
  sent.add(phone)
  return sent
}

/** Guest/lead only: their scheduled CRM event was moved or cancelled. */
const notifyScheduleChanged = async (input: {
  guestUserDataId?: string | null
  profileId?: string | null
  groupProfileIds?: unknown
  detail: string
  linkUrl?: string | null
}) => {
  if (!input.guestUserDataId?.trim()) return
  await notifyGuestScheduleSms({
    guestUserDataId: input.guestUserDataId,
    profileId: input.profileId,
    groupProfileIds: input.groupProfileIds,
    linkUrl: input.linkUrl,
    detail: input.detail,
  })
}

/**
 * Guest/lead only: “someone scheduled with you…”.
 * Card owner is notified separately via notifyOwnerScheduleAlert (tier quota).
 */
const notifyScheduleCreated = async (input: {
  guestUserDataId?: string | null
  profileId?: string | null
  groupProfileIds?: unknown
  senderName: string
  type: string
  date: string
  time: string
  linkUrl?: string | null
}) => {
  if (!input.guestUserDataId?.trim()) return
  await notifyGuestScheduleSms({
    guestUserDataId: input.guestUserDataId,
    profileId: input.profileId,
    groupProfileIds: input.groupProfileIds,
    linkUrl: input.linkUrl,
    detail: `${input.senderName} scheduled ${input.type} with you on ${input.date} at ${input.time}.`,
  })
}

/**
 * ~30 min reminder: guest + card owner only (owner quota-gated).
 * Never texts a staff admin booker who is not the card owner.
 */
const notifyScheduleReminder = async (input: {
  guestUserDataId?: string | null
  profileId?: string | null
  groupProfileIds?: unknown
  createdById?: string | null
  type: string
  host: string
  date: string
  time: string
}) => {
  void input.createdById
  const when = `${input.type} with ${input.host} is in about 30 minutes, ${input.date} at ${input.time}.`
  await notifyGuestScheduleSms({
    guestUserDataId: input.guestUserDataId,
    profileId: input.profileId,
    groupProfileIds: input.groupProfileIds,
    detail: `Reminder. ${when}`,
  })
  await notifyOwnerScheduleAlert({
    profileId: input.profileId,
    groupProfileIds: input.groupProfileIds,
    detail: `Reminder. Your ${when}`,
  })
}

/** Guest/requester SMS outside owner quota (1-on-1 propose, etc.). */
const notifyGuestPhone = (input: {
  to?: string | null
  countryCode?: string | null
  topic: SmsTopic
  cardName: string
  cardUrl: string
  detail: string
}) => {
  if (!input.to?.trim()) return
  sendTopicSms(input)
}

const smsService = {
  sendTopicSms,
  notifyGuestPhone,
  notifyProfilePhone,
  notifyOwnerScheduleAlert,
  notifyScheduleChanged,
  notifyScheduleCreated,
  notifyScheduleReminder,
}

export default smsService
