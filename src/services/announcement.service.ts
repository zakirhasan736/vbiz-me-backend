import type { Prisma } from '../../generated/prisma/client'
import config from '../configs/config'
import AppError from '../error/AppError'
import { assertAdminCanContactProfile } from '../utils/adminOutreachAccess'
import { writeAuditLog } from '../utils/auditLog'
import authUtils from '../utils/auth.utils'
import { prisma } from '../utils/prisma'
import type { PublicViewerIdentity } from '../utils/publicVisitor'
import {
  directCardOwnerId,
  exactOwnerPushProfileIds,
  matchesDirectOwnerAnnouncement,
  userMatchesSpecificAnnouncement,
} from '../utils/pushAudience'
import type { SmsTopic } from '../utils/smsMessage'
import type {
  AnnouncementKind,
  AnnouncementStatus,
  AnnouncementTargetType,
  AnnouncementType,
  CreateAnnouncementInput,
  ListAnnouncementsQuery,
  UpdateAnnouncementInput,
} from '../zodValidation/announcement.zod'
import pushService from './push.service'
import smsService from './sms.service'

type Actor = { id: string; email: string; name?: string | null }

type AnnouncementRow = {
  id: string
  kind: string
  type: string
  title: string
  body: string
  status: string
  targetType: string
  targetEmails: string[]
  startsAt: Date | null
  endsAt: Date | null
  meta: Prisma.JsonValue | null
  createdById: string | null
  createdAt: Date
  updatedAt: Date
}

function defaultTitle(type: AnnouncementType): string {
  if (type === 'warning') return 'Warning notice'
  if (type === 'success') return 'Success notice'
  return 'Info announcement'
}

function resolveKind(type: AnnouncementType, kind?: AnnouncementKind): AnnouncementKind {
  if (kind) return kind
  return type === 'warning' ? 'warning' : 'announcement'
}

function serializeAnnouncement(row: AnnouncementRow) {
  return {
    id: row.id,
    kind: row.kind as AnnouncementKind,
    type: row.type as AnnouncementType,
    title: row.title,
    body: row.body,
    status: row.status as AnnouncementStatus,
    targetType: row.targetType as AnnouncementTargetType,
    targetEmails: row.targetEmails,
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    meta:
      row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta)
        ? (row.meta as Record<string, string>)
        : undefined,
    createdById: row.createdById ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function archiveActiveAllBanners(tx: Prisma.TransactionClient, exceptId?: string) {
  await tx.announcement.updateMany({
    where: {
      status: 'active',
      targetType: 'all',
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    data: { status: 'archived' },
  })
}

/** Archive active specific-targeted notices that overlap emails or the same profileId in meta. */
async function archiveOverlappingSpecificBanners(
  tx: Prisma.TransactionClient,
  opts: { emails: string[]; profileId?: string; exceptId?: string }
) {
  const emailSet = new Set(opts.emails.map((e) => e.toLowerCase()))
  const activeSpecific = await tx.announcement.findMany({
    where: {
      status: 'active',
      targetType: 'specific',
      ...(opts.exceptId ? { id: { not: opts.exceptId } } : {}),
    },
    select: { id: true, targetEmails: true, meta: true },
  })

  const toArchive = activeSpecific
    .filter((row) => {
      if (isBirthdayNotice(row.meta)) return false
      if (row.targetEmails.some((e) => emailSet.has(e.toLowerCase()))) return true
      if (opts.profileId && row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta)) {
        const meta = row.meta as Record<string, unknown>
        return meta.profileId === opts.profileId
      }
      return false
    })
    .map((row) => row.id)

  if (toArchive.length) {
    await tx.announcement.updateMany({
      where: { id: { in: toArchive } },
      data: { status: 'archived' },
    })
  }
}

function metaRecord(
  meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined
): Record<string, unknown> | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
  return meta as Record<string, unknown>
}

function profileIdFromMeta(
  meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined
): string | undefined {
  const profileId = metaRecord(meta)?.profileId
  return typeof profileId === 'string' && profileId.trim() ? profileId.trim() : undefined
}

function isChannelInbox(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): boolean {
  return metaRecord(meta)?.channel === 'inbox'
}

function isBackofficeOnly(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): boolean {
  const flag = metaRecord(meta)?.onlyBackoffice
  return flag === '1' || flag === true || flag === 1
}

function isInboxOnly(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): boolean {
  // Personal inbox rows are not banners. "Only backoffice" is still a banner, just not public.
  return isChannelInbox(meta)
}

/** Admin publish aimed at one card: public card + backoffice, or backoffice only. */
function isAdminCardAnnouncement(row: { targetType: string; meta: Prisma.JsonValue | null }): boolean {
  if (row.targetType !== 'specific' || isChannelInbox(row.meta)) return false
  if (!profileIdFromMeta(row.meta)) return false
  return isShowPublic(row.meta) || isBackofficeOnly(row.meta)
}

function isShowPublic(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): boolean {
  const flag = metaRecord(meta)?.showPublic
  return flag === '1' || flag === true || flag === 1
}

function wantsSendPush(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): boolean {
  const m = metaRecord(meta)
  if (!m) return false
  if (m.sendPush === '0' || m.sendPush === false || m.sendPush === 0) return false
  if (m.sendPush === '1' || m.sendPush === true || m.sendPush === 1) return true
  if ('sendPush' in m) return true
  const sendTo = m.sendTo
  return typeof sendTo === 'string' && sendTo.includes('push')
}

function smsTopicFromMeta(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): SmsTopic {
  const kind = String(metaRecord(meta)?.kind || '')
  if (kind === 'birthday') return 'Birthday'
  if (kind === 'special_day') return 'Special day'
  if (kind === 'special_message') return 'Special message'
  return 'Notice'
}

function queueAnnouncementSms(row: {
  status: string
  title: string
  body: string
  targetType: string
  targetEmails: string[]
  meta: Prisma.JsonValue | null
}) {
  if (row.status !== 'active') return
  if (isBirthdayNotice(row.meta)) return
  // Inbox / backoffice-only: never SMS public saved contacts or every card phone.
  if (isInboxOnly(row.meta) && !isShowPublic(row.meta)) return
  const detail = `${row.title}. ${row.body}`.replace(/\s+/g, ' ').trim().slice(0, 180)
  const topic = smsTopicFromMeta(row.meta)
  const showPublic = isShowPublic(row.meta)

  if (row.targetType === 'specific') {
    // Owner/target emails only — never fan out to guest saver phones unless public.
    if (row.targetEmails.length) {
      void smsService.notifyPhonesForEmails(row.targetEmails, topic, detail, '', '')
      return
    }
    const profileId = profileIdFromMeta(row.meta)
    if (profileId && (showPublic || !isInboxOnly(row.meta))) {
      void smsService.notifyProfilePhone(profileId, topic, detail)
    }
    return
  }

  // Global SMS only for explicitly public announcements (never backoffice-only).
  if (row.targetType === 'all' && showPublic) {
    void smsService.notifyGlobalCardPhones(detail, topic)
  }
}

function isBirthdayNotice(meta: CreateAnnouncementInput['meta'] | Prisma.JsonValue | null | undefined): boolean {
  return metaRecord(meta)?.kind === 'birthday'
}

const LOCK_ACTIONS = new Set(['paused', 'suspended'])

/** Archive pause/suspend banners for a user account or a specific card. */
const archiveLockNotices = async (opts: { userId?: string; profileId?: string }) => {
  const userId = opts.userId?.trim()
  const profileId = opts.profileId?.trim()
  if (!userId && !profileId) return { archivedCount: 0 }

  const activeSpecific = await prisma.announcement.findMany({
    where: { status: 'active', targetType: 'specific' },
    select: { id: true, meta: true },
  })

  const toArchive = activeSpecific
    .filter((row) => {
      const meta = metaRecord(row.meta)
      if (!meta) return false
      const action = typeof meta.action === 'string' ? meta.action : ''
      if (!LOCK_ACTIONS.has(action)) return false
      if (userId && meta.userId === userId) return true
      if (profileId && meta.profileId === profileId) return true
      return false
    })
    .map((row) => row.id)

  if (toArchive.length) {
    await prisma.announcement.updateMany({
      where: { id: { in: toArchive } },
      data: { status: 'archived' },
    })
  }

  return { archivedCount: toArchive.length }
}

function normalizeEmails(emails?: string[]): string[] {
  if (!emails?.length) return []
  return [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]
}

type ViewerAnnouncementKind = 'global' | 'team_notice'

async function isAnnouncementSuppressed(
  kind: ViewerAnnouncementKind,
  announcementId: string,
  profileId: string,
  viewer?: PublicViewerIdentity
): Promise<boolean> {
  if (!viewer?.browserKey) return false

  const now = new Date()
  type ViewerStateRow = { dismissedAt: Date | null; suppressUntil: Date | null } | null
  const viewerState = (
    prisma as unknown as {
      announcementViewerState: { findFirst: (args: unknown) => Promise<ViewerStateRow> }
    }
  ).announcementViewerState

  const row = await viewerState.findFirst({
    where: {
      announcementType: kind,
      announcementId,
      profileId,
      OR: [{ browserKey: viewer.browserKey }, ...(viewer.visitorId ? [{ visitorId: viewer.visitorId }] : [])],
    },
    orderBy: { updatedAt: 'desc' },
  })

  if (!row) return false
  if (row.dismissedAt) return true
  if (row.suppressUntil && row.suppressUntil > now) return true
  return false
}

async function writeAnnouncementViewerState(opts: {
  kind: ViewerAnnouncementKind
  announcementId: string
  profileId: string
  viewer: PublicViewerIdentity
  dismissedAt?: Date | null
  suppressUntil?: Date | null
}) {
  const viewerState = (
    prisma as unknown as { announcementViewerState: { upsert: (args: unknown) => Promise<unknown> } }
  ).announcementViewerState

  await viewerState.upsert({
    where: {
      announcementType_announcementId_browserKey: {
        announcementType: opts.kind,
        announcementId: opts.announcementId,
        browserKey: opts.viewer.browserKey,
      },
    },
    create: {
      announcementType: opts.kind,
      announcementId: opts.announcementId,
      profileId: opts.profileId,
      visitorId: opts.viewer.visitorId,
      browserKey: opts.viewer.browserKey,
      dismissedAt: opts.dismissedAt ?? null,
      suppressUntil: opts.suppressUntil ?? null,
    },
    update: {
      profileId: opts.profileId,
      visitorId: opts.viewer.visitorId ?? undefined,
      dismissedAt: opts.dismissedAt ?? null,
      suppressUntil: opts.suppressUntil ?? null,
    },
  })
}

const list = async (query: ListAnnouncementsQuery) => {
  const where: Prisma.AnnouncementWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.kind ? { kind: query.kind } : {}),
  }

  const [total, activeCount, rows] = await Promise.all([
    prisma.announcement.count({ where }),
    prisma.announcement.count({
      where: { status: 'active' },
    }),
    prisma.announcement.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: query.skip,
      take: query.limit,
    }),
  ])

  return {
    items: rows.filter((row) => !isBirthdayNotice(row.meta)).map(serializeAnnouncement),
    total,
    skip: query.skip,
    limit: query.limit,
    activeCount,
  }
}

const getOne = async (id: string) => {
  const row = await prisma.announcement.findUnique({ where: { id } })
  if (!row) throw new AppError(404, 'Announcement not found')
  return serializeAnnouncement(row)
}

const create = async (actor: Actor, input: CreateAnnouncementInput) => {
  const type = input.type
  const kind = resolveKind(type, input.kind)
  const title = input.title?.trim() || defaultTitle(type)
  const targetType = input.targetType ?? 'all'
  const targetEmails = targetType === 'specific' ? normalizeEmails(input.targetEmails) : []
  const status = input.status ?? 'active'
  const profileId = profileIdFromMeta(input.meta)

  const inboxOnly = isInboxOnly(input.meta)

  // Public / outreach banners may require admin-to-card outreach checks.
  // Operational inbox (system return-view, lead alerts, etc.) must never be blocked.
  if (profileId && !isShowPublic(input.meta) && !inboxOnly) {
    await assertAdminCanContactProfile(actor.id, profileId)
  }

  const row = await prisma.$transaction(async (tx) => {
    if (status === 'active' && !inboxOnly) {
      if (targetType === 'all') {
        await archiveActiveAllBanners(tx)
      } else {
        await archiveOverlappingSpecificBanners(tx, { emails: targetEmails, profileId })
      }
    }

    return tx.announcement.create({
      data: {
        kind,
        type,
        title,
        body: input.body.trim(),
        status,
        targetType,
        targetEmails,
        startsAt: input.startsAt ?? null,
        endsAt: input.endsAt ?? null,
        meta: input.meta ?? undefined,
        createdById: actor.id,
      },
    })
  })

  await writeAuditLog({
    action:
      targetType === 'specific'
        ? status === 'active'
          ? 'Card Backoffice Notice Published'
          : 'Card Backoffice Notice Created'
        : status === 'active'
          ? 'Global Announcement Published'
          : 'Global Announcement Created',
    details: `Pushed [${type}] to ${
      targetType === 'all' ? 'all users' : `specific emails (${targetEmails.join(', ')})`
    }`,
    type: 'create',
    actor: actor.name || actor.email,
    actorId: actor.id,
    meta: { announcementId: row.id, kind, type, status, targetType, profileId: profileId || '' },
  })

  queueAnnouncementSms(row)

  // Background Web Push:
  // - showPublic + sendPush → subscribers / savers (public-facing)
  // - sendPush without showPublic → owner/target profiles only (inbox/banner companion)
  try {
    const meta = input.meta ?? {}
    const showPublic = isShowPublic(meta)
    // Matrix §8.F / §18.1 #4 — back-office-only / inbox: never browser-push (public or owner).
    const pushRequested = wantsSendPush(meta) && showPublic && !isInboxOnly(meta)

    if (pushRequested) {
      void (async () => {
        try {
          const profileIds = new Set<string>()
          const metaObj = metaRecord(meta)
          const includeCorporateTeam = metaObj?.includeCorporateTeam === '1' || metaObj?.corporateTeam === '1'
          const inboxPersonal = isInboxOnly(meta)

          if (profileId) {
            // Card-scoped: exact target card only — never email-match sibling / member cards.
            for (const id of exactOwnerPushProfileIds({ primaryProfileId: profileId })) {
              profileIds.add(id)
            }
          } else if (targetType === 'specific' && targetEmails.length && !inboxPersonal) {
            // Non-card specific (rare): email match. Inbox personal uses meta.userId below.
            for (const matchedId of await pushService.profileIdsMatchingEmails(targetEmails)) {
              profileIds.add(matchedId)
            }
          }

          // Personal inbox without a card id → direct owner cards for that login only.
          const metaUserId = typeof metaObj?.userId === 'string' ? metaObj.userId.trim() : ''
          if (!profileId && metaUserId) {
            const owned = await prisma.profile.findMany({
              where: { userId: metaUserId },
              select: { id: true },
              take: 20,
            })
            for (const p of owned) profileIds.add(p.id)
          }

          // Corporate owner global/team blast → every card linked under this company user.
          // Personal wishes / card-scoped inbox never set includeCorporateTeam.
          if (includeCorporateTeam || (targetType === 'all' && !showPublic)) {
            const actorUser = await prisma.user.findUnique({
              where: { id: actor.id },
              select: { role: true },
            })
            const isCorporateOwner = actorUser?.role === 'CORPORATE_OWNER'
            if (includeCorporateTeam || isCorporateOwner) {
              const teamCards = await prisma.profile.findMany({
                where: { companyUserId: actor.id },
                select: { id: true },
                take: 500,
              })
              for (const p of teamCards) profileIds.add(p.id)
            }
          }

          // Global public: every active subscription.
          // Backoffice-only global: never fan browser push to all owners/followers —
          // staff get email + in-app banner (Rule B: no admin browser push).
          if (targetType === 'all' && showPublic) {
            const subs = await prisma.pushSubscription.findMany({
              where: { isActive: true },
              select: { profileId: true },
            })
            for (const s of subs) profileIds.add(s.profileId)
          }

          const payloadPartial = {
            title: row.title || defaultTitle(row.type as AnnouncementType),
            body: row.body,
            type: 'announcement_updates',
          }

          // Public announcements → owners + opted-in push subscribers on those cards.
          // Save-contact is not required for Web Push (subscription alone).
          // Backoffice / personal inbox → owner devices only (never followers).
          const audiences = showPublic ? (['followers', 'owners'] as const) : (['owners'] as const)
          const seenEndpoints = new Set<string>()

          for (const pid of profileIds) {
            for (const audience of audiences) {
              await pushService.sendToProfile(pid, payloadPartial, {
                audience,
                allowPrivate: true,
                seenEndpoints,
              })
            }
          }

          // Global email: public → all accounts; backoffice-only → staff admins only (never public contacts).
          if (targetType === 'all' && config.ZOHO_EMAIL_USER && config.ZOHO_EMAIL_PASSWORD) {
            const users = await prisma.user.findMany({
              where: showPublic
                ? { deletedAt: null, NOT: { email: '' } }
                : { deletedAt: null, NOT: { email: '' }, role: { in: ['SUPER_ADMIN', 'ADMIN'] } },
              select: { email: true },
              take: 5000,
            })
            const subject = row.title || defaultTitle(row.type as AnnouncementType)
            const html = `<div style="font-family:sans-serif;line-height:1.5"><p>${row.body
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/\n/g, '<br/>')}</p><p>vBiz Me</p></div>`
            const emails = [...new Set(users.map((u) => (u.email || '').trim().toLowerCase()).filter(Boolean))]
            await Promise.all(
              emails.map((email) => authUtils.sendEmail({ receiverMail: email, subject, html }).catch(() => undefined))
            )
          }

          // Guest email blast only for public-facing specific card notices.
          if (showPublic && profileId && targetType === 'specific') {
            const [guests, contacts] = await Promise.all([
              prisma.guestUserData.findMany({
                where: { profileId, email: { not: null } },
                select: { email: true },
              }),
              prisma.contact.findMany({
                where: { profileId, email: { not: null } },
                select: { email: true },
              }),
            ])
            const saverEmails = [
              ...new Set(
                [...guests, ...contacts]
                  .map((r) => (r.email || '').trim().toLowerCase())
                  .filter(Boolean)
                  .filter((email) => !targetEmails.map((e) => e.toLowerCase()).includes(email))
              ),
            ]
            const subject = row.title || defaultTitle(row.type as AnnouncementType)
            const html = `<div style="font-family:sans-serif;line-height:1.5"><p>${row.body
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;')
              .replace(/\n/g, '<br/>')}</p></div>`
            await Promise.all(
              saverEmails.map((email) =>
                authUtils.sendEmail({ receiverMail: email, subject, html }).catch(() => undefined)
              )
            )
          }
        } catch {
          /* swallow background errors */
        }
      })()
    }
  } catch {
    /* ignore */
  }

  return serializeAnnouncement(row)
}

const update = async (id: string, actor: Actor, input: UpdateAnnouncementInput) => {
  const existing = await prisma.announcement.findUnique({ where: { id } })
  if (!existing) throw new AppError(404, 'Announcement not found')

  const nextType = (input.type ?? existing.type) as AnnouncementType
  const nextKind = resolveKind(nextType, input.kind ?? (existing.kind as AnnouncementKind))
  const nextTargetType = (input.targetType ?? existing.targetType) as AnnouncementTargetType
  const nextEmails =
    input.targetEmails !== undefined
      ? nextTargetType === 'specific'
        ? normalizeEmails(input.targetEmails)
        : []
      : nextTargetType === 'specific'
        ? existing.targetEmails
        : []
  const nextStatus = (input.status ?? existing.status) as AnnouncementStatus

  const profileId = profileIdFromMeta(input.meta ?? existing.meta)
  if (nextTargetType === 'specific' && nextEmails.length === 0 && !profileId) {
    throw new AppError(400, 'At least one target email is required when targetType is specific')
  }

  const inboxOnly = isInboxOnly(input.meta ?? existing.meta)
  if (profileId && !isShowPublic(input.meta ?? existing.meta) && !inboxOnly) {
    await assertAdminCanContactProfile(actor.id, profileId)
  }

  const row = await prisma.$transaction(async (tx) => {
    if (nextStatus === 'active' && existing.status !== 'active' && !inboxOnly) {
      if (nextTargetType === 'all') {
        await archiveActiveAllBanners(tx, id)
      } else {
        await archiveOverlappingSpecificBanners(tx, {
          emails: nextEmails,
          profileId: profileIdFromMeta(input.meta ?? existing.meta),
          exceptId: id,
        })
      }
    }

    return tx.announcement.update({
      where: { id },
      data: {
        ...(input.kind !== undefined || input.type !== undefined ? { kind: nextKind } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.title !== undefined ? { title: input.title.trim() } : {}),
        ...(input.body !== undefined ? { body: input.body.trim() } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.targetType !== undefined ? { targetType: input.targetType } : {}),
        ...(input.targetEmails !== undefined || input.targetType !== undefined ? { targetEmails: nextEmails } : {}),
        ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
        ...(input.endsAt !== undefined ? { endsAt: input.endsAt } : {}),
        ...(input.meta !== undefined ? { meta: input.meta ?? undefined } : {}),
      },
    })
  })

  await writeAuditLog({
    action: 'Global Announcement Updated',
    details: `${existing.title}: status → ${row.status}`,
    type: input.status !== undefined && input.status !== existing.status ? 'status' : 'update',
    actor: actor.name || actor.email,
    actorId: actor.id,
    meta: { announcementId: row.id, status: row.status },
  })

  if (existing.status !== 'active' && row.status === 'active') queueAnnouncementSms(row)

  return serializeAnnouncement(row)
}

const remove = async (id: string, actor: Actor) => {
  const existing = await prisma.announcement.findUnique({ where: { id } })
  if (!existing) throw new AppError(404, 'Announcement not found')

  await prisma.announcement.delete({ where: { id } })

  await writeAuditLog({
    action: 'Global Announcement Deleted',
    details: existing.title,
    type: 'delete',
    actor: actor.name || actor.email,
    actorId: actor.id,
    meta: { announcementId: id },
  })

  return { id }
}

const clearLive = async (actor: Actor) => {
  // Clear only the one platform-wide banner. Single-card TeamNotice banners stay.
  const active = await prisma.announcement.findMany({
    where: { status: 'active', targetType: 'all' },
    select: { id: true, meta: true },
  })
  const announcementIds = active.filter((row) => !isInboxOnly(row.meta)).map((row) => row.id)

  if (announcementIds.length) {
    await prisma.announcement.updateMany({
      where: { id: { in: announcementIds } },
      data: { status: 'archived' },
    })
  }

  await writeAuditLog({
    action: 'Global Banner Cleared',
    details: `Archived ${announcementIds.length} global announcement banner(s)`,
    type: 'status',
    actor: actor.name || actor.email,
    actorId: actor.id,
    meta: {
      clearedCount: announcementIds.length,
      announcementCount: announcementIds.length,
    },
  })

  return { clearedCount: announcementIds.length }
}

const getActiveForUser = async (user: { id: string; email: string; role?: string }) => {
  const now = new Date()
  const email = user.email.trim().toLowerCase()
  const userId = user.id.trim()

  const liveWindow = {
    status: 'active' as const,
    AND: [
      { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
      { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
    ],
  }
  const [candidates, globalCandidates, ownedProfiles] = await Promise.all([
    prisma.announcement.findMany({
      where: liveWindow,
      orderBy: { createdAt: 'desc' },
      take: 40,
    }),
    prisma.announcement.findMany({
      where: { ...liveWindow, targetType: 'all' },
      orderBy: { createdAt: 'desc' },
      take: 5,
    }),
    prisma.profile.findMany({
      // Direct-owned cards + corporate-linked member cards (companyUserId = this login).
      where: { OR: [{ userId }, { companyUserId: userId }] },
      select: { id: true, userId: true, companyUserId: true },
    }),
  ])

  const ownedProfileIds = ownedProfiles.map((profile) => profile.id)
  const directProfileIds = ownedProfiles
    .filter((profile) => directCardOwnerId(profile) === userId)
    .map((profile) => profile.id)

  const matchesIdentity = (row: AnnouncementRow) => {
    if (row.targetType !== 'specific') return false
    const meta = metaRecord(row.meta)
    const metaUserId = typeof meta?.userId === 'string' ? meta.userId : null
    const metaProfileId = typeof meta?.profileId === 'string' ? meta.profileId : null
    return userMatchesSpecificAnnouncement({
      userId,
      userEmail: email,
      targetEmails: row.targetEmails,
      metaUserId,
      metaProfileId,
      ownedProfileIds,
    })
  }

  const inbox = candidates
    .filter((row) => matchesIdentity(row) && !isAdminCardAnnouncement(row))
    .map(serializeAnnouncement)

  // Global banner is for every signed-in user, including a back-office-only one.
  // A specific card announcement never replaces it.
  const bannerRow = globalCandidates.find((row) => !isChannelInbox(row.meta))
  const cardRows = directProfileIds.length
    ? await prisma.announcement.findMany({
        where: {
          ...liveWindow,
          targetType: 'specific',
          OR: directProfileIds.map((profileId) => ({
            meta: { path: ['profileId'], equals: profileId },
          })),
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
      })
    : []
  const cardBanners = cardRows
    .filter((row) =>
      matchesDirectOwnerAnnouncement({
        profileId: profileIdFromMeta(row.meta),
        directProfileIds,
      })
    )
    .filter((row) => isAdminCardAnnouncement(row) || (!isChannelInbox(row.meta) && isShowPublic(row.meta)))
    .map(serializeAnnouncement)

  return {
    banner: bannerRow ? serializeAnnouncement(bannerRow) : null,
    inbox,
    cardBanners,
  }
}

const getActiveForPublicCard = async (profileId: string, viewer?: PublicViewerIdentity) => {
  const id = profileId.trim()
  if (!id) return { global: null, specific: null }

  const profile = await prisma.profile.findUnique({
    where: { id },
    select: { id: true },
  })

  const now = new Date()
  const liveWindow = {
    status: 'active' as const,
    AND: [
      { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
      { OR: [{ endsAt: null }, { endsAt: { gte: now } }] },
    ],
  }
  const isPublicBanner = (row: AnnouncementRow) =>
    isShowPublic(row.meta) && !isBackofficeOnly(row.meta) && !isChannelInbox(row.meta)

  const [globalCandidates, targetedSpecific] = await Promise.all([
    prisma.announcement.findMany({
      where: { ...liveWindow, targetType: 'all' },
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
    profile
      ? prisma.announcement.findMany({
          where: {
            ...liveWindow,
            targetType: 'specific',
            meta: { path: ['profileId'], equals: id },
          },
          orderBy: { createdAt: 'desc' },
          take: 10,
        })
      : Promise.resolve([]),
  ])

  let specificCandidates = targetedSpecific
  if (profile && !specificCandidates.some((row) => isPublicBanner(row) && profileIdFromMeta(row.meta) === id)) {
    const recentSpecific = await prisma.announcement.findMany({
      where: { ...liveWindow, targetType: 'specific' },
      orderBy: { createdAt: 'desc' },
      take: 40,
    })
    specificCandidates = recentSpecific.filter((row) => profileIdFromMeta(row.meta) === id)
  }

  const globalRow = globalCandidates.find((row) => isPublicBanner(row))
  const specificRow = specificCandidates.find((row) => isPublicBanner(row) && profileIdFromMeta(row.meta) === id)

  const globalBanner =
    globalRow && !(await isAnnouncementSuppressed('global', globalRow.id, id, viewer))
      ? serializeAnnouncement(globalRow)
      : null
  const specificBanner =
    specificRow && !(await isAnnouncementSuppressed('global', specificRow.id, id, viewer))
      ? serializeAnnouncement(specificRow)
      : null

  return { global: globalBanner, specific: specificBanner }
}

const dismissPublicAnnouncement = async (opts: {
  profileId: string
  announcementId: string
  viewer: PublicViewerIdentity
}) => {
  const profileId = opts.profileId.trim()
  const announcementId = opts.announcementId.trim()
  if (!profileId || !announcementId) throw new AppError(400, 'profileId and announcementId are required')

  const announcement = await prisma.announcement.findFirst({
    where: { id: announcementId, status: 'active' },
    select: { id: true },
  })
  if (!announcement) throw new AppError(404, 'Announcement not found')

  await writeAnnouncementViewerState({
    kind: 'global',
    announcementId,
    profileId,
    viewer: opts.viewer,
    dismissedAt: new Date(),
    suppressUntil: null,
  })

  return { id: announcementId, dismissed: true }
}

/** Remove the owner-inbox companion created by an admin card notice. */
const archiveCardNotices = async (profileId: string) => {
  const active = await prisma.announcement.findMany({
    where: { status: 'active', targetType: 'specific' },
    select: { id: true, meta: true },
  })
  const ids = active
    .filter((row) => {
      const meta = metaRecord(row.meta)
      return meta?.source === 'card_notice' && meta.profileId === profileId
    })
    .map((row) => row.id)
  if (ids.length) {
    await prisma.announcement.updateMany({ where: { id: { in: ids } }, data: { status: 'archived' } })
  }
  return { archivedCount: ids.length }
}

const announcementService = {
  list,
  getOne,
  create,
  update,
  remove,
  clearLive,
  archiveLockNotices,
  archiveCardNotices,
  getActiveForUser,
  getActiveForPublicCard,
  dismissPublicAnnouncement,
}

export default announcementService
