import crypto from 'node:crypto'
import webpush from 'web-push'
import type { Prisma, PushNotificationPreference } from '../../generated/prisma/client'
import config from '../configs/config'
import { buildFrontendPublicCardPath, normalizeFrontendPublicCardPath } from '../constants/frontendPublicCardPath'
import { isStaffRole, toApiRole } from '../constants/userRole'
import AppError from '../error/AppError'
import type { AppAlertRecipient } from '../utils/appAlert'
import logger from '../utils/logger'
import { ensureAbsoluteMediaUrl, looksLikeExternalPageUrl } from '../utils/mediaUrl'
import { prisma } from '../utils/prisma'
import { retryOnUniqueConflict } from '../utils/prismaErrors'
import {
  cardChangeAlsoReachesSavers,
  corporateBlockedEndpointHashes,
  defaultPushDeliveryAudience,
  excludedCorporateOwnerId,
  isDeadPushResponse,
  isServerSidePushRejection,
  normalizeVapidSubject,
  ownerDeviceCardWhere,
  phoneChoseCard,
  resolveStoredAudience,
  skipsPublicProfileGate,
  staffAdminAllowsBrowserPush,
  subscriberKindsForDelivery,
  webPushSendOptions,
  type PushDeliveryAudience,
  type PushSubscriberKind,
} from '../utils/pushAudience'
import { fallbackPushBody, fallbackPushTitle } from '../utils/pushRecipientCopy'
import { isFcmEndpoint, sendFcmNotification } from './appPush.service'
import { ownerChannelOnForProfile } from './ownerAlertPrefs.service'

export type PushPreferenceKey =
  | 'service_updates'
  | 'portfolio_updates'
  | 'contact_updates'
  | 'offers'
  | 'business_hours'
  | 'news'
  | 'event_updates'
  | 'announcement_updates'
  | 'theme_updates'

export type SnakeCasePreferences = Record<PushPreferenceKey, boolean>

export type PushPayload = {
  title: string
  body: string
  type: PushPreferenceKey | string
  slug?: string
  url?: string
  businessName?: string
  icon?: string
  badge?: string
  image?: string
  avatarUrl?: string
  avatarImageUrl?: string
  profile_id?: string
  profileId?: string
  /**
   * Stable id of the event (e.g. `save_contact:<contactId>`). The service worker uses it as
   * the notification tag, so if the same event ever reaches a device twice, the second
   * replaces the first instead of stacking a duplicate.
   */
  eventId?: string
  /** Phone app only: the card's own name (`businessName` can be a company with several cards). */
  cardName?: string
  /** Phone app only: is the reader this card's owner or one of its customers? */
  recipient?: AppAlertRecipient
  /** Phone app only, owners only: lets the phone recognise this lead's calls (`callerLeadForPush`). */
  callerLead?: string
  /**
   * CRM work alerts (teammate leads, lead notes, work notes). Browser, email and text get them;
   * the phone app does not until it reports that it has the CRM (`capabilities.crm`).
   */
  crmOnly?: boolean
}

const PREFERENCE_FIELD: Record<PushPreferenceKey, keyof PushNotificationPreference> = {
  service_updates: 'serviceUpdates',
  portfolio_updates: 'portfolioUpdates',
  contact_updates: 'contactUpdates',
  offers: 'offers',
  business_hours: 'businessHours',
  news: 'news',
  event_updates: 'eventUpdates',
  announcement_updates: 'announcementUpdates',
  theme_updates: 'themeUpdates',
}

const DEFAULT_PREFERENCES: SnakeCasePreferences = {
  service_updates: true,
  portfolio_updates: true,
  contact_updates: true,
  offers: true,
  business_hours: true,
  news: true,
  event_updates: true,
  announcement_updates: true,
  theme_updates: true,
}

let vapidConfigured = false

const ensureVapid = () => {
  if (vapidConfigured) return
  const publicKey = config.VAPID.PUBLIC_KEY
  const privateKey = config.VAPID.PRIVATE_KEY
  if (!publicKey || !privateKey) {
    throw new AppError(500, 'VAPID keys are not configured on the server.')
  }
  const subject = normalizeVapidSubject(config.VAPID.SUBJECT)
  if (subject !== (config.VAPID.SUBJECT || '').trim()) {
    logger.warn('VAPID_SUBJECT is not a valid mailto:/https contact; Apple rejects pushes signed with it', {
      configured: config.VAPID.SUBJECT,
      using: subject,
    })
  }
  webpush.setVapidDetails(subject, publicKey, privateKey)
  vapidConfigured = true
  logger.info(`Web push VAPID ready (public key suffix …${publicKey.slice(-8)})`)
}

/** Public half only — safe to expose to browsers for PushManager.subscribe. */
const getVapidPublicKey = () => {
  const publicKey = config.VAPID.PUBLIC_KEY?.trim()
  if (!publicKey) {
    throw new AppError(503, 'Push notifications are not configured on the server (missing VAPID keys).')
  }
  return { publicKey }
}

const hashEndpoint = (endpoint: string) => crypto.createHash('sha256').update(endpoint).digest('hex')

export const preferencesToSnake = (prefs: PushNotificationPreference | null | undefined): SnakeCasePreferences => {
  if (!prefs) return { ...DEFAULT_PREFERENCES }
  return {
    service_updates: prefs.serviceUpdates,
    portfolio_updates: prefs.portfolioUpdates,
    contact_updates: prefs.contactUpdates,
    offers: prefs.offers,
    business_hours: prefs.businessHours,
    news: prefs.news,
    event_updates: prefs.eventUpdates,
    announcement_updates: prefs.announcementUpdates,
    theme_updates: prefs.themeUpdates,
  }
}

type PreferenceBooleanFields = {
  serviceUpdates?: boolean
  portfolioUpdates?: boolean
  contactUpdates?: boolean
  offers?: boolean
  businessHours?: boolean
  news?: boolean
  eventUpdates?: boolean
  announcementUpdates?: boolean
  themeUpdates?: boolean
}

const snakeToPrismaData = (preferences: Partial<SnakeCasePreferences>): PreferenceBooleanFields => {
  const data: PreferenceBooleanFields = {}
  for (const [snakeKey, field] of Object.entries(PREFERENCE_FIELD) as Array<
    [PushPreferenceKey, keyof PreferenceBooleanFields]
  >) {
    if (typeof preferences[snakeKey] === 'boolean') {
      data[field] = preferences[snakeKey]
    }
  }
  return data
}

const preferenceAllows = (prefs: PushNotificationPreference | null | undefined, type: string): boolean => {
  if (type === 'meeting_alert' || type === 'viewer_return' || type === 'save_contact') return true
  // A vBiz Me announcement follows the same switch as a card's own announcements.
  const key = (type === 'global_announcement' ? 'announcement_updates' : type) as PushPreferenceKey
  const field = PREFERENCE_FIELD[key]
  if (!field) return true
  if (!prefs) return DEFAULT_PREFERENCES[key] !== false
  return Boolean(prefs[field])
}

const IMAGE_SETTING_KEY_RE = /logo|avatar|profile.?media|profile.?image|featured.?image|company.?icon|profile.?pic/i
const VIDEO_MEDIA_RE = /\.(mp4|webm|mov|m4v|avi|mkv)(?:$|[?#])/i

const profileMediaSelect = {
  id: true,
  slug: true,
  name: true,
  companyName: true,
  avatar: true,
  legacyId: true,
  settings: { select: { key: true, value: true } },
  attachments: {
    select: {
      url: true,
      docName: true,
      resourceType: true,
      mimeType: true,
      attachmentType: { select: { name: true, legacyId: true } },
    },
  },
} as const

type ProfileMediaSource = {
  avatar: string | null
  legacyId?: number | null
  settings: Array<{ key: string; value: string | null }>
  attachments?: Array<{
    url: string | null
    docName: string | null
    resourceType?: string | null
    mimeType?: string | null
    attachmentType?: { name: string | null; legacyId?: number | null } | null
  }>
}

const isVideoMediaUrl = (url: string) => VIDEO_MEDIA_RE.test(url) || /\/backgroundVideos\//i.test(url)

const stillImageUrl = (raw?: string | null, ctx?: Parameters<typeof ensureAbsoluteMediaUrl>[1]): string | undefined => {
  const value = raw?.trim()
  if (!value) return undefined
  if (/^[A-Za-z]{1,3}$/.test(value)) return undefined
  const absolute = ensureAbsoluteMediaUrl(value, ctx)
  if (!absolute) return undefined
  if (isVideoMediaUrl(absolute) || looksLikeExternalPageUrl(absolute)) return undefined
  if (!/^https?:\/\//i.test(absolute) && !absolute.startsWith('/')) return undefined
  return absolute
}

const resolvePublicProfile = async (input: { profile_slug?: string; profile_id?: string }) => {
  const profile = await prisma.profile.findFirst({
    where: input.profile_id ? { id: input.profile_id, isPublic: true } : { slug: input.profile_slug, isPublic: true },
    select: profileMediaSelect,
  })
  if (!profile) throw new AppError(404, 'Profile not found')
  return profile
}

export const mediaFromProfile = (profile: ProfileMediaSource) => {
  const candidates: string[] = []
  const pushUrl = (raw?: string | null, ctx?: Parameters<typeof ensureAbsoluteMediaUrl>[1]) => {
    const url = stillImageUrl(raw, ctx)
    if (url && !candidates.includes(url)) candidates.push(url)
  }

  const settingMap = Object.fromEntries(profile.settings.map((s) => [s.key, s.value]))
  const linked = Boolean(String(settingMap.duplicated_from || '').trim())

  // Same priority as VCF: profile → About Me → Home Screen → SEO Open Graph.
  pushUrl(settingMap.profile_media_url)
  pushUrl(settingMap.profile_image)
  pushUrl(settingMap.profile_image_url)
  pushUrl(settingMap.about_me_featured_media_url)
  pushUrl(settingMap.pwa_home_screen_icon_url)
  pushUrl(settingMap.seo_image_url)
  if (!linked) pushUrl(settingMap.share_preview_image_url)

  if (!linked) {
    pushUrl(settingMap.company_logo)
    pushUrl(settingMap.company_icon_url)
    pushUrl(profile.avatar)
    pushUrl(settingMap.featured_image)
    pushUrl(settingMap.featured_image_url)
    pushUrl(settingMap.avatar)
    pushUrl(settingMap.avatar_url)

    for (const setting of profile.settings) {
      if (!IMAGE_SETTING_KEY_RE.test(setting.key)) continue
      pushUrl(setting.value)
    }

    for (const attachment of profile.attachments || []) {
      const mime = `${attachment.mimeType || ''} ${attachment.resourceType || ''}`.toLowerCase()
      if (mime.includes('video') || mime.includes('audio')) continue
      pushUrl(attachment.url, {
        docName: attachment.docName,
        attachmentTypeLegacyId: attachment.attachmentType?.legacyId ?? null,
        attachmentTypeName: attachment.attachmentType?.name ?? null,
        profileLegacyId: profile.legacyId ?? null,
      })
    }
  }

  const icon = candidates[0]
  return { icon, badge: icon, image: icon, avatarUrl: icon, avatarImageUrl: icon }
}

const clip = (value: string | undefined, max: number) => {
  const text = (value || '').trim()
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Minimal encrypted payload. Web Push is ~4 KB after encryption; duplicates waste that budget. */
const webPushBody = (payload: PushPayload) => {
  const icon = stillImageUrl(payload.icon) || stillImageUrl(payload.avatarUrl) || stillImageUrl(payload.avatarImageUrl)
  const profileId = payload.profileId || payload.profile_id
  const body: Record<string, unknown> = {}
  const set = (key: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return
    body[key] = value
  }
  set('title', clip(payload.title, 80))
  set('body', clip(payload.body, 180))
  set('type', payload.type)
  set('slug', payload.slug)
  set('url', payload.url)
  set('businessName', clip(payload.businessName, 60))
  set('profileId', profileId)
  set('eventId', payload.eventId)
  // One icon only. Service worker falls back from icon → avatar fields.
  if (icon) set('icon', icon)
  return body
}

const normalizeSubscriberKind = (value?: string | null): PushSubscriberKind =>
  value === 'owner' ? 'owner' : 'follower'

/**
 * A visitor who saved their contact and then allowed notifications (or the other way round):
 * remember this device on their saved contacts for this card, so Wish & Outreach can push to them.
 */
const linkSavedContactsToDevice = async (profileId: string, guestId: string, endpointHash: string) => {
  const id = guestId.trim().slice(0, 128)
  if (!id) return 0
  const rows = await prisma.guestUserData.findMany({
    where: { profileId, meta: { path: ['guestId'], equals: id } },
    select: { id: true, meta: true },
    take: 20,
  })
  let linked = 0
  for (const row of rows) {
    const meta =
      row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta) ? (row.meta as Record<string, unknown>) : {}
    if (meta.pushEndpointHash === endpointHash) continue
    await prisma.guestUserData.update({
      where: { id: row.id },
      data: { meta: { ...meta, pushEndpointHash: endpointHash } as Prisma.InputJsonValue },
    })
    linked += 1
  }
  return linked
}

const subscribe = async (input: {
  profile_slug?: string
  profile_id?: string
  endpoint: string
  keys: { p256dh: string; auth: string }
  browser?: string
  platform?: string
  preferences?: Partial<SnakeCasePreferences>
  /** Public card follow = follower (default). Backoffice owner device = owner. */
  audience?: PushSubscriberKind | string
  /** When true, allow non-public cards (owner backoffice registration). */
  allowPrivate?: boolean
  /** Public card visitor's guest id: links this device to contacts they saved on the card. */
  guestId?: string | null
}) => {
  if (!config.VAPID.PUBLIC_KEY || !config.VAPID.PRIVATE_KEY) {
    throw new AppError(503, 'Push notifications are not configured on the server (missing VAPID keys).')
  }
  if (!input.endpoint?.trim() || !input.keys?.p256dh || !input.keys?.auth) {
    throw new AppError(400, 'endpoint and keys are required')
  }
  if (!input.profile_id && !input.profile_slug) {
    throw new AppError(400, 'profile_slug or profile_id is required')
  }

  const audience = normalizeSubscriberKind(input.audience)
  const profile = input.allowPrivate
    ? await prisma.profile.findFirst({
        where: input.profile_id ? { id: input.profile_id } : { slug: input.profile_slug },
        select: profileMediaSelect,
      })
    : await resolvePublicProfile(input)
  if (!profile) throw new AppError(404, 'Profile not found')

  const endpointHash = hashEndpoint(input.endpoint)
  const preferenceData = snakeToPrismaData(input.preferences || {})
  const hasPreferencePayload = Object.keys(preferenceData).length > 0

  // A browser can fire the same subscribe twice at once (two tabs, a retry); the second must not 500.
  const sub = await retryOnUniqueConflict(async () => {
    // Same endpoint already registered as this card's OWNER device (owner viewing / following
    // their own card) — keep it owner, or owner alerts for this card stop reaching the phone.
    const existing = await prisma.pushSubscription.findUnique({
      where: { profileId_endpointHash: { profileId: profile.id, endpointHash } },
      select: { audience: true },
    })
    const storedAudience = resolveStoredAudience(existing?.audience, audience)
    return prisma.pushSubscription.upsert({
      where: {
        profileId_endpointHash: {
          profileId: profile.id,
          endpointHash,
        },
      },
      create: {
        profileId: profile.id,
        endpoint: input.endpoint,
        endpointHash,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        browser: input.browser,
        platform: input.platform,
        audience: storedAudience,
        isActive: true,
        lastUsedAt: new Date(),
        preferences: { create: preferenceData },
      },
      update: {
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        browser: input.browser,
        platform: input.platform,
        audience: storedAudience,
        isActive: true,
        lastUsedAt: new Date(),
      },
      include: { preferences: true },
    })
  })

  let preferences = sub.preferences
  if (!preferences) {
    preferences = await retryOnUniqueConflict(() =>
      prisma.pushNotificationPreference.upsert({
        where: { pushSubscriptionId: sub.id },
        create: { pushSubscriptionId: sub.id, ...preferenceData },
        update: preferenceData,
      })
    )
  } else if (hasPreferencePayload) {
    // Re-enable / re-subscribe with explicit choices overwrites stored toggles.
    preferences = await prisma.pushNotificationPreference.update({
      where: { id: preferences.id },
      data: preferenceData,
    })
  }

  if (normalizeSubscriberKind(sub.audience) === 'follower' && input.guestId?.trim()) {
    await linkSavedContactsToDevice(profile.id, input.guestId, endpointHash).catch((error) =>
      logger.warn('push: could not link saved contacts to device', error)
    )
  }

  return {
    id: sub.id,
    subscribed: true,
    audience: normalizeSubscriberKind(sub.audience),
    preferences: preferencesToSnake(preferences),
  }
}

const PUBLIC_CARD_PREF_FIELDS = [
  'serviceUpdates',
  'portfolioUpdates',
  'contactUpdates',
  'offers',
  'businessHours',
  'news',
  'eventUpdates',
  'announcementUpdates',
  'themeUpdates',
] as const

const publicCardUpdatesOff = {
  serviceUpdates: false,
  portfolioUpdates: false,
  contactUpdates: false,
  offers: false,
  businessHours: false,
  news: false,
  eventUpdates: false,
  announcementUpdates: false,
  themeUpdates: false,
}

/** Public follow is on when this device still wants card updates. Owner operational alerts are separate. */
const wantsPublicCardUpdates = (sub: { audience: string | null; preferences: PushNotificationPreference | null }) => {
  if (normalizeSubscriberKind(sub.audience) === 'owner') {
    const prefs = sub.preferences
    if (!prefs) return true
    return PUBLIC_CARD_PREF_FIELDS.some((field) => prefs[field])
  }
  return true
}

const subscriptionStatus = async (slug: string, endpoint?: string, guestId?: string | null) => {
  const profile = await prisma.profile.findFirst({ where: { slug, isPublic: true } })
  if (!profile) throw new AppError(404, 'Profile not found')
  if (!endpoint) return { subscribed: false, preferences: null }

  const endpointHash = hashEndpoint(endpoint)
  const sub = await prisma.pushSubscription.findFirst({
    where: { profileId: profile.id, endpointHash, isActive: true },
    include: { preferences: true },
  })

  const following = Boolean(sub && wantsPublicCardUpdates(sub))
  // Visitors who saved their contact and allowed notifications before devices were linked: link
  // this phone to their saved contact on their next visit, so Wish & Outreach can push to it.
  if (sub && following && guestId?.trim() && normalizeSubscriberKind(sub.audience) === 'follower') {
    void linkSavedContactsToDevice(profile.id, guestId, endpointHash).catch((error) =>
      logger.warn('push: link saved contact on status failed', error)
    )
  }
  return {
    subscribed: following,
    preferences: following && sub ? preferencesToSnake(sub.preferences) : null,
  }
}

const updatePreferences = async (input: {
  profile_slug?: string
  profile_id?: string
  endpoint: string
  preferences: Partial<SnakeCasePreferences>
}) => {
  if (!input.endpoint?.trim()) throw new AppError(400, 'endpoint is required')
  if (!input.profile_id && !input.profile_slug) {
    throw new AppError(400, 'profile_slug or profile_id is required')
  }

  const profile = await resolvePublicProfile(input)
  const endpointHash = hashEndpoint(input.endpoint)
  const sub = await prisma.pushSubscription.findFirst({
    where: { profileId: profile.id, endpointHash, isActive: true },
    include: { preferences: true },
  })
  if (!sub) throw new AppError(404, 'Push subscription not found')

  const data = snakeToPrismaData(input.preferences || {})
  const preferences = sub.preferences
    ? await prisma.pushNotificationPreference.update({
        where: { id: sub.preferences.id },
        data,
      })
    : await prisma.pushNotificationPreference.create({
        data: { pushSubscriptionId: sub.id, ...data },
      })

  return {
    success: true,
    message: 'Your notification preferences were updated.',
    preferences: preferencesToSnake(preferences),
  }
}

const unsubscribe = async (input: { profile_slug?: string; profile_id?: string; endpoint: string }) => {
  if (!input.endpoint?.trim()) throw new AppError(400, 'endpoint is required')
  if (!input.profile_id && !input.profile_slug) {
    throw new AppError(400, 'profile_slug or profile_id is required')
  }

  const profile = await resolvePublicProfile(input)
  const endpointHash = hashEndpoint(input.endpoint.trim())
  const rows = await prisma.pushSubscription.findMany({
    where: { profileId: profile.id, endpointHash },
    select: { id: true, audience: true },
  })

  // Visitors who Allowed notifications are follower rows: turn the row off so this
  // card cannot push to the device again. An owner device on the same browser keeps
  // operational alerts (contact saved, repeat view, 1-on-1), but card updates and
  // announcements are switched off.
  const followerIds = rows.filter((row) => normalizeSubscriberKind(row.audience) !== 'owner').map((row) => row.id)
  const ownerIds = rows.filter((row) => normalizeSubscriberKind(row.audience) === 'owner').map((row) => row.id)

  if (followerIds.length) {
    await prisma.pushSubscription.updateMany({
      where: { id: { in: followerIds } },
      data: { isActive: false },
    })
  }

  for (const pushSubscriptionId of ownerIds) {
    await prisma.pushNotificationPreference.upsert({
      where: { pushSubscriptionId },
      create: { pushSubscriptionId, ...publicCardUpdatesOff },
      update: publicCardUpdatesOff,
    })
  }

  return { unsubscribed: true, count: followerIds.length + ownerIds.length }
}

/** Same push endpoint under any profile — key mismatch / gone is device-wide. */
const deactivateEndpointEverywhere = async (endpoint: string, reason: string) => {
  const endpointHash = hashEndpoint(endpoint)
  const result = await prisma.pushSubscription.updateMany({
    where: { endpointHash, isActive: true },
    data: { isActive: false },
  })
  if (result.count > 0) {
    logger.info(`Deactivated ${result.count} push subscription(s) for endpoint (${reason})`)
  }
  return result.count
}

const sendOne = async (sub: { id: string; endpoint: string; p256dh: string; auth: string }, payload: PushPayload) => {
  if (isFcmEndpoint(sub.endpoint)) {
    return sendFcmNotification(sub, payload)
  }
  if (!config.VAPID.PUBLIC_KEY || !config.VAPID.PRIVATE_KEY) {
    logger.warn('Skipping web push send: VAPID keys not configured')
    return false
  }
  ensureVapid()
  try {
    await webpush.sendNotification(
      {
        endpoint: sub.endpoint,
        keys: { p256dh: sub.p256dh, auth: sub.auth },
      },
      JSON.stringify(webPushBody(payload)),
      // High urgency so locked / idle phones show it immediately (see webPushSendOptions).
      webPushSendOptions(String(payload.type))
    )
    await prisma.pushSubscription.update({
      where: { id: sub.id },
      data: { lastUsedAt: new Date() },
    })
    return true
  } catch (error) {
    const statusCode =
      typeof error === 'object' && error && 'statusCode' in error
        ? Number((error as { statusCode?: number }).statusCode)
        : undefined
    const body =
      typeof error === 'object' && error && 'body' in error ? String((error as { body?: unknown }).body ?? '') : ''
    // Apple returns 400 VapidPkHashMismatch when the subscription was created with a
    // different VAPID public key than the server is signing with — treat as dead.
    const vapidMismatch = Boolean(statusCode === 400 && /VapidPkHashMismatch/i.test(body))
    if (isServerSidePushRejection(body)) {
      // Our signature was refused (VAPID subject, keys or server clock). The device is fine:
      // keep it, and fix the server — before, this switched off every iPhone at once.
      logger.error('Web push rejected for a server-side reason; device kept active', {
        statusCode,
        body: body.slice(0, 300),
      })
      return false
    }
    if (isDeadPushResponse(statusCode, body)) {
      const reason = vapidMismatch ? 'VAPID key mismatch' : `HTTP ${statusCode ?? 'unknown'}`
      await deactivateEndpointEverywhere(sub.endpoint, reason)
      return false
    }
    logger.error('Failed to send web push', error)
    return false
  }
}

const isOperationalPushType = (type: string) =>
  type === 'meeting_alert' || type === 'viewer_return' || type === 'save_contact' || type === 'announcement_updates'

/** Preserve CRM/backoffice deep links; never rewrite `/crm` into `/vCard/crm`. */
const resolvePushOpenUrl = (partial: Pick<PushPayload, 'type' | 'url'>, slug?: string): string => {
  const raw = typeof partial.url === 'string' ? partial.url.trim() : ''
  if (/^https?:\/\//i.test(raw)) return raw
  if (/^\/(crm|admin|dashboard|vcards|settings|notifications|events|1-on-1|wish)\b/i.test(raw) || /^\/\?/.test(raw)) {
    return raw.startsWith('/') ? raw : `/${raw}`
  }
  if (isOperationalPushType(partial.type) && !raw) return '/crm'
  return normalizeFrontendPublicCardPath(raw || (slug ? buildFrontendPublicCardPath(slug) : undefined), slug)
}

const buildProfilePayload = async (
  profileId: string,
  partial: Omit<PushPayload, 'slug' | 'url' | 'businessName' | 'profile_id' | 'profileId'> &
    Partial<Pick<PushPayload, 'slug' | 'url' | 'businessName'>>,
  options?: { allowPrivate?: boolean }
): Promise<PushPayload | null> => {
  const profile = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { ...profileMediaSelect, isPublic: true },
  })
  const allowPrivate = options?.allowPrivate || skipsPublicProfileGate(partial.type)
  if (!profile || (!allowPrivate && (!profile.isPublic || !profile.slug))) return null

  // Identity ALWAYS comes from the profile being notified — never another card / caller cache.
  const slug = (profile.slug || '').trim() || undefined
  const businessName = profile.companyName?.trim() || profile.name?.trim() || slug || 'vBiz Me'
  const media = mediaFromProfile(profile)
  const icon = stillImageUrl(partial.icon) || media.icon
  const badge = stillImageUrl(partial.badge) || icon
  const image = stillImageUrl(partial.image) || icon

  const url = resolvePushOpenUrl(partial, slug)

  // Prefer caller-provided area/role-specific copy; never bare "Card updated" / "Update".
  const title = partial.title?.trim() || fallbackPushTitle(partial.type, businessName)
  const body = partial.body?.trim() || fallbackPushBody(partial.type, businessName)

  return {
    ...partial,
    title,
    body,
    type: partial.type,
    slug,
    url,
    businessName,
    cardName: profile.name?.trim() || businessName,
    icon,
    badge,
    image,
    avatarUrl: stillImageUrl(partial.avatarUrl) || media.avatarUrl,
    avatarImageUrl: stillImageUrl(partial.avatarImageUrl) || media.avatarImageUrl,
    profile_id: profile.id,
    profileId: profile.id,
  }
}

const normalizeEmails = (emails: string[]) => [
  ...new Set(emails.map((email) => email.trim().toLowerCase()).filter(Boolean)),
]

/**
 * Profiles directly owned by these emails that already have an active push device.
 * Matches profile contact email or profile.userId login — never companyUserId
 * (corporate parent must not receive member-card push fan-out).
 */
const profileIdsMatchingEmails = async (emails: string[]) => {
  const normalized = normalizeEmails(emails)
  if (!normalized.length) return [] as string[]

  const users = await prisma.user.findMany({
    where: { email: { in: normalized } },
    select: { id: true },
  })
  const userIds = users.map((user) => user.id)
  const profiles = await prisma.profile.findMany({
    where: {
      OR: [{ email: { in: normalized } }, ...(userIds.length ? [{ userId: { in: userIds } }] : [])],
    },
    select: {
      id: true,
      pushSubscriptions: { where: { isActive: true }, select: { id: true }, take: 1 },
    },
  })
  return profiles.filter((profile) => profile.pushSubscriptions.length > 0).map((profile) => profile.id)
}

const saverEmailsForProfile = async (profileId: string) => {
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
  return normalizeEmails([...guests, ...contacts].map((row) => row.email || ''))
}

/** Phones where the owner switched this card off. Their other cards must not deliver its alerts instead. */
const mutedOwnerAppEndpoints = async (profileId: string) => {
  const rows = await prisma.pushSubscription.findMany({
    where: { profileId, audience: 'owner', isActive: false, endpoint: { startsWith: 'fcm:' } },
    select: { endpoint: true },
  })
  return rows.map((row) => row.endpoint)
}

const sendToProfile = async (
  profileId: string,
  partial: Omit<PushPayload, 'slug' | 'url' | 'businessName' | 'profile_id' | 'profileId'> &
    Partial<Pick<PushPayload, 'slug' | 'url' | 'businessName'>>,
  options?: {
    includeSavers?: boolean
    allowPrivate?: boolean
    audience?: PushDeliveryAudience
    /** Cross-card dedupe: skip endpoints already notified for this logical event. */
    seenEndpoints?: Set<string>
    /** Owners only: also alert the company account that manages this member card. */
    includeManagers?: boolean
  }
) => {
  const deliveryAudience = options?.audience || defaultPushDeliveryAudience(partial.type)
  // Owner switched push alerts off (Settings → Notifications). The test alert still goes out so the
  // owner can check a device; customers' (followers') alerts are not affected.
  const ownerPushOff =
    deliveryAudience === 'owners' &&
    partial.type !== 'owner_test' &&
    !(await ownerChannelOnForProfile(profileId, 'push'))
  if (ownerPushOff && !options?.includeManagers) {
    return { sent: 0, skipped: true as const }
  }
  const allowPrivate = options?.allowPrivate || deliveryAudience === 'owners' || skipsPublicProfileGate(partial.type)
  const payload = await buildProfilePayload(
    profileId,
    {
      ...partial,
      ...(deliveryAudience === 'all'
        ? {}
        : { recipient: partial.recipient ?? (deliveryAudience === 'owners' ? 'owner' : 'customer') }),
    },
    { allowPrivate }
  )
  if (!payload) return { sent: 0, skipped: true as const }

  // Staff admins must not receive routine OWNER browser push (matrix §13).
  // Do NOT skip the whole card — public followers who only Allowed notifications
  // (no save-contact required) must still receive content / announcement pushes.
  let suppressOwnerSubsForStaff = false
  if (!staffAdminAllowsBrowserPush(payload.type)) {
    const ownerUser = await prisma.profile.findUnique({
      where: { id: profileId },
      select: { user: { select: { role: true } } },
    })
    const apiRole = ownerUser?.user?.role ? toApiRole(ownerUser.user.role) : ''
    if (isStaffRole(apiRole)) {
      suppressOwnerSubsForStaff = true
      if (deliveryAudience === 'owners') {
        return { sent: 0, skipped: true as const }
      }
    }
  }

  const kinds = subscriberKindsForDelivery(deliveryAudience)

  // Active subscriptions on THIS card for the responsible audience.
  // Follower = opted-in push subscriber (Allow notifications). Save-contact is NOT required.
  const subscriptions = await prisma.pushSubscription.findMany({
    where: {
      profileId,
      isActive: true,
      ...(kinds ? { audience: { in: kinds } } : {}),
    },
    include: { preferences: true },
  })

  // Owner alerts go to the card's DIRECT owner only (member when assigned, else corporate).
  if (deliveryAudience === 'owners') {
    const ownerRow = await prisma.profile.findUnique({
      where: { id: profileId },
      select: { userId: true, companyUserId: true },
    })
    // Merge the direct owner's devices registered on their OTHER cards, so closed-browser
    // Web Push works after the first Allow even when this card has a stale owner row.
    const ownerCardWhere = ownerRow ? ownerDeviceCardWhere(ownerRow) : null
    if (ownerCardWhere) {
      const siblingIds = await prisma.profile.findMany({
        where: ownerCardWhere,
        select: { id: true },
        take: 80,
      })
      const siblingProfileIds = siblingIds.map((row) => row.id).filter((id) => id !== profileId)
      if (siblingProfileIds.length) {
        const siblingSubs = await prisma.pushSubscription.findMany({
          where: {
            profileId: { in: siblingProfileIds },
            isActive: true,
            audience: 'owner',
          },
          include: { preferences: true },
        })
        const seenSubIds = new Set(subscriptions.map((row) => row.id))
        for (const sub of siblingSubs) {
          if (seenSubIds.has(sub.id)) continue
          subscriptions.push(sub)
          seenSubIds.add(sub.id)
        }
      }
    }

    // Member card: drop the corporate parent's devices, even if an older back office
    // registered them on this linked card. Corporate sees linked-card activity in the
    // dashboard, not as push / email / SMS.
    const corporateId = ownerRow ? excludedCorporateOwnerId(ownerRow) : null
    if (corporateId) {
      const corporateCardWhere = ownerDeviceCardWhere({ userId: corporateId })
      const corporateCards = corporateCardWhere
        ? await prisma.profile.findMany({ where: corporateCardWhere, select: { id: true }, take: 80 })
        : []
      if (corporateCards.length) {
        const corporateDevices = await prisma.pushSubscription.findMany({
          where: { profileId: { in: corporateCards.map((row) => row.id) }, isActive: true, audience: 'owner' },
          select: { endpointHash: true, updatedAt: true },
        })
        // Keep the member's own phone even if the company account was once signed in on it.
        const blocked = corporateBlockedEndpointHashes(
          subscriptions.filter((row) => row.audience === 'owner'),
          corporateDevices
        )
        if (blocked.size) {
          for (let index = subscriptions.length - 1; index >= 0; index -= 1) {
            const sub = subscriptions[index]
            if (phoneChoseCard(sub, profileId)) continue
            if (sub.audience === 'owner' && blocked.has(sub.endpointHash)) subscriptions.splice(index, 1)
          }
        }
      }
      // The member turned their own push off: only the manager's devices are left.
      if (ownerPushOff) subscriptions.length = 0
      if (options?.includeManagers && corporateCards.length) {
        const manager = await prisma.user.findUnique({ where: { id: corporateId }, select: { alertPush: true } })
        if (manager?.alertPush !== false) {
          subscriptions.push(
            ...(await prisma.pushSubscription.findMany({
              where: { profileId: { in: corporateCards.map((row) => row.id) }, isActive: true, audience: 'owner' },
              include: { preferences: true },
            }))
          )
        }
      }
    } else if (ownerPushOff) {
      return { sent: 0, skipped: true as const }
    }
  }

  let sent = 0
  // ONE push per device per event. A device is stored once per card it registered on
  // (an owner with 3 cards has 3 rows with the same endpoint) — without this set, every
  // caller that didn't pass seenEndpoints sent the same alert 2–3 times to one phone.
  const seen = options?.seenEndpoints ?? new Set<string>()
  const muted = new Set(deliveryAudience === 'owners' ? await mutedOwnerAppEndpoints(profileId) : [])
  for (const sub of subscriptions) {
    if (suppressOwnerSubsForStaff && sub.audience === 'owner') continue
    if (!preferenceAllows(sub.preferences, payload.type)) continue
    if (seen.has(sub.endpoint) || muted.has(sub.endpoint)) continue
    seen.add(sub.endpoint)
    if (await sendOne(sub, payload)) sent += 1
  }

  // Optional legacy fan-out (disabled by cardChangeAlsoReachesSavers). If re-enabled,
  // always keep the updated card’s slug/url so the notification opens the right card.
  const includeSavers = options?.includeSavers !== false && cardChangeAlsoReachesSavers(payload.type)
  if (includeSavers) {
    const saverIds = await profileIdsMatchingEmails(await saverEmailsForProfile(profileId))
    const sourcePartial = {
      ...partial,
      slug: payload.slug,
      url: payload.url,
      businessName: payload.businessName,
      title: payload.title,
      body: payload.body,
      type: payload.type,
    }
    for (const saverProfileId of saverIds) {
      if (saverProfileId === profileId) continue
      const extra = await sendToProfile(saverProfileId, sourcePartial, {
        includeSavers: false,
        allowPrivate: true,
        seenEndpoints: seen,
      })
      sent += extra.sent
    }
  }

  return { sent, skipped: false as const }
}

/** Fire-and-forget wrapper — never throws to callers. Audience defaults from push type. */
/**
 * Push to ONE visitor's browser (e.g. the browser that sent a 1-on-1 request or a note),
 * identified by the endpoint hash saved with that request. Works for visitors with no
 * vBiz Me account, as long as that browser allowed notifications on a vBiz card.
 */
const sendToVisitorDevice = async (input: {
  endpointHash: string | null | undefined
  /** Card the event belongs to — used for the notification icon / name / link. */
  profileId: string
  partial: Omit<PushPayload, 'slug' | 'url' | 'businessName' | 'profile_id' | 'profileId'> &
    Partial<Pick<PushPayload, 'slug' | 'url' | 'businessName'>>
  seenEndpoints?: Set<string>
}) => {
  const endpointHash = input.endpointHash?.trim()
  if (!endpointHash) return { sent: 0 }
  const onThisCard = await prisma.pushSubscription.findFirst({
    where: { endpointHash, profileId: input.profileId },
    include: { preferences: true },
  })
  // Unfollow on this card must not fall through to a subscription saved on another card.
  if (onThisCard && (!onThisCard.isActive || !wantsPublicCardUpdates(onThisCard))) return { sent: 0 }
  const sub =
    onThisCard ??
    (await prisma.pushSubscription.findFirst({
      where: { endpointHash, isActive: true },
      orderBy: { lastUsedAt: 'desc' },
    }))
  if (!sub || input.seenEndpoints?.has(sub.endpoint)) return { sent: 0 }
  const payload = await buildProfilePayload(
    input.profileId,
    { ...input.partial, recipient: 'customer' },
    { allowPrivate: true }
  )
  if (!payload) return { sent: 0 }
  const ok = await sendOne(sub, payload)
  if (ok) input.seenEndpoints?.add(sub.endpoint)
  return { sent: ok ? 1 : 0 }
}

/** Endpoint hash to save with a visitor request, only if that browser has an active subscription. */
const visitorEndpointHash = async (endpoint: string | null | undefined) => {
  const value = endpoint?.trim()
  if (!value) return null
  const endpointHash = hashEndpoint(value)
  const sub = await prisma.pushSubscription.findFirst({ where: { endpointHash, isActive: true }, select: { id: true } })
  return sub ? endpointHash : null
}

/**
 * Send ONE event to the devices of several cards — once per device. A person who owns
 * several of these cards (group meeting, all of a user's cards, a lead with 2 vBiz cards)
 * got one copy per card before, because each card was sent with its own dedupe set.
 * Fire-and-forget, like notifyProfileUpdate.
 */
const notifyProfilesOnce = (
  profileIds: Iterable<string>,
  partial: Parameters<typeof sendToProfile>[1],
  options: NonNullable<Parameters<typeof sendToProfile>[2]> = {}
) => {
  const ids = [...new Set([...profileIds].filter(Boolean))]
  if (!ids.length) return
  const seenEndpoints = options.seenEndpoints ?? new Set<string>()
  void (async () => {
    for (const id of ids) {
      try {
        await sendToProfile(id, partial, { ...options, seenEndpoints })
      } catch (error) {
        logger.error('Push send failed', { profileId: id, error })
      }
    }
  })()
}

const notifyProfileUpdate = (
  profileId: string,
  partial: Omit<PushPayload, 'slug' | 'url' | 'businessName' | 'profile_id' | 'profileId'> &
    Partial<Pick<PushPayload, 'slug' | 'url' | 'businessName'>>,
  options?: { audience?: PushDeliveryAudience; allowPrivate?: boolean; includeManagers?: boolean }
) => {
  void sendToProfile(profileId, partial, options).catch((error) => {
    logger.error('Background push notify failed', error)
  })
}

const sendTest = async (input: {
  profile_slug?: string
  profile_id?: string
  cardSlug?: string
  endpoint: string
  title?: string
  body?: string
}) => {
  const slug = input.profile_slug || input.cardSlug
  if (!input.endpoint?.trim()) throw new AppError(400, 'endpoint is required')
  if (!input.profile_id && !slug) {
    throw new AppError(400, 'profile_slug or profile_id is required')
  }

  const profile = await resolvePublicProfile({
    profile_id: input.profile_id,
    profile_slug: slug,
  })
  const endpointHash = hashEndpoint(input.endpoint)
  const sub = await prisma.pushSubscription.findFirst({
    where: { profileId: profile.id, endpointHash, isActive: true },
  })
  if (!sub) throw new AppError(404, 'Push subscription not found for this endpoint')

  const businessName = profile.companyName || profile.name || profile.slug || 'vBiz Me'
  const media = mediaFromProfile(profile)
  const payload: PushPayload = {
    title: input.title?.trim() || 'Test notification',
    body: input.body?.trim() || `${businessName} sent a test push notification.`,
    type: 'service_updates',
    slug: profile.slug || undefined,
    url: profile.slug ? buildFrontendPublicCardPath(profile.slug) : '/',
    businessName,
    ...media,
    profile_id: profile.id,
    profileId: profile.id,
  }

  const ok = await sendOne(sub, payload)
  return { sent: ok, message: ok ? 'Test notification sent.' : 'Failed to send test notification.' }
}

/**
 * Map post type names to follower preference keys.
 * Event-named posts no longer fan out via public `event_updates`
 * (meetings/CRM use participant `meeting_alert` instead).
 */
export const preferenceKeyForPostType = (postTypeName?: string | null): PushPreferenceKey | null => {
  const name = (postTypeName || '').toLowerCase()
  if (name.includes('event')) return 'event_updates'
  if (name.includes('announce')) return 'announcement_updates'
  if (name.includes('offer') || name.includes('promo')) return 'offers'
  return 'news'
}

export const preferenceKeyForCollection = (
  kind: 'services' | 'portfolios' | 'socialLinks' | 'experiences' | 'education' | 'skillTags' | 'reviews' | 'addresses'
): PushPreferenceKey | null => {
  switch (kind) {
    case 'services':
      return 'service_updates'
    case 'portfolios':
      return 'portfolio_updates'
    case 'socialLinks':
      return 'contact_updates'
    case 'experiences':
    case 'education':
    case 'skillTags':
      return 'business_hours'
    default:
      return null
  }
}

/**
 * The browser renewed this device's push endpoint (`pushsubscriptionchange`). The service
 * worker calls this directly, so every card this device was registered on (owner AND
 * follower rows) moves to the new endpoint without anyone opening the back office.
 * Possession of the old endpoint (a secret only that browser holds) authorises the move.
 */
const rotateEndpoint = async (input: {
  oldEndpoint: string
  endpoint: string
  keys: { p256dh: string; auth: string }
}) => {
  const oldHash = hashEndpoint(input.oldEndpoint.trim())
  const endpoint = input.endpoint.trim()
  const newHash = hashEndpoint(endpoint)
  const rows = await prisma.pushSubscription.findMany({ where: { endpointHash: oldHash } })
  let rotated = 0
  for (const row of rows) {
    const keysAndState = {
      endpoint,
      endpointHash: newHash,
      p256dh: input.keys.p256dh,
      auth: input.keys.auth,
      lastUsedAt: new Date(),
    }
    if (oldHash === newHash) {
      await prisma.pushSubscription.update({ where: { id: row.id }, data: keysAndState })
      rotated += 1
      continue
    }
    const clash = await prisma.pushSubscription.findUnique({
      where: { profileId_endpointHash: { profileId: row.profileId, endpointHash: newHash } },
      select: { id: true, audience: true, isActive: true },
    })
    if (clash) {
      // New endpoint already saved on this card (client re-registered first): keep that row,
      // never losing the owner role, and drop the dead one. An unfollowed row stays off.
      await prisma.pushSubscription.update({
        where: { id: clash.id },
        data: {
          ...keysAndState,
          isActive: clash.isActive || row.isActive,
          audience: resolveStoredAudience(clash.audience, normalizeSubscriberKind(row.audience)),
        },
      })
      await prisma.pushSubscription.delete({ where: { id: row.id } })
    } else {
      await prisma.pushSubscription.update({ where: { id: row.id }, data: keysAndState })
    }
    rotated += 1
  }
  if (rotated) logger.info('Push endpoint rotated', { rotated })
  return { rotated }
}

/** Owner backoffice "Send test alert": max delay so the owner has time to lock the phone. */
const OWNER_TEST_MAX_DELAY_SECONDS = 30

/**
 * Owner self-test for lock-screen alerts. Reports whether THIS browser endpoint is a
 * registered owner device for the card (or a sibling card of the same owner), how many
 * owner devices exist, then sends one high-urgency push to all of them after a delay.
 */
const sendOwnerTest = async (input: { profileId: string; endpoint?: string; delaySeconds?: number }) => {
  const profile = await prisma.profile.findUnique({
    where: { id: input.profileId },
    select: { id: true, userId: true, companyUserId: true },
  })
  if (!profile) throw new AppError(404, 'Profile not found')

  const ownerCardWhere = ownerDeviceCardWhere(profile)
  const relatedIds = ownerCardWhere
    ? (
        await prisma.profile.findMany({
          where: ownerCardWhere,
          select: { id: true },
          take: 80,
        })
      ).map((row) => row.id)
    : []
  const profileIds = [...new Set([profile.id, ...relatedIds])]

  const ownerSubs = await prisma.pushSubscription.findMany({
    where: { profileId: { in: profileIds }, isActive: true, audience: 'owner' },
    select: { endpointHash: true },
  })
  const devices = new Set(ownerSubs.map((row) => row.endpointHash)).size
  const endpoint = input.endpoint?.trim()
  const thisDeviceRegistered = endpoint ? ownerSubs.some((row) => row.endpointHash === hashEndpoint(endpoint)) : false

  if (devices === 0) {
    return { scheduled: false, devices, thisDeviceRegistered, delaySeconds: 0 }
  }

  const rawDelay = Number(input.delaySeconds)
  const delaySeconds = Number.isFinite(rawDelay)
    ? Math.min(OWNER_TEST_MAX_DELAY_SECONDS, Math.max(0, Math.round(rawDelay)))
    : 0

  const send = () =>
    sendToProfile(
      profile.id,
      {
        title: 'Test alert from vBiz Me',
        body: 'Lock-screen alerts are working. You will get alerts like this when someone saves your contact or views your card again.',
        type: 'owner_test',
        url: '/settings',
      },
      { audience: 'owners', allowPrivate: true, includeSavers: false }
    ).catch((error) => logger.error('Owner test push failed', error))

  if (delaySeconds > 0) setTimeout(() => void send(), delaySeconds * 1000)
  else void send()

  return { scheduled: true, devices, thisDeviceRegistered, delaySeconds }
}

const pushService = {
  getVapidPublicKey,
  subscribe,
  subscriptionStatus,
  updatePreferences,
  unsubscribe,
  rotateEndpoint,
  sendTest,
  sendOwnerTest,
  sendToVisitorDevice,
  visitorEndpointHash,
  mutedOwnerAppEndpoints,
  sendToProfile,
  notifyProfilesOnce,
  notifyProfileUpdate,
  profileIdsMatchingEmails,
  preferenceKeyForPostType,
  preferenceKeyForCollection,
  preferencesToSnake,
}

export default pushService
