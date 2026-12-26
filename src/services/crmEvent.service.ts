import type { Prisma } from '../../generated/prisma/client'
import AppError from '../error/AppError'
import { writeAuditLog } from '../utils/auditLog'
import { guestSaveCrmContactableWhere } from '../utils/crmLeadOrigin'
import {
  assertRequestedProfileInScope,
  isProfileIdInCrmScope,
  type CrmAccessContext,
  type CrmActor,
} from '../utils/crmScope'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import { collectProfileNotificationEmails } from '../utils/profileNotificationEmails'
import { buildOwnerItemPath } from '../utils/pushOwnerDeepLink'
import {
  DEFAULT_CAMPAIGN_TIMEZONE,
  isValidScheduleTime,
  normalizeIanaTimeZone,
  zonedNowDateTime,
} from '../utils/scheduleTimezone'
import type {
  CreateCrmEventInput,
  CrmEventAttachmentInput,
  CrmEventScope,
  CrmEventStatus,
  ListCrmEventsQuery,
  UpdateCrmEventInput,
} from '../zodValidation/crmEvent.zod'
import calendarIntegrationService from './calendarIntegration.service'
import { armCrmWish, cancelCrmWishTimer } from './crmWishScheduler'
import exactOwnerNotifyService from './exactOwnerNotify.service'
import { computeStartsAt } from './meeting.service'

type CrmEventRow = {
  id: string
  host: string
  type: string
  date: string
  time: string
  startsAt: Date
  timezone?: string | null
  status: string
  description: string | null
  scope: string
  profileId: string | null
  groupProfileIds: Prisma.JsonValue | null
  attachments: Prisma.JsonValue | null
  recipientEmail: string | null
  recipientName: string | null
  guestUserDataId?: string | null
  recipientLeadIds?: Prisma.JsonValue | null
  createdById: string | null
  googleEventId: string | null
  meetLink: string | null
  createdAt: Date
  updatedAt: Date
  reminderSentAt?: Date | null
}

export type CrmEventAttachment = {
  url: string
  fileName: string
  mimeType?: string | null
  publicId?: string | null
  resourceType?: 'image' | 'video' | 'audio' | null
}

function parseGroupProfileIds(value: Prisma.JsonValue | null | undefined): string[] {
  if (!value) return []
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry || '').trim()).filter(Boolean)
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((entry) => String(entry || '').trim()).filter(Boolean)
      }
    } catch {
      return []
    }
  }
  return []
}

function parseAttachments(value: Prisma.JsonValue | null | undefined): CrmEventAttachment[] {
  if (!value) return []
  if (!Array.isArray(value)) return []
  const out: CrmEventAttachment[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const row = entry as Record<string, unknown>
    const url = typeof row.url === 'string' ? row.url.trim() : ''
    const fileName = typeof row.fileName === 'string' ? row.fileName.trim() : ''
    if (!url || !fileName) continue
    const resourceType =
      row.resourceType === 'image' || row.resourceType === 'video' || row.resourceType === 'audio'
        ? row.resourceType
        : null
    out.push({
      url,
      fileName,
      mimeType: typeof row.mimeType === 'string' ? row.mimeType : null,
      publicId: typeof row.publicId === 'string' ? row.publicId : null,
      resourceType,
    })
  }
  return out
}

function normalizeAttachments(items: CrmEventAttachmentInput[] | undefined): CrmEventAttachment[] {
  if (!items?.length) return []
  return items.map((item) => ({
    url: item.url,
    fileName: item.fileName,
    mimeType: item.mimeType ?? null,
    publicId: item.publicId ?? null,
    resourceType: item.resourceType ?? null,
  }))
}

function resolveCreateScope(input: CreateCrmEventInput): CrmEventScope {
  return input.scope ?? (input.profileId ? 'one_to_one' : 'global')
}

async function resolveGroupProfileIds(input: CreateCrmEventInput): Promise<string[]> {
  const explicit = (input.groupProfileIds || []).map((id) => id.trim()).filter(Boolean)
  if (explicit.length) return [...new Set(explicit)]

  const companyUserId = input.companyUserId?.trim()
  if (!companyUserId) return []

  // Owner card + every linked member card (companyUserId OR userId = corporate parent).
  const profiles = await prisma.profile.findMany({
    where: { OR: [{ companyUserId }, { userId: companyUserId }] },
    select: { id: true },
  })
  return profiles.map((profile) => profile.id)
}

function parseRecipientLeadIds(value: Prisma.JsonValue | null | undefined): string[] {
  if (!value) return []
  if (Array.isArray(value)) return value.map((entry) => String(entry || '').trim()).filter(Boolean)
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      if (Array.isArray(parsed)) return parsed.map((entry) => String(entry || '').trim()).filter(Boolean)
    } catch {
      return []
    }
  }
  return []
}

async function normalizeCreateInput(input: CreateCrmEventInput) {
  const scope = resolveCreateScope(input)
  const groupProfileIds = scope === 'group' ? await resolveGroupProfileIds(input) : []
  const explicitLeads = [
    ...new Set(
      [...(input.recipientLeadIds || []), ...(input.recipientLeadIds?.length ? [] : [input.guestUserDataId || ''])]
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ]
  const hasLeadTargets = explicitLeads.length > 0

  // Grouped wish may target leads without corporate card fan-out.
  if (scope === 'group' && !groupProfileIds.length && !hasLeadTargets) {
    throw new AppError(400, 'Grouped wish requires at least one selected CRM lead')
  }

  return {
    scope,
    profileId:
      scope === 'one_to_one'
        ? (input.profileId ?? null)
        : scope === 'group'
          ? (input.profileId ?? groupProfileIds[0] ?? null)
          : (input.profileId ?? null),
    groupProfileIds: scope === 'group' ? groupProfileIds : [],
    explicitLeadIds: explicitLeads,
  }
}

/**
 * Who receives a wish. Every send type works inside ONE card's CRM:
 * - one_to_one ("One lead"): exactly the lead that was picked. Never falls back to the card's leads
 *   (that fallback sent a "single" wish to every lead of the card).
 * - group ("Selected leads"): exactly the picked leads, all from that card.
 * - global ("All leads"): every contactable lead of the selected card, never the whole CRM.
 */
export function wishCardForGlobal(access: CrmAccessContext, profileId: string | null | undefined): string | null {
  const picked = profileId?.trim()
  if (picked) return picked
  // Older clients (iPhone app) send no card: fine when the account has exactly one card.
  if (access.profileIds && access.profileIds.length === 1) return access.profileIds[0] ?? null
  return null
}

async function resolveWishLeadIds(
  access: CrmAccessContext,
  normalized: Awaited<ReturnType<typeof normalizeCreateInput>>,
  _input: CreateCrmEventInput
): Promise<string[]> {
  if (normalized.scope === 'global') {
    const cardId = wishCardForGlobal(access, normalized.profileId)
    if (!cardId) throw new AppError(400, 'Pick the card whose leads should receive this wish')
    if (!isProfileIdInCrmScope(access, cardId)) {
      throw new AppError(403, 'You can only create wishes for cards in your CRM scope')
    }
    const ids: string[] = []
    let cursor: string | undefined
    while (ids.length < 5000) {
      const batch = await prisma.guestUserData.findMany({
        where: { profileId: cardId, ...guestSaveCrmContactableWhere() },
        select: { id: true },
        take: 500,
        orderBy: { id: 'asc' },
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      })
      for (const lead of batch) ids.push(lead.id)
      if (batch.length < 500) break
      cursor = batch[batch.length - 1]?.id
      if (!cursor) break
    }
    return ids
  }

  const picked = normalized.explicitLeadIds
  if (!picked.length) {
    throw new AppError(
      400,
      normalized.scope === 'one_to_one' ? 'Pick the lead who should receive this wish' : 'Pick at least one lead'
    )
  }
  if (normalized.scope === 'one_to_one' && picked.length > 1) {
    throw new AppError(400, 'A single wish goes to one lead. Use "Selected leads" for more than one.')
  }

  const leads = await prisma.guestUserData.findMany({
    where: {
      id: { in: picked },
      ...(access.profileIds === null ? {} : { profileId: { in: access.profileIds } }),
      // Leads must belong to the card the wish is for.
      ...(normalized.profileId ? { profileId: normalized.profileId } : {}),
      ...guestSaveCrmContactableWhere(),
    },
    select: { id: true },
  })
  if (!leads.length) throw new AppError(400, 'No valid CRM leads selected for this wish')
  return leads.map((lead) => lead.id)
}

async function assertCanCreateEvent(
  _actor: CrmActor,
  access: CrmAccessContext,
  normalized: Awaited<ReturnType<typeof normalizeCreateInput>>
) {
  // Global wish = all leads in the actor's CRM scope (admin / corporate / single).
  const targetProfileIds =
    normalized.scope === 'group' ? normalized.groupProfileIds : normalized.profileId ? [normalized.profileId] : []

  for (const profileId of targetProfileIds) {
    if (!isProfileIdInCrmScope(access, profileId)) {
      throw new AppError(403, 'You can only create wishes for cards in your CRM scope')
    }
  }

  // No admin-outreach card-owner rule here: a wish goes to the card's LEADS (the people in the
  // CRM list), not to the card owner. Staff already see every lead in their CRM, and blocking
  // portfolio / team-member cards returned 403 for admins sending from the admin CRM.
}

function serializeCrmEvent(row: CrmEventRow) {
  return {
    id: row.id,
    host: row.host,
    type: row.type,
    date: row.date,
    time: row.time,
    startsAt: row.startsAt.toISOString(),
    timezone: row.timezone || DEFAULT_CAMPAIGN_TIMEZONE,
    /** When the wish actually went out (null = still waiting). */
    sentAt: row.reminderSentAt ? row.reminderSentAt.toISOString() : null,
    status: row.status as CrmEventStatus,
    description: row.description,
    scope: row.scope as CrmEventScope,
    profileId: row.profileId,
    groupProfileIds: parseGroupProfileIds(row.groupProfileIds),
    attachments: parseAttachments(row.attachments),
    recipientEmail: row.recipientEmail,
    recipientName: row.recipientName,
    guestUserDataId: row.guestUserDataId ?? null,
    recipientLeadIds: parseRecipientLeadIds(row.recipientLeadIds),
    googleEventId: row.googleEventId,
    meetLink: row.meetLink,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function resolveOptionalGuestUserDataId(
  guestUserDataId: string | null | undefined,
  access: CrmAccessContext
): Promise<{ id: string; profileId: string } | null> {
  const id = guestUserDataId?.trim()
  if (!id) return null
  const lead = await prisma.guestUserData.findUnique({
    where: { id },
    select: { id: true, profileId: true },
  })
  if (!lead) throw new AppError(404, 'Lead not found')
  // Corporate owners may attach a lead from any linked card in their CRM pool.
  // Do not require lead.profileId === request.profileId — grouped lead rows / pickers
  // often send a sibling card id; create() re-anchors to the lead's real card.
  if (!isProfileIdInCrmScope(access, lead.profileId)) {
    throw new AppError(403, 'Lead is outside your CRM scope')
  }
  return lead
}

function calendarSummary(type: string, host: string) {
  return `${type} with ${host}`
}

function calendarDescription(input: {
  host: string
  type: string
  description?: string | null
  attachments: CrmEventAttachment[]
  meetLink?: string | null
}) {
  const attachmentLines = input.attachments.map((a) => `- ${a.fileName}: ${a.url}`).join('\n')
  const userDescription = input.description?.trim() || null
  const parts = [
    `vBiz Me CRM event: ${input.type}`,
    `Host / card: ${input.host}`,
    userDescription,
    attachmentLines ? `Attachments:\n${attachmentLines}` : null,
    input.meetLink ? `Link: ${input.meetLink}` : null,
  ].filter(Boolean)
  return parts.join('\n\n')
}

async function resolveOwnerEmails(profileId: string | null | undefined): Promise<{
  emails: string[]
  displayName: string | null
}> {
  if (!profileId) return { emails: [], displayName: null }

  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: {
      name: true,
      email: true,
      user: { select: { email: true, name: true } },
      companyUser: { select: { email: true } },
    },
  })
  if (!profile) return { emails: [], displayName: null }

  const emails = collectProfileNotificationEmails({
    profileEmail: profile.email,
    userEmail: profile.user?.email,
    companyUserEmail: profile.companyUser?.email,
  })

  return {
    emails,
    displayName: profile.user?.name?.trim() || profile.name?.trim() || null,
  }
}

function eventVisibleInAccess(row: CrmEventRow, access: CrmAccessContext): boolean {
  if (access.profileIds === null) return true
  if (!access.profileIds.length) return false
  if (row.scope === 'global') return true
  if (row.scope === 'one_to_one') {
    return Boolean(row.profileId && access.profileIds.includes(row.profileId))
  }
  if (row.scope === 'group') {
    const ids = parseGroupProfileIds(row.groupProfileIds)
    return ids.some((id) => access.profileIds!.includes(id))
  }
  return false
}

/**
 * A scheduled CRM event / wish was moved or cancelled:
 * - card owner (each target card): in-app + email + push — only when SOMEONE ELSE did it
 * - lead / guest: SMS (they were texted when it was scheduled)
 */
/** The only guest on a wish's calendar event: the card owner. Never a lead (it would spoil the surprise). */
export function wishCalendarAttendee(ownerEmails: string[]): string | null {
  return (
    ownerEmails
      .find((email) => email?.trim())
      ?.trim()
      .toLowerCase() || null
  )
}

async function notifyCrmEventChange(input: {
  actor: CrmActor
  actorUser: { name: string | null; email: string } | null
  actorLabel: string
  row: CrmEventRow
  kind: 'rescheduled' | 'cancelled'
}) {
  const { actor, actorUser, actorLabel, row, kind } = input
  const when = `${row.date} at ${row.time} (${row.timezone || DEFAULT_CAMPAIGN_TIMEZONE})`
  const title = kind === 'cancelled' ? `Cancelled: ${row.type}` : `Rescheduled: ${row.type}`
  const body =
    kind === 'cancelled'
      ? `${actorLabel} cancelled “${row.type}” with ${row.host} (${when}).`
      : `${actorLabel} moved “${row.type}” with ${row.host} to ${when}.`
  const targets = new Set<string>()
  if (row.profileId) targets.add(row.profileId)
  if (row.scope === 'group') for (const profileId of parseGroupProfileIds(row.groupProfileIds)) targets.add(profileId)

  for (const profileId of targets) {
    if (await exactOwnerNotifyService.actedByDirectOwner(profileId, actor.id)) continue
    const eventId = `crm_event_${kind}:${row.id}:${row.date}T${row.time}`
    void exactOwnerNotifyService
      .notifyExactCardOwnerInbox({
        actor: { id: actor.id, email: actorUser?.email || 'system@vbizme.com', name: actorUser?.name },
        profileId,
        title,
        body,
        category: 'event',
        topic: 'crm',
        href: buildOwnerItemPath('wish', row.id),
        eventKey: `${eventId}:${profileId}`,
        sendEmail: true,
        push: { title, body, type: 'meeting_alert', url: buildOwnerItemPath('wish', row.id), eventId },
      })
      .catch((error) => logger.error('CRM event change owner notify failed', { profileId, error }))
  }

  // No text when a wish is moved or cancelled (push + email above). Texts: the wish itself, 1-on-1, returning customers.
}

async function listEventsForAccess(access: CrmAccessContext, whereExtra: Prisma.CrmEventWhereInput = {}) {
  if (access.profileIds === null) {
    return prisma.crmEvent.findMany({
      where: whereExtra,
      orderBy: { startsAt: 'desc' },
      take: 500,
    })
  }

  if (!access.profileIds.length) return []

  const [directRows, globalRows, groupRows] = await Promise.all([
    prisma.crmEvent.findMany({
      where: {
        ...whereExtra,
        profileId: { in: access.profileIds },
      },
      orderBy: { startsAt: 'desc' },
      take: 500,
    }),
    prisma.crmEvent.findMany({
      where: { ...whereExtra, scope: 'global' },
      orderBy: { startsAt: 'desc' },
      take: 200,
    }),
    prisma.crmEvent.findMany({
      where: { ...whereExtra, scope: 'group' },
      orderBy: { startsAt: 'desc' },
      take: 200,
    }),
  ])

  const groupMatches = groupRows.filter((row) => {
    const ids = parseGroupProfileIds(row.groupProfileIds)
    return ids.some((id) => access.profileIds!.includes(id))
  })

  const byId = new Map<string, (typeof directRows)[number]>()
  for (const row of [...directRows, ...globalRows, ...groupMatches]) {
    byId.set(row.id, row)
  }
  return [...byId.values()].sort((a, b) => b.startsAt.getTime() - a.startsAt.getTime())
}

export async function listCrmEventsByStartsAtRange(
  access: CrmAccessContext,
  fromBound: Date,
  toBound: Date
): Promise<CrmEventRow[]> {
  return listEventsForAccess(access, {
    startsAt: { gte: fromBound, lte: toBound },
  })
}

async function assertCanManageEvent(access: CrmAccessContext, row: CrmEventRow) {
  if (!eventVisibleInAccess(row, access)) {
    throw new AppError(404, 'Event not found')
  }
}

const list = async (actor: CrmActor, access: CrmAccessContext, query: ListCrmEventsQuery) => {
  assertRequestedProfileInScope(access, query.profileId)

  const whereExtra: Prisma.CrmEventWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.type ? { type: query.type } : {}),
    ...(query.scope ? { scope: query.scope } : {}),
    ...(query.profileId ? { profileId: query.profileId } : {}),
  }

  if (query.from || query.to) {
    whereExtra.startsAt = {
      ...(query.from ? { gte: computeStartsAt(query.from, '12:00 AM') } : {}),
      ...(query.to ? { lte: computeStartsAt(query.to, '11:59 PM') } : {}),
    }
  }

  const rows = await listEventsForAccess(access, whereExtra)
  const total = rows.length
  const skip = query.skip
  const limit = query.limit
  return {
    items: rows.slice(skip, skip + limit).map(serializeCrmEvent),
    total,
    skip,
    limit,
  }
}

const getOne = async (_actor: CrmActor, access: CrmAccessContext, id: string) => {
  const row = await prisma.crmEvent.findUnique({ where: { id } })
  if (!row) throw new AppError(404, 'Event not found')
  await assertCanManageEvent(access, row)
  return serializeCrmEvent(row)
}

const create = async (actor: CrmActor, access: CrmAccessContext, input: CreateCrmEventInput) => {
  const normalized = await normalizeCreateInput(input)
  await assertCanCreateEvent(actor, access, normalized)

  const status = input.status ?? 'Scheduled'
  const timezone = normalizeIanaTimeZone(input.timezone || DEFAULT_CAMPAIGN_TIMEZONE)
  // "Send now": stamp the current local date/time so the wish shows when it went out.
  const sendNow = input.sendNow === true && status === 'Scheduled'
  const when = sendNow ? zonedNowDateTime(timezone) : { date: input.date, time: input.time }
  if (!sendNow && !isValidScheduleTime(when.time)) {
    // Unreadable times used to fall back to midnight and send at the wrong moment.
    throw new AppError(400, 'Enter a valid send time, for example 10:00 AM or 14:30')
  }
  const startsAt = sendNow ? new Date() : computeStartsAt(when.date, when.time, timezone)
  const attachments = normalizeAttachments(input.attachments)
  let primaryProfileId =
    normalized.scope === 'global' ? wishCardForGlobal(access, normalized.profileId) : normalized.profileId
  const recipientLeadIds = await resolveWishLeadIds(access, normalized, input)
  if (!recipientLeadIds.length && normalized.scope === 'group') {
    throw new AppError(400, 'Select at least one CRM lead for this wish')
  }
  if (!recipientLeadIds.length && normalized.scope === 'one_to_one') {
    throw new AppError(400, 'Pick the lead who should receive this wish')
  }
  if (normalized.scope === 'global' && !recipientLeadIds.length) {
    throw new AppError(400, 'This card has no leads with an email or phone yet')
  }

  // Anchor card from first lead when not explicitly provided.
  if (!primaryProfileId && recipientLeadIds[0]) {
    const firstLead = await prisma.guestUserData.findUnique({
      where: { id: recipientLeadIds[0] },
      select: { profileId: true },
    })
    primaryProfileId = firstLead?.profileId || null
  }

  const resolvedGuest = await resolveOptionalGuestUserDataId(input.guestUserDataId || recipientLeadIds[0], access)
  const guestUserDataId = resolvedGuest?.id || recipientLeadIds[0] || null
  // Always trust the lead's real card when in scope (fixes corporate linked-card wishes).
  if (resolvedGuest?.profileId && isProfileIdInCrmScope(access, resolvedGuest.profileId)) {
    primaryProfileId = resolvedGuest.profileId
  }
  const { emails: ownerEmails } = await resolveOwnerEmails(primaryProfileId)
  const primaryLead = guestUserDataId
    ? await prisma.guestUserData.findUnique({
        where: { id: guestUserDataId },
        select: { email: true, fullName: true },
      })
    : null
  const recipientEmail =
    input.recipientEmail?.trim().toLowerCase() || primaryLead?.email?.trim().toLowerCase() || ownerEmails[0] || null
  const recipientName = input.recipientName?.trim() || primaryLead?.fullName?.trim() || input.host.trim() || null

  let row = await prisma.crmEvent.create({
    data: {
      host: input.host,
      type: input.type,
      date: when.date,
      time: when.time,
      startsAt,
      timezone,
      status,
      description: input.description.trim(),
      scope: normalized.scope,
      profileId: primaryProfileId,
      groupProfileIds: normalized.groupProfileIds.length ? normalized.groupProfileIds : undefined,
      attachments: attachments.length ? attachments : undefined,
      recipientEmail,
      recipientName,
      guestUserDataId,
      recipientLeadIds: recipientLeadIds.length ? recipientLeadIds : undefined,
      createdById: actor.id,
    },
  })

  // Send now goes out in this request. A scheduled wish gets a timer for its exact start time.
  if (status === 'Scheduled' && sendNow) {
    const { deliverCrmEventById } = await import('./crmReminder.service')
    const sent = await deliverCrmEventById(row.id)
    if (!sent) logger.error('CRM wish send-now was not delivered', { crmEventId: row.id })
    else {
      const fresh = await prisma.crmEvent.findUnique({ where: { id: row.id } })
      if (fresh) row = fresh
    }
  } else if (status === 'Scheduled') armCrmWish(row.id, startsAt)

  if (status === 'Scheduled' && !sendNow) {
    try {
      const calendar = await calendarIntegrationService.createMeetingEvent({
        summary: calendarSummary(input.type, input.host),
        description: calendarDescription({
          host: input.host,
          type: input.type,
          description: input.description,
          attachments,
        }),
        date: input.date,
        time: input.time,
        // Owner's calendar only. The lead was invited here before, so the calendar emailed them an
        // invitation at once and reminders before the send time: the wish was no surprise.
        // Leads hear nothing until the wish itself arrives at the scheduled time.
        attendeeEmail: wishCalendarAttendee(ownerEmails),
      })

      if (calendar) {
        row = await prisma.crmEvent.update({
          where: { id: row.id },
          data: {
            googleEventId: calendar.eventId,
            meetLink: calendar.meetLink,
          },
        })
      }
    } catch (error) {
      logger.error('CRM event calendar sync failed on create', error)
    }
  }

  const actorUser = await prisma.user.findUnique({
    where: { id: actor.id },
    select: { name: true, email: true },
  })
  const actorLabel = actorUser?.name?.trim() || actorUser?.email || 'User'

  await writeAuditLog({
    action: 'CRM Event Created',
    details: sendNow
      ? `${input.type} with ${input.host} sent now`
      : `${input.type} with ${input.host} on ${when.date} at ${when.time}`,
    type: 'schedule',
    actor: actorLabel,
    actorId: actor.id,
    profileId: primaryProfileId,
    meta: {
      crmEventId: row.id,
      eventType: input.type,
      eventScope: normalized.scope,
      status,
      sendNow: sendNow ? '1' : '0',
      attachmentCount: String(attachments.length),
      calendarEventId: row.googleEventId || '',
    },
  })

  // On create: schedule only. Wish email goes out at startsAt via crmReminder.
  // Card owner gets CRM in-app confirmation that it is scheduled (no delivery push yet).
  // Saved contacts / guests must NOT receive browser push for wish / outreach / schedule.
  const targetProfileIds = new Set<string>()
  if (row.profileId) targetProfileIds.add(row.profileId)
  if (row.scope === 'group') {
    for (const profileId of parseGroupProfileIds(row.groupProfileIds)) targetProfileIds.add(profileId)
  }

  const messagePreview = (row.description || '').trim().slice(0, 220)
  const leadCountLabel = recipientLeadIds.length === 1 ? '1 lead' : `${recipientLeadIds.length} leads`
  const scheduledBody = messagePreview
    ? `${actorLabel} scheduled “${row.type}” for ${leadCountLabel} on ${row.date} at ${row.time} (${timezone}). Auto-send runs at that time. Preview: ${messagePreview}`
    : `${actorLabel} scheduled “${row.type}” for ${leadCountLabel} on ${row.date} at ${row.time} (${timezone}). Auto-send runs at that time.`

  // A "send now" wish needs no "scheduled" notices: the owner gets the delivered confirmation
  // and the leads get the wish itself within seconds.
  for (const profileId of sendNow ? [] : targetProfileIds) {
    // Owner scheduled it themselves → in-app + email confirm only. Someone else (corporate
    // parent, staff admin, group organiser) scheduled on this card → also push the owner.
    const byOwner = await exactOwnerNotifyService.actedByDirectOwner(profileId, actor.id)
    void exactOwnerNotifyService
      .notifyExactCardOwnerInbox({
        actor: { id: actor.id, email: actorUser?.email || 'system@vbizme.com', name: actorUser?.name },
        profileId,
        title: `Scheduled: ${row.type}`,
        body: scheduledBody,
        ...(byOwner
          ? {}
          : {
              push: {
                title: `${actorLabel} scheduled ${row.type} on your card`,
                body: `${row.date} at ${row.time} (${timezone}) for ${leadCountLabel}.`,
                type: 'meeting_alert' as const,
                url: buildOwnerItemPath('wish', row.id),
                eventId: `crm_event_scheduled:${row.id}`,
              },
            }),
        category: 'event',
        topic: 'crm',
        href: buildOwnerItemPath('wish', row.id),
        // Confirmation email to owner that the job is queued — not the public wish delivery.
        sendEmail: true,
        emailSubject: `Scheduled: ${row.type} — ${row.date} ${row.time}`,
        emailHtml: `<div style="font-family:sans-serif;line-height:1.5"><p>${scheduledBody
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(
            />/g,
            '&gt;'
          )}</p><p>Open CRM Wish &amp; Outreach to review. Delivery runs at the scheduled time.</p><p>vBiz Me</p></div>`,
        // Delivery + owner "delivered" push fire at startsAt (crmReminder).
      })
      .catch((error) => logger.error('CRM wish owner schedule confirm failed', { profileId, error }))
  }

  // Nothing goes to the lead on create (no "wish scheduled" text either): they get the wish itself
  // by email + text at the send time (crmReminder).

  return serializeCrmEvent(row)
}

const update = async (actor: CrmActor, access: CrmAccessContext, id: string, input: UpdateCrmEventInput) => {
  const existing = await prisma.crmEvent.findUnique({ where: { id } })
  if (!existing) throw new AppError(404, 'Event not found')
  await assertCanManageEvent(access, existing)

  // Same as create: wishes go to leads, so only the CRM scope applies (no card-owner outreach rule).
  if (input.profileId) assertRequestedProfileInScope(access, input.profileId)

  const nextDate = input.date ?? existing.date
  const nextTime = input.time ?? existing.time
  const dateOrTimeChanged = Boolean(input.date || input.time)
  if (input.time !== undefined && !isValidScheduleTime(input.time)) {
    throw new AppError(400, 'Enter a valid send time, for example 10:00 AM or 14:30')
  }
  const nextStartsAt = dateOrTimeChanged
    ? computeStartsAt(nextDate, nextTime, existing.timezone || DEFAULT_CAMPAIGN_TIMEZONE)
    : existing.startsAt
  const nextAttachments =
    input.attachments !== undefined ? normalizeAttachments(input.attachments) : parseAttachments(existing.attachments)

  let row = await prisma.crmEvent.update({
    where: { id },
    data: {
      ...(input.host !== undefined ? { host: input.host } : {}),
      ...(input.type !== undefined ? { type: input.type } : {}),
      ...(input.date !== undefined ? { date: input.date } : {}),
      ...(input.time !== undefined ? { time: input.time } : {}),
      ...(dateOrTimeChanged
        ? {
            startsAt: nextStartsAt,
            timezone: existing.timezone || DEFAULT_CAMPAIGN_TIMEZONE,
            // Moved to a future time: send again at the new time, even if it went out before.
            ...(nextStartsAt.getTime() > Date.now() ? { reminderSentAt: null } : {}),
          }
        : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
      ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
      ...(input.groupProfileIds !== undefined ? { groupProfileIds: input.groupProfileIds } : {}),
      ...(input.attachments !== undefined ? { attachments: nextAttachments } : {}),
      ...(input.recipientEmail !== undefined
        ? { recipientEmail: input.recipientEmail?.trim().toLowerCase() || null }
        : {}),
      ...(input.recipientName !== undefined ? { recipientName: input.recipientName?.trim() || null } : {}),
    },
  })

  if (existing.googleEventId) {
    try {
      if (input.status === 'Cancelled' || input.status === 'Completed') {
        await calendarIntegrationService.deleteMeetingEvent(existing.googleEventId)
        if (input.status === 'Cancelled') {
          row = await prisma.crmEvent.update({
            where: { id },
            data: { googleEventId: null },
          })
        }
      } else if (
        input.date !== undefined ||
        input.time !== undefined ||
        input.host !== undefined ||
        input.type !== undefined ||
        input.description !== undefined ||
        input.attachments !== undefined
      ) {
        const updatedCal = await calendarIntegrationService.updateMeetingEvent(existing.googleEventId, {
          summary: calendarSummary(row.type, row.host),
          description: calendarDescription({
            host: row.host,
            type: row.type,
            description: row.description,
            attachments: nextAttachments,
            meetLink: row.meetLink,
          }),
          date: row.date,
          time: row.time,
          // Rescheduling keeps the event on the owner's calendar only (never invites the lead).
          attendeeEmail: wishCalendarAttendee((await resolveOwnerEmails(row.profileId)).emails),
        })
        if (updatedCal?.meetLink && updatedCal.meetLink !== row.meetLink) {
          row = await prisma.crmEvent.update({
            where: { id },
            data: {
              meetLink: updatedCal.meetLink,
              ...(updatedCal.eventId ? { googleEventId: updatedCal.eventId } : {}),
            },
          })
        } else if (updatedCal?.eventId && updatedCal.eventId !== existing.googleEventId) {
          row = await prisma.crmEvent.update({
            where: { id },
            data: { googleEventId: updatedCal.eventId },
          })
        }
      }
    } catch (error) {
      logger.error('CRM event calendar sync failed on update', error)
    }
  }

  const actorUser = await prisma.user.findUnique({
    where: { id: actor.id },
    select: { name: true, email: true },
  })
  const actorLabel = actorUser?.name?.trim() || actorUser?.email || 'User'
  const statusChanged = input.status && input.status !== existing.status

  await writeAuditLog({
    action: statusChanged
      ? input.status === 'Cancelled'
        ? 'CRM Event Cancelled'
        : input.status === 'Completed'
          ? 'CRM Event Completed'
          : 'CRM Event Updated'
      : 'CRM Event Updated',
    details: `${row.type} with ${row.host}${statusChanged ? ` marked ${input.status}` : ' was updated'}`,
    type: statusChanged ? (input.status === 'Cancelled' ? 'cancel' : 'status') : 'update',
    actor: actorLabel,
    actorId: actor.id,
    profileId: row.profileId,
    meta: { crmEventId: row.id, previousStatus: existing.status, status: input.status || existing.status },
  })

  // Keep the exact-time send in step with the new time or status.
  if (row.status === 'Scheduled' && !row.reminderSentAt) armCrmWish(row.id, row.startsAt)
  else cancelCrmWishTimer(row.id)

  if (existing.status === 'Scheduled') {
    if (input.status === 'Cancelled') {
      await notifyCrmEventChange({ actor, actorUser, actorLabel, row, kind: 'cancelled' })
    } else if (dateOrTimeChanged && (row.date !== existing.date || row.time !== existing.time)) {
      await notifyCrmEventChange({ actor, actorUser, actorLabel, row, kind: 'rescheduled' })
    }
  }

  return serializeCrmEvent(row)
}

const remove = async (actor: CrmActor, access: CrmAccessContext, id: string) => {
  const existing = await prisma.crmEvent.findUnique({ where: { id } })
  if (!existing) throw new AppError(404, 'Event not found')
  await assertCanManageEvent(access, existing)

  if (existing.googleEventId) {
    try {
      await calendarIntegrationService.deleteMeetingEvent(existing.googleEventId)
    } catch (error) {
      logger.error('CRM event calendar sync failed on delete', error)
    }
  }

  await prisma.crmEvent.delete({ where: { id } })
  cancelCrmWishTimer(id)

  const actorUser = await prisma.user.findUnique({
    where: { id: actor.id },
    select: { name: true, email: true },
  })
  const actorLabel = actorUser?.name?.trim() || actorUser?.email || 'User'

  await writeAuditLog({
    action: 'CRM Event Deleted',
    details: `${existing.type} with ${existing.host} on ${existing.date} was deleted`,
    type: 'delete',
    actor: actorLabel,
    actorId: actor.id,
    profileId: existing.profileId,
    meta: { crmEventId: existing.id },
  })

  // Deleting a still-scheduled event = it won't happen: same notices as cancelling.
  if (existing.status === 'Scheduled') {
    await notifyCrmEventChange({ actor, actorUser, actorLabel, row: existing, kind: 'cancelled' })
  }

  return { id }
}

const crmEventService = {
  list,
  getOne,
  create,
  update,
  remove,
  listCrmEventsByStartsAtRange,
  serializeCrmEvent,
  parseAttachments,
}

export default crmEventService
