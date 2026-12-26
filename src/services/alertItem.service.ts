import { isStaffRole } from '../constants/userRole'
import AppError from '../error/AppError'
import { crmLeadDisplayName } from '../utils/crmLeadOrigin'
import { crmProfileWhere, resolveCrmScopeKind } from '../utils/crmScope'
import { prisma } from '../utils/prisma'

export const ALERT_ITEM_KINDS = [
  'lead',
  'contact',
  'note',
  'request',
  'meeting',
  'wish',
  'work_note',
  'announcement',
  'brief',
] as const
export type AlertItemKind = (typeof ALERT_ITEM_KINDS)[number]

export type AlertItem = {
  kind: AlertItemKind
  id: string
  title: string
  body: string
  profileId: string | null
  cardName: string | null
  meta: Record<string, string>
}

async function allowedProfileIds(user: { id: string; role: string }): Promise<string[] | null> {
  if (isStaffRole(user.role)) return null
  const where = crmProfileWhere(user.id, resolveCrmScopeKind(user.role)) || {
    OR: [{ userId: user.id }, { companyUserId: user.id }],
  }
  const cards = await prisma.profile.findMany({ where, select: { id: true } })
  return cards.map((card) => card.id)
}

function inScope(profileId: string | null | undefined, allowed: string[] | null) {
  if (!profileId) return allowed === null
  return allowed === null || allowed.includes(profileId)
}

function missing(): never {
  throw new AppError(404, 'This item no longer exists')
}

/** One item an alert opened. 404 when it was deleted or this account cannot see it. */
export async function getAlertItem(user: { id: string; role: string }, kind: string, id: string): Promise<AlertItem> {
  const itemId = id.trim()
  if (!itemId || !ALERT_ITEM_KINDS.includes(kind as AlertItemKind)) {
    throw new AppError(400, 'Choose an item to open')
  }
  const allowed = await allowedProfileIds(user)

  if (kind === 'brief') {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    const profileWhere = allowed ? { profileId: { in: allowed } } : {}
    const [contacts, notes, meetings] = await Promise.all([
      prisma.guestUserData.count({ where: { ...profileWhere, createdAt: { gte: start } } }),
      prisma.leadNote.count({
        where: { createdAt: { gte: start }, ...(allowed ? { guestUserData: { profileId: { in: allowed } } } : {}) },
      }),
      prisma.meeting.count({ where: { startsAt: { gte: start }, ...(allowed ? { profileId: { in: allowed } } : {}) } }),
    ])
    return {
      kind: 'brief',
      id: 'today',
      title: 'Your daily brief',
      body: `${contacts} new contact${contacts === 1 ? '' : 's'}, ${notes} note${notes === 1 ? '' : 's'}, ${meetings} meeting${meetings === 1 ? '' : 's'} today.`,
      profileId: null,
      cardName: null,
      meta: {},
    }
  }

  if (kind === 'announcement') {
    const row = await prisma.announcement.findUnique({
      where: { id: itemId },
      select: { id: true, title: true, body: true },
    })
    if (!row) missing()
    return {
      kind: 'announcement',
      id: row.id,
      title: row.title,
      body: row.body,
      profileId: null,
      cardName: 'vBiz Me',
      meta: {},
    }
  }

  if (kind === 'lead' || kind === 'contact') {
    const row = await prisma.guestUserData.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        profileId: true,
        fullName: true,
        email: true,
        phone: true,
        createdAt: true,
        profile: { select: { name: true } },
      },
    })
    if (!row || !inScope(row.profileId, allowed)) missing()
    return {
      kind,
      id: row.id,
      title: crmLeadDisplayName(row) || 'Saved contact',
      body: [row.email, row.phone].filter(Boolean).join(' · ') || 'No email or phone was shared.',
      profileId: row.profileId,
      cardName: row.profile?.name || null,
      meta: { savedAt: row.createdAt.toISOString() },
    }
  }

  if (kind === 'note') {
    const row = await prisma.userNote.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        profileId: true,
        content: true,
        meta: true,
        createdAt: true,
        profile: { select: { name: true } },
      },
    })
    if (!row || !inScope(row.profileId, allowed)) missing()
    const meta =
      row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? (row.meta as Record<string, unknown>) : {}
    const from = typeof meta.fullName === 'string' && meta.fullName.trim() ? meta.fullName.trim() : 'Someone'
    return {
      kind,
      id: row.id,
      title: from,
      body: row.content,
      profileId: row.profileId,
      cardName: row.profile?.name || null,
      meta: { savedAt: row.createdAt.toISOString() },
    }
  }

  if (kind === 'request') {
    const row = await prisma.oneOnOneRequest.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        profileId: true,
        guestName: true,
        guestEmail: true,
        status: true,
        message: true,
        profile: { select: { name: true } },
      },
    })
    if (!row || !inScope(row.profileId, allowed)) missing()
    return {
      kind,
      id: row.id,
      title: row.guestName,
      body: row.message?.trim() || `1-on-1 request · ${row.status}`,
      profileId: row.profileId,
      cardName: row.profile?.name || null,
      meta: { status: row.status, email: row.guestEmail },
    }
  }

  if (kind === 'meeting') {
    const row = await prisma.meeting.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        profileId: true,
        type: true,
        host: true,
        date: true,
        time: true,
        status: true,
        profile: { select: { name: true } },
      },
    })
    if (!row || !inScope(row.profileId, allowed)) missing()
    return {
      kind,
      id: row.id,
      title: row.type,
      body: `${row.host} · ${row.date} at ${row.time}`,
      profileId: row.profileId,
      cardName: row.profile?.name || null,
      meta: { status: row.status },
    }
  }

  if (kind === 'wish') {
    const row = await prisma.crmEvent.findUnique({
      where: { id: itemId },
      select: {
        id: true,
        profileId: true,
        type: true,
        host: true,
        date: true,
        time: true,
        status: true,
        description: true,
        profile: { select: { name: true } },
      },
    })
    if (!row || !inScope(row.profileId, allowed)) missing()
    return {
      kind,
      id: row.id,
      title: row.type,
      body: row.description?.trim() || `${row.host} · ${row.date} at ${row.time}`,
      profileId: row.profileId,
      cardName: row.profile?.name || null,
      meta: { status: row.status },
    }
  }

  const row = await prisma.workNote.findUnique({
    where: { id: itemId },
    select: {
      id: true,
      profileId: true,
      title: true,
      description: true,
      status: true,
      profile: { select: { name: true } },
    },
  })
  if (!row || !inScope(row.profileId, allowed)) missing()
  return {
    kind: 'work_note',
    id: row.id,
    title: row.title,
    body: row.description?.trim() || row.status,
    profileId: row.profileId,
    cardName: row.profile?.name || null,
    meta: { status: row.status },
  }
}
