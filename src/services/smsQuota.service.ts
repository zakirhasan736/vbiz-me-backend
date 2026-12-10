import { Prisma } from '../../generated/prisma/client'
import { parseSmsMonthlyLimitFeature, smsMonthlyLimitForPackageSlug } from '../constants/smsEntitlement'
import { toApiRole } from '../constants/userRole'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import { findLinkedCorporateParentUserId, getEffectiveEntitlements } from './entitlement.service'

export type SmsQuotaDecision = {
  allowed: boolean
  reason?: 'no_owner' | 'sms_not_included' | 'sms_quota_exceeded'
  limit: number
  used: number
  remaining: number
  billingUserId: string | null
  monthKey: string
}

function utcMonthBounds(at = new Date()) {
  const start = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1, 0, 0, 0, 0))
  const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1, 0, 0, 0, 0))
  const monthKey = `${start.getUTCFullYear()}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  return { start, end, monthKey }
}

async function resolveBillingUserIdForProfile(profileId: string): Promise<{
  billingUserId: string | null
  role: string | null
}> {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: {
      userId: true,
      companyUserId: true,
      user: { select: { role: true } },
      companyUser: { select: { role: true } },
    },
  })
  if (!profile) return { billingUserId: null, role: null }

  // Seat pool: linked members share the corporate parent's SMS quota.
  const directUserId = profile.userId?.trim() || null
  if (directUserId) {
    const parentId = await findLinkedCorporateParentUserId(directUserId)
    if (parentId) {
      const parent = await prisma.user.findFirst({
        where: { id: parentId, deletedAt: null },
        select: { role: true },
      })
      return { billingUserId: parentId, role: parent ? toApiRole(parent.role) : 'corporate-owner' }
    }
    return {
      billingUserId: directUserId,
      role: profile.user ? toApiRole(profile.user.role) : null,
    }
  }

  if (profile.companyUserId) {
    return {
      billingUserId: profile.companyUserId,
      role: profile.companyUser ? toApiRole(profile.companyUser.role) : 'corporate-owner',
    }
  }

  return { billingUserId: null, role: null }
}

async function resolveLimit(billingUserId: string, role: string | null): Promise<number> {
  const entitlements = await getEffectiveEntitlements(billingUserId, role)
  const feature = entitlements.features.find((row) => row.featureKey.trim().toLowerCase() === 'sms_monthly_limit')
  const fromFeature = parseSmsMonthlyLimitFeature(feature?.featureValue)
  if (fromFeature != null) return fromFeature
  return smsMonthlyLimitForPackageSlug(entitlements.packageSlug)
}

async function countSentOwnerSms(billingUserId: string, start: Date, end: Date): Promise<number> {
  // Count successful owner SMS for every card in this seat pool this UTC month.
  const profiles = await prisma.profile.findMany({
    where: { OR: [{ userId: billingUserId }, { companyUserId: billingUserId }] },
    select: { id: true },
    take: 500,
  })
  const profileIds = profiles.map((row) => row.id)
  if (!profileIds.length) return 0

  return prisma.notificationDeliveryAttempt.count({
    where: {
      channel: 'sms',
      status: 'sent',
      recipientRole: 'card_owner',
      profileId: { in: profileIds },
      createdAt: { gte: start, lt: end },
    },
  })
}

/**
 * Decide whether this card's owner seat still has SMS capacity this month.
 * Free / exhausted → allowed=false (callers keep push + email).
 */
export async function evaluateOwnerSmsQuota(profileId: string): Promise<SmsQuotaDecision> {
  const { start, end, monthKey } = utcMonthBounds()
  const { billingUserId, role } = await resolveBillingUserIdForProfile(profileId)
  if (!billingUserId) {
    return {
      allowed: false,
      reason: 'no_owner',
      limit: 0,
      used: 0,
      remaining: 0,
      billingUserId: null,
      monthKey,
    }
  }

  const limit = await resolveLimit(billingUserId, role)
  const unlimited = limit === Number.POSITIVE_INFINITY
  if (!unlimited && (!Number.isFinite(limit) || limit <= 0)) {
    return {
      allowed: false,
      reason: 'sms_not_included',
      limit: 0,
      used: 0,
      remaining: 0,
      billingUserId,
      monthKey,
    }
  }

  const used = await countSentOwnerSms(billingUserId, start, end)
  const remaining = unlimited ? Number.POSITIVE_INFINITY : Math.max(0, limit - used)
  if (!unlimited && remaining <= 0) {
    logger.info('Owner SMS skipped: monthly limit reached', { profileId, billingUserId, limit, used, monthKey })
    return {
      allowed: false,
      reason: 'sms_quota_exceeded',
      limit,
      used,
      remaining: 0,
      billingUserId,
      monthKey,
    }
  }

  return {
    allowed: true,
    limit,
    used,
    remaining,
    billingUserId,
    monthKey,
  }
}

function isSerializationConflict(error: unknown) {
  return (error as { code?: string })?.code === 'P2034'
}

async function seatProfileIds(billingUserId: string, profileId: string) {
  const profiles = await prisma.profile.findMany({
    where: { OR: [{ userId: billingUserId }, { companyUserId: billingUserId }] },
    select: { id: true },
    take: 500,
  })
  const ids = profiles.map((row) => row.id)
  if (!ids.includes(profileId)) ids.push(profileId)
  return ids
}

/**
 * Claim one owner SMS credit before Twilio is called.
 * The row is inserted as `sent` inside a serializable transaction, so two
 * sends cannot both pass a full monthly cap. A failed Twilio call must
 * release the row or the credit stays used.
 */
export async function reserveOwnerSmsSlot(input: {
  profileId: string
  eventKey: string
  topic: string
  recipientRef?: string | null
}): Promise<{ allowed: boolean; reason?: SmsQuotaDecision['reason']; reservationId?: string }> {
  const { start, end, monthKey } = utcMonthBounds()
  const { billingUserId, role } = await resolveBillingUserIdForProfile(input.profileId)
  if (!billingUserId) return { allowed: false, reason: 'no_owner' }

  const limit = await resolveLimit(billingUserId, role)
  const unlimited = limit === Number.POSITIVE_INFINITY
  if (!unlimited && (!Number.isFinite(limit) || limit <= 0)) {
    return { allowed: false, reason: 'sms_not_included' }
  }

  const profileIds = await seatProfileIds(billingUserId, input.profileId)

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.$transaction(
        async (tx) => {
          if (!unlimited) {
            const used = await tx.notificationDeliveryAttempt.count({
              where: {
                channel: 'sms',
                status: 'sent',
                recipientRole: 'card_owner',
                profileId: { in: profileIds },
                createdAt: { gte: start, lt: end },
              },
            })
            if (used >= limit) {
              logger.info('Owner SMS skipped: monthly limit reached', {
                profileId: input.profileId,
                billingUserId,
                limit,
                used,
                monthKey,
              })
              return { allowed: false as const, reason: 'sms_quota_exceeded' as const }
            }
          }

          const row = await tx.notificationDeliveryAttempt.create({
            data: {
              eventKey: input.eventKey,
              channel: 'sms',
              status: 'sent',
              profileId: input.profileId,
              recipientRole: 'card_owner',
              recipientRef: input.recipientRef || null,
              meta: { topic: input.topic, reserved: true },
            },
          })
          return { allowed: true as const, reservationId: row.id }
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
      )
    } catch (error) {
      if (isSerializationConflict(error) && attempt < 2) continue
      throw error
    }
  }

  return { allowed: false, reason: 'sms_quota_exceeded' }
}

/** Return a reserved credit when Twilio does not accept the message. */
export async function releaseOwnerSmsSlot(reservationId: string, error: string) {
  await prisma.notificationDeliveryAttempt
    .update({
      where: { id: reservationId },
      data: { status: 'failed', error: error.slice(0, 500) },
    })
    .catch((updateError) => logger.error('Owner SMS quota release failed', { reservationId, updateError }))
}

export type SmsQuotaCardAlert = {
  profileId: string
  highlighted: true
  used: number
  limit: number
  remaining: number
  monthKey: string
}

/** Cards whose owner seat has used this month's text allowance. Sibling cards share one seat. */
export async function smsQuotaAlertsForProfiles(profileIds: string[]): Promise<SmsQuotaCardAlert[]> {
  const unique = [...new Set(profileIds.map((id) => id.trim()).filter(Boolean))].slice(0, 100)
  const cache = new Map<string, SmsQuotaDecision>()
  const alerts: SmsQuotaCardAlert[] = []

  for (const profileId of unique) {
    const { billingUserId } = await resolveBillingUserIdForProfile(profileId)
    const cacheKey = billingUserId || `none:${profileId}`
    let decision = cache.get(cacheKey)
    if (!decision) {
      decision = await evaluateOwnerSmsQuota(profileId)
      cache.set(cacheKey, decision)
    }
    if (decision.reason !== 'sms_quota_exceeded' || !Number.isFinite(decision.limit) || decision.limit <= 0) continue
    alerts.push({
      profileId,
      highlighted: true,
      used: decision.used,
      limit: decision.limit,
      remaining: 0,
      monthKey: decision.monthKey,
    })
  }

  return alerts
}

const smsQuotaService = {
  evaluateOwnerSmsQuota,
  reserveOwnerSmsSlot,
  releaseOwnerSmsSlot,
  smsQuotaAlertsForProfiles,
  utcMonthBounds,
}

export default smsQuotaService
