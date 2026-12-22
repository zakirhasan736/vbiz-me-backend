import type { Prisma } from '../../generated/prisma/client'
import {
  CORPORATE_COLOR_SETTING_KEYS,
  DISPLAY_SETTINGS_SETTING_KEY,
  mergeDisplayFieldColors,
  mergeThemeConfigColors,
  mergeThemeJsonColors,
  settingChanged,
  THEME_JSON_SETTING_KEY,
} from '../utils/corporateColors'
import {
  isCorporateEditUnlockedCard,
  isCorporateOwnerSourceCard,
  isCorporateTeamOwnerSourceCard,
  listCorporateSiblingProfileIds,
  resolveCorporateParentUserIdFromProfile,
} from '../utils/corporateSiblingSync'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'

type CardColors = {
  themeConfig: unknown
  colorCode: string | null
  themeJson: string | null
  displayJson: string | null
}

async function loadCardColors(profileId: string): Promise<CardColors | null> {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: {
      themeConfig: true,
      colorCode: true,
      profileSettings: { select: { themeConfig: true } },
      settings: { where: { key: { in: [...CORPORATE_COLOR_SETTING_KEYS] } }, select: { key: true, value: true } },
    },
  })
  if (!profile) return null
  const setting = (key: string) => profile.settings.find((row) => row.key === key)?.value ?? null
  return {
    // The editor and public card read ProfileSetting.themeConfig first.
    themeConfig: profile.profileSettings?.themeConfig ?? profile.themeConfig ?? null,
    colorCode: profile.colorCode ?? null,
    themeJson: setting(THEME_JSON_SETTING_KEY),
    displayJson: setting(DISPLAY_SETTINGS_SETTING_KEY),
  }
}

/** The corporate owner's own card for a team member card (null for single cards and owners). */
export async function resolveCorporateOwnerCardId(memberProfileId: string): Promise<string | null> {
  const member = await prisma.profile.findUnique({
    where: { id: memberProfileId },
    select: { id: true, userId: true, companyUserId: true },
  })
  if (!member) return null
  const parentId = await resolveCorporateParentUserIdFromProfile(member)
  if (!parentId) return null
  const candidates = await prisma.profile.findMany({
    where: { userId: parentId, id: { not: member.id } },
    select: { id: true, userId: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  })
  for (const candidate of candidates) {
    const duplicatedFrom = await prisma.setting.findUnique({
      where: { profileId_key: { profileId: candidate.id, key: 'duplicated_from' } },
      select: { value: true },
    })
    if (
      isCorporateOwnerSourceCard({
        userId: candidate.userId,
        parentUserId: parentId,
        duplicatedFrom: duplicatedFrom?.value,
      })
    ) {
      return candidate.id
    }
  }
  return null
}

/** Writes the owner's colors onto one member card. Returns true when anything changed. */
async function applyOwnerColors(owner: CardColors, memberProfileId: string): Promise<boolean> {
  const member = await loadCardColors(memberProfileId)
  if (!member) return false
  const nextTheme = mergeThemeConfigColors(member.themeConfig, owner.themeConfig)
  const nextThemeJson = mergeThemeJsonColors(member.themeJson, owner.themeJson)
  const nextDisplay = mergeDisplayFieldColors(member.displayJson, owner.displayJson)
  const themeChanged = JSON.stringify(nextTheme ?? null) !== JSON.stringify(member.themeConfig ?? null)
  // colorCode is a required column: only copy a real owner value.
  const colorCodeChanged = Boolean(owner.colorCode) && owner.colorCode !== member.colorCode
  let changed = false

  if (themeChanged && nextTheme) {
    const themeConfig = nextTheme as Prisma.InputJsonValue
    await prisma.profileSetting.upsert({
      where: { profileId: memberProfileId },
      create: { profileId: memberProfileId, profileTemplate: 'v3', themeConfig },
      update: { themeConfig },
    })
    changed = true
  }
  if (themeChanged || colorCodeChanged) {
    await prisma.profile.update({
      where: { id: memberProfileId },
      data: {
        ...(themeChanged && nextTheme ? { themeConfig: nextTheme as Prisma.InputJsonValue } : {}),
        ...(colorCodeChanged && owner.colorCode ? { colorCode: owner.colorCode } : {}),
      },
    })
    changed = true
  }
  for (const [key, before, after] of [
    [THEME_JSON_SETTING_KEY, member.themeJson, nextThemeJson],
    [DISPLAY_SETTINGS_SETTING_KEY, member.displayJson, nextDisplay],
  ] as const) {
    if (after == null || !settingChanged(before, after)) continue
    await prisma.setting.upsert({
      where: { profileId_key: { profileId: memberProfileId, key } },
      create: { profileId: memberProfileId, key, value: after },
      update: { value: after },
    })
    changed = true
  }
  return changed
}

/**
 * Corporate owner card → every linked team member card. Runs after the owner card's colors are
 * saved (by the owner or an admin). Never throws; returns how many member cards changed.
 */
export async function syncCorporateColorsFromOwner(ownerProfileId: string): Promise<number> {
  try {
    if (!(await isCorporateTeamOwnerSourceCard(ownerProfileId))) return 0
    const owner = await loadCardColors(ownerProfileId)
    if (!owner) return 0
    const members = await listCorporateSiblingProfileIds(ownerProfileId)
    let changed = 0
    for (const memberId of members) {
      if (await applyOwnerColors(owner, memberId)) changed += 1
    }
    if (changed) logger.info('[corporate colors] synced owner colors to team cards', { ownerProfileId, changed })
    return changed
  } catch (error) {
    logger.warn('[corporate colors] sync failed', { ownerProfileId, error })
    return 0
  }
}

type ColorUpdateInput = {
  settings?: Record<string, string>
  profileSettings?: { themeConfig?: unknown; [key: string]: unknown }
  [key: string]: unknown
}

/**
 * On a corporate team member card, color edits are replaced by the owner card's colors before
 * saving (for everyone, admins included): the owner card is the only place colors change.
 * Returns true when this card is a member card whose colors are locked.
 */
export async function lockMemberColorEdits(profileId: string, data: ColorUpdateInput): Promise<boolean> {
  if (!updateTouchesCorporateColors(data)) return false
  if (await isCorporateEditUnlockedCard(profileId)) return false
  const ownerId = await resolveCorporateOwnerCardId(profileId)
  const owner = ownerId ? await loadCardColors(ownerId) : null
  if (!owner) return false

  if (data.profileSettings && data.profileSettings.themeConfig !== undefined) {
    data.profileSettings.themeConfig = mergeThemeConfigColors(data.profileSettings.themeConfig, owner.themeConfig)
  }
  if ('themeConfig' in data) data.themeConfig = mergeThemeConfigColors(data.themeConfig, owner.themeConfig)
  if ('colorCode' in data) {
    if (owner.colorCode) data.colorCode = owner.colorCode
    else delete data.colorCode
  }
  if (data.settings) {
    if (THEME_JSON_SETTING_KEY in data.settings) {
      const next = mergeThemeJsonColors(data.settings[THEME_JSON_SETTING_KEY], owner.themeJson)
      if (next != null) data.settings[THEME_JSON_SETTING_KEY] = next
    }
    if (DISPLAY_SETTINGS_SETTING_KEY in data.settings) {
      const next = mergeDisplayFieldColors(data.settings[DISPLAY_SETTINGS_SETTING_KEY], owner.displayJson)
      if (next != null) data.settings[DISPLAY_SETTINGS_SETTING_KEY] = next
    }
  }
  return true
}

/** True when an update touched anything that is a corporate color. */
export function updateTouchesCorporateColors(data: ColorUpdateInput): boolean {
  return (
    data.profileSettings?.themeConfig !== undefined ||
    'themeConfig' in data ||
    'colorCode' in data ||
    Boolean(data.settings && CORPORATE_COLOR_SETTING_KEYS.some((key) => key in data.settings!))
  )
}

/**
 * Makes every team member card match its corporate owner's colors. Idempotent (unchanged cards
 * aren't written). Runs once shortly after the server starts, so groups that existed before the
 * lock match from day one.
 */
export async function syncAllCorporateColors(): Promise<{ groups: number; changed: number }> {
  const parents = await prisma.profile.findMany({
    where: { companyUserId: { not: null } },
    select: { companyUserId: true },
    distinct: ['companyUserId'],
  })
  let groups = 0
  let changed = 0
  for (const row of parents) {
    const parentId = row.companyUserId
    if (!parentId) continue
    const ownerCards = await prisma.profile.findMany({
      where: { userId: parentId },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    })
    for (const card of ownerCards) {
      if (!(await isCorporateTeamOwnerSourceCard(card.id))) continue
      groups += 1
      changed += await syncCorporateColorsFromOwner(card.id)
      break
    }
  }
  logger.info('[corporate colors] startup sync done', { groups, changed })
  return { groups, changed }
}
