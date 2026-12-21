import { prisma } from '../utils/prisma'

/**
 * Card-owner alert switches: email, text (SMS) and push, each on by default. They only affect
 * owner alerts (contacts, returning customers, notes, 1-on-1, wishes, schedules). Sign-in codes,
 * password and billing emails, and the in-app bell, are never switched off.
 */
export type OwnerAlertPrefs = { email: boolean; sms: boolean; push: boolean }
export type OwnerAlertChannel = keyof OwnerAlertPrefs

const DEFAULT: OwnerAlertPrefs = { email: true, sms: true, push: true }
const FIELD = { email: 'alertEmail', sms: 'alertSms', push: 'alertPush' } as const

export async function getOwnerAlertPrefs(userId: string): Promise<OwnerAlertPrefs> {
  const row = await prisma.user.findUnique({
    where: { id: userId },
    select: { alertEmail: true, alertSms: true, alertPush: true },
  })
  if (!row) return { ...DEFAULT }
  return { email: row.alertEmail, sms: row.alertSms, push: row.alertPush }
}

export async function updateOwnerAlertPrefs(userId: string, patch: Partial<OwnerAlertPrefs>): Promise<OwnerAlertPrefs> {
  const data: Record<string, boolean> = {}
  for (const key of Object.keys(FIELD) as OwnerAlertChannel[]) {
    if (typeof patch[key] === 'boolean') data[FIELD[key]] = patch[key] as boolean
  }
  if (Object.keys(data).length) await prisma.user.update({ where: { id: userId }, data })
  return getOwnerAlertPrefs(userId)
}

/** The card's direct owner (personal owner, else the company owner) has this channel on. */
export async function ownerChannelOnForProfile(profileId: string, channel: OwnerAlertChannel): Promise<boolean> {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { userId: true, companyUserId: true },
  })
  const ownerId = profile?.userId || profile?.companyUserId
  if (!ownerId) return true
  const prefs = await getOwnerAlertPrefs(ownerId)
  return prefs[channel]
}

/** Drop owner emails whose account switched email alerts off. Unknown emails are kept. */
export async function withOwnerEmailAlertsOn(emails: string[]): Promise<string[]> {
  const list = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))]
  if (!list.length) return list
  const off = await prisma.user.findMany({
    where: { alertEmail: false, OR: list.map((email) => ({ email: { equals: email, mode: 'insensitive' as const } })) },
    select: { email: true },
  })
  const blocked = new Set(off.map((u: { email: string }) => u.email.toLowerCase()))
  return list.filter((e) => !blocked.has(e))
}

/** Same check by user id (assignee alerts). */
export async function userChannelOn(userId: string | null | undefined, channel: OwnerAlertChannel): Promise<boolean> {
  if (!userId) return true
  return (await getOwnerAlertPrefs(userId))[channel]
}
