import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'
import { Prisma } from '../../generated/prisma/client'
import config from '../configs/config'
import { buildFrontendPublicCardPath } from '../constants/frontendPublicCardPath'
import { isStaffRole } from '../constants/userRole'
import AppError from '../error/AppError'
import {
  appAlertActions,
  appAlertUrl,
  describeAppAlert,
  mergeInboxRows,
  type AppAlertCategory,
  type AppAlertRecipient,
} from '../utils/appAlert'
import authUtils from '../utils/auth.utils'
import { toCallerLead, uniqueCallerLeads } from '../utils/callerLead'
import { crmLeadDisplayName } from '../utils/crmLeadOrigin'
import { crmProfileWhere, resolveCrmScopeKind } from '../utils/crmScope'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'
import { retryOnUniqueConflict } from '../utils/prismaErrors'
import { buildPublicCardPathWithTab } from '../utils/pushAreaDeepLink'
import { directCardOwnerId, resolveStoredAudience } from '../utils/pushAudience'
import { buildOwnerItemPath } from '../utils/pushOwnerDeepLink'
import type { PushPayload, SnakeCasePreferences } from './push.service'
import { mediaFromProfile, preferencesToSnake } from './push.service'

const F2_PREFIX = 'fcm:'

export const isFcmEndpoint = (endpoint?: string | null) =>
  typeof endpoint === 'string' && endpoint.trim().startsWith(F2_PREFIX)

export const toFcmEndpoint = (token: string) => {
  const trimmed = token.trim()
  return trimmed.startsWith(F2_PREFIX) ? trimmed : `${F2_PREFIX}${trimmed}`
}

export const extractFcmToken = (endpoint: string) => endpoint.trim().replace(/^fcm:/, '')

const hashEndpoint = (endpoint: string) => crypto.createHash('sha256').update(endpoint.trim()).digest('hex')

export type AppChannelId = 'leads' | 'crm' | 'meetings' | 'calls' | 'card_updates' | 'messages' | 'vbizme'

export type AppNotificationItem = {
  id: string
  eventId: string
  kind: string
  channel: AppChannelId
  category: AppAlertCategory
  audience: 'owner' | 'follower' | 'all'
  title: string
  body: string
  lockTitle: string
  lockBody: string
  cardName: string
  cardSlug: string
  cardIcon?: string
  profileId?: string
  leadName?: string
  leadCompany?: string
  leadPhone?: string
  url: string
  createdAt: string
  read: boolean
  actions?: Array<{ id: string; label: string; kind?: 'primary' | 'secondary' }>
}

type BrowserExchangeRow = {
  token: string
  userId: string
  email: string
  browserEndpoint?: string
  expiresAt: number
}

const browserExchanges = new Map<string, BrowserExchangeRow>()
const deviceNotifHistory = new Map<string, AppNotificationItem[]>()

export type AppOwnerPrefs = {
  leads: boolean
  meetings: boolean
  wishes: boolean
  notes: boolean
  dailyBrief: boolean
  callerId: boolean
}
type AppDeviceState = { ownerPrefs?: Partial<AppOwnerPrefs>; capabilities?: { crm?: boolean } }

const DEFAULT_OWNER_PREFS: AppOwnerPrefs = {
  leads: true,
  meetings: true,
  wishes: true,
  notes: true,
  dailyBrief: true,
  callerId: true,
}

export function readAppState(value: unknown): AppDeviceState {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as AppDeviceState) : {}
}

/** What the phone said about itself: its alert switches and whether it has the CRM. */
async function loadAppState(endpointHash: string): Promise<AppDeviceState> {
  const row = await prisma.pushSubscription.findFirst({
    where: { endpointHash, appState: { not: Prisma.DbNull } },
    orderBy: { updatedAt: 'desc' },
    select: { appState: true },
  })
  return readAppState(row?.appState)
}

/** Every card row of the phone holds the same state, so removing one card never loses it. */
async function saveAppState(endpointHash: string, patch: AppDeviceState): Promise<AppDeviceState> {
  const current = await loadAppState(endpointHash)
  const next: AppDeviceState = {
    ownerPrefs: { ...current.ownerPrefs, ...patch.ownerPrefs },
    capabilities: { ...current.capabilities, ...patch.capabilities },
  }
  await prisma.pushSubscription.updateMany({ where: { endpointHash }, data: { appState: next } })
  return next
}

/** Whether this phone wants the alert. Security, billing and vBiz Me alerts have no switch. */
export function appStateAllows(
  state: AppDeviceState,
  alert: { type: string; category: AppAlertCategory; recipient: AppAlertRecipient; crmOnly?: boolean }
): boolean {
  if (alert.crmOnly && state.capabilities?.crm !== true) return false
  if (alert.recipient !== 'owner') return true
  const prefs = { ...DEFAULT_OWNER_PREFS, ...state.ownerPrefs }
  if (alert.type === 'daily_brief') return prefs.dailyBrief
  switch (alert.category) {
    case 'lead':
    case 'returning':
      return prefs.leads
    case 'meeting':
      return prefs.meetings
    case 'wish':
      return prefs.wishes
    case 'note':
      return prefs.notes
    default:
      return true
  }
}

const CHANNEL_BY_CATEGORY: Record<AppAlertCategory, AppChannelId> = {
  lead: 'leads',
  returning: 'leads',
  meeting: 'meetings',
  note: 'leads',
  wish: 'messages',
  offer: 'card_updates',
  post: 'card_updates',
  card_update: 'card_updates',
  announcement: 'card_updates',
  vbizme: 'vbizme',
  test: 'vbizme',
}

/** The phone's own notification setting for this alert. `crm` is only for work alerts of an app that has the CRM. */
export function resolveAppChannel(
  category: AppAlertCategory,
  recipient: AppAlertRecipient,
  crmOnly = false
): AppChannelId {
  if (crmOnly) return 'crm'
  if (recipient === 'customer' && category === 'note') return 'messages'
  return CHANNEL_BY_CATEGORY[category]
}

/** First app version that draws alerts itself. Older ones need Android to draw them. */
const NATIVE_ALERTS_VERSION = [1, 1]

export function drawsOwnAlerts(browser?: string | null, platform?: string | null): boolean {
  const version = browser?.match(/^vBizMeConnect\/(\d+)\.(\d+)/)
  if (!version || platform === 'ios') return false
  const [major, minor] = [Number(version[1]), Number(version[2])]
  return major > NATIVE_ALERTS_VERSION[0] || (major === NATIVE_ALERTS_VERSION[0] && minor >= NATIVE_ALERTS_VERSION[1])
}

/** iPhone Focus may only be interrupted for people waiting on an answer, not for card news. */
const TIME_SENSITIVE_CHANNELS: AppChannelId[] = ['leads', 'meetings', 'messages']

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max - 1)}…` : value)

export function buildFcmMessage(token: string, payload: PushPayload, eventId: string, ownAlerts: boolean) {
  const cardName = payload.cardName || payload.businessName || 'vBiz Me'
  const alert = describeAppAlert({ ...payload, type: String(payload.type || ''), cardName })
  const channel = resolveAppChannel(alert.category, alert.recipient, payload.crmOnly)
  const icon = payload.icon || payload.avatarUrl || ''
  const [primary] = alert.actions
  const thread = payload.slug || payload.profileId || 'vbizme'
  return {
    token,
    // With a `notification` block Android draws a plain banner itself and the app never runs.
    ...(ownAlerts ? {} : { notification: { title: cardName, body: alert.lockText } }),
    data: {
      eventId,
      kind: String(payload.type || ''),
      channel,
      category: alert.category,
      recipient: alert.recipient,
      title: clip(payload.title, 120),
      body: clip(payload.body, 400),
      contextLine: clip(alert.contextLine, 90),
      cardName: clip(cardName, 80),
      cardSlug: String(payload.slug || ''),
      // FCM allows 4 KB in total.
      cardIcon: icon.length <= 1200 ? icon : '',
      profileId: String(payload.profileId || payload.profile_id || ''),
      url: appAlertUrl({ ...payload, ...alert, type: undefined }),
      lockTitle: clip(cardName, 80),
      lockBody: alert.lockText,
      isPublic: alert.isPublic ? '1' : '0',
      initials: alert.initials,
      avatarBg: alert.colors.bg,
      avatarFg: alert.colors.fg,
      primaryId: primary.id,
      primaryLabel: primary.label,
      sentAt: String(Date.now()),
      ...(ownAlerts && alert.recipient === 'owner' && payload.callerLead ? { callerLead: payload.callerLead } : {}),
    },
    android: {
      priority: 'HIGH' as const,
      ...(ownAlerts
        ? {}
        : {
            notification: { channel_id: channel, visibility: alert.isPublic ? 'PUBLIC' : 'PRIVATE', sound: 'default' },
          }),
    },
    apns: {
      headers: { 'apns-priority': '10', 'apns-push-type': 'alert' },
      payload: {
        aps: {
          alert: { title: cardName, subtitle: alert.lockText, body: alert.isPublic ? payload.body : alert.lockText },
          sound: 'default',
          'mutable-content': 1,
          'interruption-level': TIME_SENSITIVE_CHANNELS.includes(channel) ? 'time-sensitive' : 'active',
          'thread-id': thread,
        },
      },
    },
  }
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null

async function getFirebaseAccessToken(): Promise<{ projectId: string; accessToken: string } | null> {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim()
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim()
  const privateKeyRaw = process.env.FIREBASE_PRIVATE_KEY?.trim()

  let sa: { project_id?: string; client_email?: string; private_key?: string } | null = null
  if (rawJson) {
    try {
      sa = JSON.parse(rawJson) as { project_id?: string; client_email?: string; private_key?: string }
    } catch {
      try {
        sa = JSON.parse(Buffer.from(rawJson, 'base64').toString('utf8')) as {
          project_id?: string
          client_email?: string
          private_key?: string
        }
      } catch {
        sa = null
      }
    }
  } else if (projectId && clientEmail && privateKeyRaw) {
    sa = {
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKeyRaw.replace(/\\n/g, '\n'),
    }
  }

  if (!sa?.project_id || !sa?.client_email || !sa?.private_key) {
    return null
  }

  const now = Math.floor(Date.now() / 1000)
  if (cachedAccessToken && cachedAccessToken.expiresAt > now + 60) {
    return { projectId: sa.project_id, accessToken: cachedAccessToken.token }
  }

  try {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
    const claim = Buffer.from(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: now,
        exp: now + 3600,
      })
    ).toString('base64url')
    const signer = crypto.createSign('RSA-SHA256')
    signer.update(`${header}.${claim}`)
    const signature = signer.sign(sa.private_key, 'base64url')
    const assertion = `${header}.${claim}.${signature}`

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    })
    if (!res.ok) return null
    const data = (await res.json()) as { access_token?: string; expires_in?: number }
    if (!data.access_token) return null
    cachedAccessToken = {
      token: data.access_token,
      expiresAt: now + (data.expires_in || 3500),
    }
    return { projectId: sa.project_id, accessToken: data.access_token }
  } catch (err) {
    logger.warn('FCM OAuth token mint failed', err)
    return null
  }
}

export async function sendFcmNotification(
  sub: { id: string; endpoint: string; browser?: string | null; platform?: string | null },
  payload: PushPayload
): Promise<boolean> {
  const fcmToken = extractFcmToken(sub.endpoint)
  const eventId = payload.eventId || `${payload.type}:${Date.now()}`

  const device =
    sub.browser !== undefined
      ? sub
      : await prisma.pushSubscription
          .findFirst({
            where: { endpointHash: hashEndpoint(sub.endpoint) },
            orderBy: { updatedAt: 'desc' },
            select: { browser: true, platform: true },
          })
          .catch(() => null)
  const state = await loadAppState(hashEndpoint(sub.endpoint)).catch((): AppDeviceState => ({}))
  const message = buildFcmMessage(fcmToken, payload, String(eventId), drawsOwnAlerts(device?.browser, device?.platform))
  const { data } = message
  const wanted = appStateAllows(state, {
    type: String(payload.type || ''),
    category: data.category,
    recipient: data.recipient,
    crmOnly: payload.crmOnly,
  })
  if (!wanted) return false

  const item: AppNotificationItem = {
    id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    eventId,
    kind: String(payload.type || 'card_updates'),
    channel: data.channel,
    category: data.category,
    audience: data.recipient === 'owner' ? 'owner' : 'follower',
    title: payload.title,
    body: payload.body,
    lockTitle: data.lockTitle,
    lockBody: data.lockBody,
    cardName: data.cardName,
    cardSlug: payload.slug || '',
    cardIcon: payload.icon || payload.avatarUrl,
    profileId: payload.profileId || payload.profile_id,
    url: data.url,
    createdAt: new Date().toISOString(),
    read: false,
    actions: appAlertActions(data.category, data.recipient, String(payload.type || '')),
  }

  const existing = deviceNotifHistory.get(fcmToken) || []
  deviceNotifHistory.set(fcmToken, [item, ...existing.filter((x) => x.eventId !== eventId)].slice(0, 60))

  await prisma.pushSubscription
    .update({
      where: { id: sub.id },
      data: { lastUsedAt: new Date() },
    })
    .catch(() => undefined)

  const auth = await getFirebaseAccessToken()
  if (!auth) {
    // Still recorded in the in-app feed above, but nothing reached the phone.
    logger.warn('FCM is not configured; push was not delivered')
    return false
  }

  try {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message }),
    })

    if (!res.ok) {
      const detail = await res.text()
      if (res.status === 404 || res.status === 410 || /UNREGISTERED/i.test(detail)) {
        await prisma.pushSubscription.updateMany({
          where: { endpointHash: hashEndpoint(sub.endpoint), isActive: true },
          data: { isActive: false },
        })
      }
      logger.warn('FCM send returned non-200', { status: res.status, detail: detail.slice(0, 240) })
      return false
    }
    return true
  } catch (err) {
    logger.warn('FCM HTTP v1 request failed', err)
    return false
  }
}

const profileMediaSelect = {
  id: true,
  slug: true,
  name: true,
  companyName: true,
  designation: true,
  avatar: true,
  userId: true,
  companyUserId: true,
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

export async function pauseBrowserPushSubscriptions(input: {
  profileIds: string[]
  platform?: string
  audience?: 'owner' | 'follower'
  browserEndpoint?: string
}) {
  let pausedCount = 0
  const profileIds = [...new Set(input.profileIds.filter(Boolean))]

  // 1) If an exact browser Web Push endpoint was passed from the web tab / deep link, pause it for the cards the app now covers. Other cards keep their browser alerts.
  if (profileIds.length && input.browserEndpoint?.trim() && !isFcmEndpoint(input.browserEndpoint)) {
    const browserHash = hashEndpoint(input.browserEndpoint.trim())
    const res = await prisma.pushSubscription
      .updateMany({
        where: { endpointHash: browserHash, isActive: true, profileId: { in: profileIds } },
        data: { isActive: false },
      })
      .catch(() => ({ count: 0 }))
    pausedCount += res.count
  }

  // 2) For Owner devices on Android/iOS, also pause any non-FCM mobile browser Web Push rows on their owned cards
  // so the phone never gets duplicate Chrome + Native App alerts. Desktop & other-platform subscriptions stay untouched.
  if (profileIds.length && input.audience === 'owner') {
    const res = await prisma.pushSubscription
      .updateMany({
        where: {
          profileId: { in: profileIds },
          audience: 'owner',
          isActive: true,
          NOT: { endpoint: { startsWith: F2_PREFIX } },
          OR: [{ platform: { in: ['mobile', 'android'] } }, ...(input.platform === 'ios' ? [{ platform: 'ios' }] : [])],
        },
        data: { isActive: false },
      })
      .catch(() => ({ count: 0 }))
    pausedCount += res.count
  }

  return pausedCount
}

export async function registerAppDevice(input: {
  token: string
  platform?: 'android' | 'ios' | string
  model?: string
  osVersion?: string
  appVersion?: string
  profileId?: string
  cardSlug?: string
  audience?: 'owner' | 'follower'
  userId?: string | null
  browserEndpoint?: string
  pauseBrowserPush?: boolean
  /** Explicit connect / follow. A routine re-registration must not undo a mute. */
  reactivate?: boolean
  capabilities?: { crm?: boolean }
}) {
  const rawToken = (input.token || '').trim()
  if (!rawToken) throw new AppError(400, 'Device push token is required')

  const endpoint = toFcmEndpoint(rawToken)
  const endpointHash = hashEndpoint(endpoint)
  const platform = (input.platform || 'android').toLowerCase()
  const browser = `vBizMeConnect/${input.appVersion || '1.0.0'} (${input.model || platform})`

  const targetProfileIds = new Set<string>()
  const ownedProfileIds = new Set<string>()

  if (input.userId) {
    const owned = await prisma.profile.findMany({
      where: { OR: [{ userId: input.userId }, { companyUserId: input.userId }] },
      select: { id: true, userId: true, companyUserId: true },
      take: 500,
    })
    for (const card of owned) {
      // Own cards and member cards this account manages. Each can be switched off later.
      ownedProfileIds.add(card.id)
      if (input.audience === 'owner') targetProfileIds.add(card.id)
    }
  }

  if (input.profileId?.trim()) {
    targetProfileIds.add(input.profileId.trim())
  } else if (input.cardSlug?.trim()) {
    const card = await prisma.profile.findFirst({
      where: { slug: input.cardSlug.trim() },
      select: { id: true },
    })
    if (card) targetProfileIds.add(card.id)
  }

  const registeredCards: Array<{ id: string; slug: string | null; name: string; audience: string }> = []
  for (const profileId of targetProfileIds) {
    const card = await prisma.profile.findUnique({
      where: { id: profileId },
      select: { id: true, slug: true, name: true },
    })
    if (!card) continue
    const sub = await retryOnUniqueConflict(async () => {
      const existing = await prisma.pushSubscription.findUnique({
        where: { profileId_endpointHash: { profileId: card.id, endpointHash } },
        select: { audience: true },
      })
      // Owner alerts contain lead details, so "owner" comes from the signed-in account, never from the request body.
      const cardAudience = ownedProfileIds.has(card.id) ? 'owner' : 'follower'
      // Following a card without its owner's login makes this phone a customer of it, even if an owner used the
      // phone before: otherwise it keeps getting owner alerts and never the card's news.
      const storedAudience =
        input.userId || input.reactivate ? cardAudience : resolveStoredAudience(existing?.audience, cardAudience)
      return prisma.pushSubscription.upsert({
        where: { profileId_endpointHash: { profileId: card.id, endpointHash } },
        create: {
          profileId: card.id,
          endpoint,
          endpointHash,
          p256dh: 'fcm_native_device',
          auth: 'fcm_native_auth',
          browser,
          platform,
          audience: storedAudience,
          isActive: true,
          lastUsedAt: new Date(),
          preferences: { create: {} },
        },
        update: {
          endpoint,
          // Unknown version: keep what the app reported last, it decides how alerts are drawn.
          ...(input.appVersion ? { browser, platform } : {}),
          audience: storedAudience,
          ...(input.reactivate ? { isActive: true } : {}),
          lastUsedAt: new Date(),
        },
      })
    })
    registeredCards.push({
      id: card.id,
      slug: card.slug,
      name: card.name,
      audience: sub.audience,
    })
  }

  const known = await loadAppState(endpointHash)
  if (input.capabilities || Object.keys(known).length) {
    // Also copies the phone's switches onto cards that were just added.
    await saveAppState(endpointHash, { capabilities: input.capabilities })
  }

  const pausedBrowserSubscriptions =
    input.pauseBrowserPush !== false
      ? await pauseBrowserPushSubscriptions({
          profileIds: [...targetProfileIds],
          platform,
          audience: input.userId && input.audience === 'owner' ? 'owner' : 'follower',
          browserEndpoint: input.browserEndpoint,
        })
      : 0

  return {
    deviceToken: extractFcmToken(endpoint),
    endpoint,
    platform,
    registeredCards,
    pausedBrowserSubscriptions,
    fcmConfigured: Boolean(
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON ||
      (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY)
    ),
  }
}

export async function updateAppDevicePrefs(input: {
  token: string
  ownerPrefs?: Partial<{
    leads: boolean
    meetings: boolean
    wishes: boolean
    notes: boolean
    dailyBrief: boolean
    callerId: boolean
  }>
  cardSlug?: string
  profileId?: string
  preferences?: Partial<SnakeCasePreferences>
}) {
  const ownerPrefs = Object.fromEntries(
    Object.keys(DEFAULT_OWNER_PREFS)
      .map((key) => [key, input.ownerPrefs?.[key as keyof AppOwnerPrefs]])
      .filter(([, value]) => typeof value === 'boolean')
  ) as Partial<AppOwnerPrefs>
  const saved = await saveAppState(hashEndpoint(toFcmEndpoint(input.token)), { ownerPrefs })

  return {
    ownerPrefs: { ...DEFAULT_OWNER_PREFS, ...saved.ownerPrefs },
    updatedAt: new Date().toISOString(),
  }
}

export async function sendAppDeviceTest(input: {
  token?: string
  profileId?: string
  cardSlug?: string
  kind?: string
  title?: string
  body?: string
  userId?: string | null
}) {
  const rawToken = (input.token || '').trim()
  if (!rawToken) throw new AppError(400, 'Device push token is required')
  const endpoint = toFcmEndpoint(rawToken)
  const endpointHash = hashEndpoint(endpoint)

  let profile = input.profileId
    ? await prisma.profile.findUnique({ where: { id: input.profileId }, select: profileMediaSelect })
    : input.cardSlug
      ? await prisma.profile.findFirst({ where: { slug: input.cardSlug }, select: profileMediaSelect })
      : null

  if (!profile && input.userId) {
    profile = await prisma.profile.findFirst({
      where: { OR: [{ userId: input.userId }, { companyUserId: input.userId }] },
      select: profileMediaSelect,
    })
  }

  const businessName = profile?.companyName || profile?.name || 'vBiz Me Connects'
  const slug = profile?.slug || ''
  const media = profile ? mediaFromProfile(profile) : { icon: undefined, avatarUrl: undefined }

  let subId = 'virtual-sub'
  if (profile) {
    const sub = await prisma.pushSubscription.findFirst({
      where: { profileId: profile.id, endpointHash },
      select: { id: true },
    })
    if (sub) subId = sub.id
  }

  const payload: PushPayload = {
    title: input.title?.trim() || 'Test alert from vBiz Me',
    body: input.body?.trim() || `You’ll see alerts from ${profile?.name || businessName} like this one.`,
    type: input.kind?.trim() || 'owner_test',
    slug,
    businessName,
    url: slug ? buildFrontendPublicCardPath(slug) : '/',
    icon: media.icon,
    avatarUrl: media.avatarUrl,
    profileId: profile?.id,
    eventId: `test:${Date.now()}`,
  }

  const sent = await sendFcmNotification({ id: subId, endpoint }, payload)

  return {
    sent,
    notification: {
      eventId: payload.eventId,
      kind: payload.type,
      title: payload.title,
      body: payload.body,
      cardName: businessName,
      cardSlug: slug,
      cardIcon: media.icon,
      url: payload.url,
      createdAt: new Date().toISOString(),
    },
  }
}

const APP_SESSION_TTL = '60d'

/** Separate key so an app session token can never be used as a website access/refresh token. */
function appSessionSecret(): string {
  const base = config.REFRESH_TOKEN.SECRET
  if (!base) throw new AppError(500, 'App sessions are not configured')
  return `${base}:vbizme-connect-app`
}

/** Changes with the password, so changing it signs every phone out. */
const passwordVersion = (user: { password: string | null }) =>
  crypto
    .createHash('sha256')
    .update(user.password || '')
    .digest('hex')
    .slice(0, 16)

async function issueAppSession(user: Parameters<typeof authUtils.issueTokens>[0] & { password: string | null }) {
  return {
    accessToken: authUtils.issueTokens(user).accessToken,
    refreshToken: jwt.sign({ id: user.id, pv: passwordVersion(user) }, appSessionSecret(), {
      expiresIn: APP_SESSION_TTL,
    }),
  }
}

/** Website sessions last 24h; the phone renews its own so owners are not sent back to the browser every day. */
export async function refreshAppSession(refreshToken: string) {
  let payload: { id?: unknown; pv?: unknown }
  try {
    payload = jwt.verify(refreshToken, appSessionSecret()) as { id?: unknown; pv?: unknown }
  } catch {
    throw new AppError(401, 'App session expired. Log in to Back Office again.')
  }
  const user = typeof payload.id === 'string' ? await prisma.user.findUnique({ where: { id: payload.id } }) : null
  if (!user || user.deletedAt || payload.pv !== passwordVersion(user)) {
    throw new AppError(401, 'App session expired. Log in to Back Office again.')
  }
  return issueAppSession(user)
}

export async function createBrowserConnectToken(user: { id: string; email: string; browserEndpoint?: string }) {
  const token = crypto.randomBytes(24).toString('hex')
  browserExchanges.set(token, {
    token,
    userId: user.id,
    email: user.email,
    browserEndpoint: user.browserEndpoint,
    expiresAt: Date.now() + 5 * 60 * 1000,
  })
  return {
    exchangeToken: token,
    deepLink: `vbizme://connect?token=${token}`,
    expiresInSeconds: 300,
  }
}

type AppBuild = { appVersion?: string; platform?: string }

/** Every card the accounts with these emails own or manage. */
async function managedCardIdsOf(emails: string[]): Promise<string[]> {
  if (!emails.length) return []
  const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } })
  if (!users.length) return []
  const userIds = users.map((user) => user.id)
  const cards = await prisma.profile.findMany({
    where: { OR: [{ userId: { in: userIds } }, { companyUserId: { in: userIds } }] },
    select: { id: true },
  })
  return cards.map((card) => card.id)
}

export async function exchangeBrowserConnectToken(input: {
  exchangeToken: string
  build?: AppBuild
  deviceToken?: string
  browserEndpoint?: string
  /** Other Back Office accounts still linked on this phone. Their alerts keep coming. */
  linkedEmails?: string[]
}) {
  const row = browserExchanges.get(input.exchangeToken.trim())
  if (!row || row.expiresAt < Date.now()) {
    throw new AppError(400, 'Connect link expired or invalid. Please try again.')
  }
  browserExchanges.delete(input.exchangeToken.trim())

  const user = await prisma.user.findUnique({ where: { id: row.userId } })
  if (!user) throw new AppError(401, 'This account is no longer available')
  authUtils.assertCanAuthenticate(user)
  const tokens = await issueAppSession(user)

  let pausedBrowserSubscriptions = 0
  if (input.deviceToken) {
    const endpointHash = hashEndpoint(toFcmEndpoint(input.deviceToken))
    const managedCards = await prisma.profile.findMany({
      where: { OR: [{ userId: row.userId }, { companyUserId: row.userId }] },
      select: { id: true },
    })
    const managedIds = managedCards.map((card) => card.id)
    // Logging in again must not switch cards back on. After "Disconnect this phone" everything is off, so start fresh.
    const stillConnected = await prisma.pushSubscription.count({
      where: { endpointHash, audience: 'owner', isActive: true, profileId: { in: managedIds } },
    })
    const reg = await registerAppDevice({
      token: input.deviceToken,
      ...input.build,
      audience: 'owner',
      userId: row.userId,
      browserEndpoint: input.browserEndpoint || row.browserEndpoint,
      pauseBrowserPush: true,
      reactivate: stillConnected === 0,
    })
    // The phone may have belonged to another account: stop that account's owner alerts here,
    // unless the app says the account is still linked next to this one.
    const alsoLinkedIds = await managedCardIdsOf(input.linkedEmails || [])
    await prisma.pushSubscription.updateMany({
      where: {
        endpointHash,
        audience: 'owner',
        profileId: { notIn: [...managedIds, ...alsoLinkedIds] },
      },
      data: { isActive: false },
    })
    pausedBrowserSubscriptions = reg.pausedBrowserSubscriptions
  }

  const { ownerCards } = await listAppConnections({ deviceToken: input.deviceToken, userId: row.userId })

  return {
    userId: row.userId,
    email: row.email,
    name: user.name,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    pausedBrowserSubscriptions,
    cards: ownerCards,
  }
}

export async function connectPublicCard(input: {
  build?: AppBuild
  cardSlug?: string
  profileId?: string
  deviceToken: string
  userId?: string | null
  guestId?: string
  browserEndpoint?: string
}) {
  if (!input.profileId && !input.cardSlug?.trim()) throw new AppError(400, 'Card is required')

  const card = input.profileId
    ? await prisma.profile.findUnique({ where: { id: input.profileId }, select: profileMediaSelect })
    : await prisma.profile.findFirst({ where: { slug: input.cardSlug?.trim() }, select: profileMediaSelect })

  if (!card) {
    throw new AppError(404, 'vBiz Me card not found')
  }

  const reg = await registerAppDevice({
    token: input.deviceToken,
    ...input.build,
    profileId: card.id,
    audience: 'follower',
    userId: input.userId,
    browserEndpoint: input.browserEndpoint,
    pauseBrowserPush: true,
    reactivate: true,
  })

  // Link this customer's native app device (`endpointHash`) to their saved contact (`GuestUserData`)
  // and any open 1-on-1 request (`OneOnOneRequest.guestPushEndpointHash`) or note (`UserNote.meta.pushEndpointHash`)
  // so 1-on-1 updates, Wishes & Outreach, and Note replies reach their mobile app with ZERO login and ZERO OTP!
  const endpointHash = hashEndpoint(reg.endpoint)
  const guestId = (input.guestId || '').trim()

  try {
    // Only this browser's own guestId may link personal data. Guessing by "most recent save"
    // would send one visitor's replies and meetings to another visitor's phone.
    const matchedGuests = guestId
      ? await prisma.guestUserData.findMany({
          where: { profileId: card.id, meta: { path: ['guestId'], equals: guestId } },
          select: { id: true, email: true, phone: true, meta: true },
          take: 10,
        })
      : []

    for (const g of matchedGuests) {
      const meta =
        g.meta && typeof g.meta === 'object' && !Array.isArray(g.meta) ? (g.meta as Record<string, unknown>) : {}
      await prisma.guestUserData
        .update({
          where: { id: g.id },
          data: {
            meta: {
              ...meta,
              pushEndpointHash: endpointHash,
              ...(guestId ? { guestId } : {}),
            },
          },
        })
        .catch(() => undefined)

      if (g.email) {
        await prisma.oneOnOneRequest
          ?.updateMany({
            where: { profileId: card.id, guestEmail: g.email.toLowerCase() },
            data: { guestPushEndpointHash: endpointHash },
          })
          .catch(() => undefined)
      }
    }

    const browserEndpoint = input.browserEndpoint?.trim()
    const noteOwner = [
      ...(guestId ? [{ meta: { path: ['guestId'], equals: guestId } }] : []),
      ...(browserEndpoint ? [{ meta: { path: ['pushEndpointHash'], equals: hashEndpoint(browserEndpoint) } }] : []),
    ]
    const ownNotes = noteOwner.length
      ? await prisma.userNote.findMany({
          where: { profileId: card.id, OR: noteOwner },
          orderBy: { createdAt: 'desc' },
          take: 10,
        })
      : []
    for (const n of ownNotes) {
      const nMeta =
        n.meta && typeof n.meta === 'object' && !Array.isArray(n.meta) ? (n.meta as Record<string, unknown>) : {}
      await prisma.userNote
        .update({
          where: { id: n.id },
          data: { meta: { ...nMeta, pushEndpointHash: endpointHash } },
        })
        .catch(() => undefined)
    }
  } catch (err) {
    logger.warn('connectPublicCard visitor link skipped', err)
  }

  return {
    connected: true,
    deviceToken: reg.deviceToken,
    endpointHash,
    card: {
      id: card.id,
      slug: card.slug,
      name: card.name,
      designation: card.designation,
      companyName: card.companyName,
      icon: mediaFromProfile(card).icon,
      role: reg.registeredCards[0]?.audience === 'owner' ? ('owner' as const) : ('follower' as const),
      muted: false,
    },
  }
}

export async function listAppConnections(input: { deviceToken?: string; userId?: string | null }) {
  const endpoint = input.deviceToken ? toFcmEndpoint(input.deviceToken) : null
  const endpointHash = endpoint ? hashEndpoint(endpoint) : null

  const ownerCards: Array<{
    id: string
    profileId: string
    slug: string
    name: string
    designation: string
    companyName: string
    icon?: string
    role: 'owner' | 'follower'
    muted: boolean
  }> = []

  const followedCards: typeof ownerCards = []
  const seenProfileIds = new Set<string>()

  if (input.userId) {
    const profiles = await prisma.profile.findMany({
      where: { OR: [{ userId: input.userId }, { companyUserId: input.userId }] },
      select: profileMediaSelect,
      orderBy: { updatedAt: 'desc' },
      take: 200,
    })
    // Their own cards first. Every card they manage is on until it is switched off here.
    const isOwn = (card: (typeof profiles)[number]) => directCardOwnerId(card) === input.userId
    for (const p of [...profiles.filter(isOwn), ...profiles.filter((card) => !isOwn(card))]) {
      seenProfileIds.add(p.id)
      ownerCards.push({
        id: `conn_owner_${p.id}`,
        profileId: p.id,
        slug: p.slug || p.id,
        name: p.name,
        designation: p.designation || 'Founder & CEO',
        companyName: p.companyName || 'vBiz Me',
        icon: mediaFromProfile(p).icon,
        role: 'owner',
        muted: false,
      })
    }
  }

  if (endpointHash) {
    const subs = await prisma.pushSubscription.findMany({
      where: { endpointHash },
      include: {
        preferences: true,
        profile: { select: profileMediaSelect },
      },
      orderBy: { updatedAt: 'desc' },
      take: 300,
    })
    for (const s of subs) {
      if (!s.profile) continue
      const ownedCard = ownerCards.find((c) => c.profileId === s.profileId)
      if (ownedCard) {
        ownedCard.id = s.id
        ownedCard.muted = s.audience === 'owner' ? !s.isActive : ownedCard.muted
        continue
      }
      if (seenProfileIds.has(s.profile.id)) continue
      // Left over from another account that used this phone.
      if (input.userId && s.audience === 'owner') continue
      seenProfileIds.add(s.profile.id)
      const item = {
        id: s.id,
        profileId: s.profile.id,
        slug: s.profile.slug || s.profile.id,
        name: s.profile.name,
        designation: s.profile.designation || 'Card Owner',
        companyName: s.profile.companyName || 'vBiz Me',
        icon: mediaFromProfile(s.profile).icon,
        role: (s.audience === 'owner' ? 'owner' : 'follower') as 'owner' | 'follower',
        muted: !s.isActive,
        preferences: preferencesToSnake(s.preferences),
      }
      if (item.role === 'owner') ownerCards.push(item)
      else followedCards.push(item)
    }
  }

  return {
    ownerCards,
    followedCards,
  }
}

/** Finds a connection on the calling phone only. Accepts a subscription id or the card's profile id. */
async function requireDeviceConnection(id: string, deviceToken?: string) {
  if (!deviceToken?.trim()) throw new AppError(400, 'Device push token is required')
  const existing = await prisma.pushSubscription.findFirst({
    where: {
      endpointHash: hashEndpoint(toFcmEndpoint(deviceToken)),
      OR: [{ id }, { profileId: id.replace(/^conn_owner_/, '') }],
    },
  })
  if (!existing) throw new AppError(404, 'This card is not connected on this phone')
  return existing
}

/**
 * The on/off switch of a card this account manages. A member's card has no row on the corporate owner's phone
 * until they use the switch, so it is saved here instead of answering "not connected".
 */
async function saveManagedCardSwitch(
  id: string,
  input: { deviceToken?: string; userId?: string | null; muted?: boolean }
) {
  if (typeof input.muted !== 'boolean' || !input.deviceToken?.trim()) return null
  const endpoint = toFcmEndpoint(input.deviceToken)
  const endpointHash = hashEndpoint(endpoint)
  const row = await prisma.pushSubscription.findFirst({
    where: { endpointHash, OR: [{ id }, { profileId: id.replace(/^conn_owner_/, '') }] },
  })
  if (row?.audience === 'owner') return row
  if (!input.userId) {
    if (id.startsWith('conn_owner_')) throw new AppError(401, 'Log in to Back Office again')
    return null
  }
  const card = await prisma.profile.findFirst({
    where: {
      id: row?.profileId || id.replace(/^conn_owner_/, ''),
      OR: [{ userId: input.userId }, { companyUserId: input.userId }],
    },
    select: { id: true },
  })
  if (!card) return null
  const latest = await prisma.pushSubscription.findFirst({
    where: { endpointHash },
    orderBy: { updatedAt: 'desc' },
    select: { browser: true, platform: true },
  })
  return retryOnUniqueConflict(() =>
    prisma.pushSubscription.upsert({
      where: { profileId_endpointHash: { profileId: card.id, endpointHash } },
      create: {
        profileId: card.id,
        endpoint,
        endpointHash,
        p256dh: 'fcm_native_device',
        auth: 'fcm_native_auth',
        browser: latest?.browser,
        platform: latest?.platform || 'android',
        audience: 'owner',
        isActive: !input.muted,
        lastUsedAt: new Date(),
        preferences: { create: {} },
      },
      update: { audience: 'owner', isActive: !input.muted },
    })
  )
}

export async function updateAppConnection(
  connectionId: string,
  input: {
    deviceToken?: string
    userId?: string | null
    muted?: boolean
    preferences?: Partial<SnakeCasePreferences>
  }
) {
  const existing =
    (await saveManagedCardSwitch(connectionId, input)) ??
    (await requireDeviceConnection(connectionId, input.deviceToken))
  const { id } = existing

  if (typeof input.muted === 'boolean') {
    await prisma.pushSubscription.update({
      where: { id },
      data: { isActive: !input.muted },
    })
  }

  if (input.preferences && Object.keys(input.preferences).length > 0) {
    const prefData: Record<string, boolean> = {}
    if (typeof input.preferences.service_updates === 'boolean')
      prefData.serviceUpdates = input.preferences.service_updates
    if (typeof input.preferences.portfolio_updates === 'boolean')
      prefData.portfolioUpdates = input.preferences.portfolio_updates
    if (typeof input.preferences.contact_updates === 'boolean')
      prefData.contactUpdates = input.preferences.contact_updates
    if (typeof input.preferences.offers === 'boolean') prefData.offers = input.preferences.offers
    if (typeof input.preferences.business_hours === 'boolean') prefData.businessHours = input.preferences.business_hours
    if (typeof input.preferences.news === 'boolean') prefData.news = input.preferences.news
    if (typeof input.preferences.event_updates === 'boolean') prefData.eventUpdates = input.preferences.event_updates
    if (typeof input.preferences.announcement_updates === 'boolean')
      prefData.announcementUpdates = input.preferences.announcement_updates
    if (typeof input.preferences.theme_updates === 'boolean') prefData.themeUpdates = input.preferences.theme_updates

    if (Object.keys(prefData).length > 0) {
      await prisma.pushNotificationPreference.upsert({
        where: { pushSubscriptionId: id },
        update: prefData,
        create: {
          pushSubscriptionId: id,
          ...prefData,
        },
      })
    }
  }

  return {
    id,
    muted: typeof input.muted === 'boolean' ? input.muted : !existing.isActive,
    updated: true,
  }
}

export async function removeAppConnection(connectionId: string, deviceToken?: string) {
  const existing = await requireDeviceConnection(connectionId, deviceToken)
  if (existing.audience === 'owner') {
    await prisma.pushSubscription.update({ where: { id: existing.id }, data: { isActive: false } })
  } else {
    // Deleted, not paused: a paused row would come back in the app as a muted card.
    await prisma.pushSubscription.delete({ where: { id: existing.id } })
  }
  return { id: existing.id, removed: true }
}

/**
 * "Disconnect this phone": stop owner alerts here. Followed cards stay.
 * With `accountEmail` only that account is unlinked; cards that `linkedEmails` also manage keep their switch.
 */
export async function disconnectAppOwner(
  deviceToken?: string,
  account?: { accountEmail?: string; linkedEmails?: string[] }
) {
  if (!deviceToken?.trim()) throw new AppError(400, 'Device push token is required')
  let onlyCards: string[] | null = null
  if (account?.accountEmail) {
    const kept = new Set(await managedCardIdsOf(account.linkedEmails || []))
    onlyCards = (await managedCardIdsOf([account.accountEmail])).filter((id) => !kept.has(id))
  }
  const res = await prisma.pushSubscription.updateMany({
    where: {
      endpointHash: hashEndpoint(toFcmEndpoint(deviceToken)),
      audience: 'owner',
      ...(onlyCards ? { profileId: { in: onlyCards } } : {}),
    },
    data: { isActive: false },
  })
  return { disconnected: res.count }
}

export async function listAppNotifications(input: { deviceToken?: string; userId?: string | null; filter?: string }) {
  const fcmToken = input.deviceToken ? extractFcmToken(input.deviceToken) : ''
  const stored = fcmToken ? deviceNotifHistory.get(fcmToken) || [] : []

  const dbItems: AppNotificationItem[] = []

  let dailyBrief = {
    newContacts: 0,
    returningVisitors: 0,
    meetingsToday: 0,
    notesReceived: 0,
  }

  if (input.userId) {
    const managed = await prisma.profile.findMany({
      where: { OR: [{ userId: input.userId }, { companyUserId: input.userId }] },
      select: profileMediaSelect,
      take: 200,
    })
    // The inbox lists the cards that are switched on for this phone.
    const switches = fcmToken
      ? await prisma.pushSubscription.findMany({
          where: { endpointHash: hashEndpoint(toFcmEndpoint(fcmToken)), audience: 'owner' },
          select: { profileId: true, isActive: true },
        })
      : []
    const switchedOn = new Map(switches.map((row) => [row.profileId, row.isActive]))
    const owned = managed.filter((card) => switchedOn.get(card.id) ?? true)
    const profileIds = owned.map((p) => p.id)
    const profileById = new Map(owned.map((p) => [p.id, { ...p, icon: mediaFromProfile(p).icon }]))

    if (profileIds.length) {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const [newContactsCount, meetingsTodayCount, notesTodayCount] = await Promise.all([
        prisma.guestUserData
          .count({
            where: { profileId: { in: profileIds }, createdAt: { gte: since24h } },
          })
          .catch(() => 0),
        prisma.oneOnOneRequest
          ?.count({
            where: { profileId: { in: profileIds }, createdAt: { gte: since24h } },
          })
          .catch(() => 0) ?? 0,
        prisma.userNote
          .count({
            where: { profileId: { in: profileIds }, createdAt: { gte: since24h } },
          })
          .catch(() => 0),
      ])
      const returningVisitorsCount = stored.filter(
        (s) => s.category === 'returning' && Date.parse(s.createdAt) >= since24h.getTime()
      ).length
      dailyBrief = {
        newContacts: newContactsCount,
        returningVisitors: returningVisitorsCount,
        meetingsToday: meetingsTodayCount,
        notesReceived: notesTodayCount,
      }
      const [recentGuests, recentOneOnOnes, recentNotes, recentWishes] = await Promise.all([
        prisma.guestUserData
          .findMany({
            where: { profileId: { in: profileIds } },
            orderBy: { createdAt: 'desc' },
            take: 15,
          })
          .catch(() => []),
        prisma.oneOnOneRequest
          ?.findMany({
            where: { profileId: { in: profileIds } },
            orderBy: { createdAt: 'desc' },
            take: 15,
          })
          .catch(() => []) ?? [],
        prisma.userNote
          .findMany({
            where: { profileId: { in: profileIds } },
            orderBy: { createdAt: 'desc' },
            take: 10,
          })
          .catch(() => []),
        prisma.crmEvent
          ?.findMany({
            where: { profileId: { in: profileIds } },
            orderBy: { createdAt: 'desc' },
            take: 15,
          })
          .catch(() => []) ?? [],
      ])

      for (const g of recentGuests) {
        const card = profileById.get(g.profileId)
        const leadName = crmLeadDisplayName(g) || 'New visitor'
        const cardName = card?.name || 'vBiz Me Card'
        dbItems.push({
          id: `guest_${g.id}`,
          eventId: `save_contact:${g.id}`,
          kind: 'lead_new',
          category: 'lead',
          channel: 'leads',
          audience: 'owner',
          title: leadName,
          body: `Saved your card ${cardName}`,
          lockTitle: cardName,
          lockBody: 'New lead',
          cardName,
          cardSlug: card?.slug || '',
          cardIcon: card?.icon,
          profileId: g.profileId,
          leadName,
          leadPhone: g.phone || undefined,
          url: buildOwnerItemPath('lead', g.id),
          createdAt: g.createdAt.toISOString(),
          read: false,
          actions: appAlertActions('lead', 'owner'),
        })
      }

      for (const r of recentOneOnOnes) {
        const card = profileById.get(r.profileId)
        const cardName = card?.name || 'vBiz Me Card'
        const statusBody = r.status === 'scheduled' ? 'Meeting confirmed' : r.message || 'Requested a 1-on-1'
        dbItems.push({
          id: `1on1_${r.id}`,
          eventId: `one_on_one:${r.id}`,
          kind: 'one_on_one_request',
          category: 'meeting',
          channel: 'meetings',
          audience: 'owner',
          title: r.guestName,
          body: statusBody,
          lockTitle: cardName,
          lockBody: '1-on-1 request',
          cardName,
          cardSlug: card?.slug || '',
          cardIcon: card?.icon,
          profileId: r.profileId,
          leadName: r.guestName,
          leadPhone: r.guestPhone || undefined,
          url: buildOwnerItemPath('request', r.id),
          createdAt: r.createdAt.toISOString(),
          read: r.status !== 'open',
          actions: appAlertActions('meeting', 'owner'),
        })
      }

      for (const n of recentNotes) {
        const card = profileById.get(n.profileId)
        const cardName = card?.name || 'vBiz Me Card'
        const nMeta =
          n.meta && typeof n.meta === 'object' && !Array.isArray(n.meta) ? (n.meta as Record<string, unknown>) : {}
        const senderName =
          (typeof nMeta.name === 'string' && nMeta.name.trim()) ||
          (typeof nMeta.senderName === 'string' && nMeta.senderName.trim()) ||
          'Card visitor'
        dbItems.push({
          id: `note_${n.id}`,
          eventId: `card_note:${n.id}`,
          kind: 'card_note',
          category: 'note',
          channel: 'leads',
          audience: 'owner',
          title: senderName,
          body: n.content ? `“${n.content.slice(0, 120)}”` : 'Left you a note',
          lockTitle: cardName,
          lockBody: 'New note on your card',
          cardName,
          cardSlug: card?.slug || '',
          cardIcon: card?.icon,
          profileId: n.profileId,
          url: buildOwnerItemPath('note', n.id),
          createdAt: n.createdAt.toISOString(),
          read: false,
          actions: appAlertActions('note', 'owner'),
        })
      }

      for (const w of recentWishes) {
        const card = profileById.get(w.profileId || owned[0].id)
        const cardName = card?.name || 'vBiz Me Card'
        const isDelivered = Boolean(w.reminderSentAt)
        dbItems.push({
          id: `wish_${w.id}`,
          eventId: `crm_wish:${w.id}`,
          kind: isDelivered ? 'wish_delivered' : 'wish_changed',
          category: 'wish',
          channel: 'messages',
          audience: 'owner',
          title: w.type || w.host || 'Wish & Outreach',
          body: isDelivered
            ? `Delivered · ${w.description ? w.description.slice(0, 80) : w.type || 'Wish'}`
            : `Scheduled · ${w.date || w.type || 'Wish'}`,
          lockTitle: cardName,
          lockBody: 'Wish & Outreach',
          cardName,
          cardSlug: card?.slug || '',
          cardIcon: card?.icon,
          profileId: w.profileId || undefined,
          url: buildOwnerItemPath('wish', w.id),
          createdAt: w.createdAt.toISOString(),
          read: false,
          actions: appAlertActions('wish', 'owner'),
        })
      }
    }
  }

  // Also include follower cards' announcements & updates for this device
  if (fcmToken) {
    const endpoint = toFcmEndpoint(fcmToken)
    const endpointHash = hashEndpoint(endpoint)
    const followerSubs = await prisma.pushSubscription
      .findMany({
        where: { endpointHash, isActive: true, audience: 'follower' },
        select: { profileId: true, profile: { select: profileMediaSelect } },
        take: 100,
      })
      .catch(() => [])

    const followedIds = followerSubs.map((s) => s.profileId)
    const followedById = new Map(
      followerSubs.map((s) => [s.profileId, { ...s.profile, icon: mediaFromProfile(s.profile).icon }])
    )
    if (followedIds.length) {
      const announcements = await prisma.announcementDirect
        .findMany({
          where: { profileId: { in: followedIds }, status: '1' },
          orderBy: { createdAt: 'desc' },
          take: 15,
        })
        .catch(() => [])

      for (const a of announcements) {
        const card = followedById.get(a.profileId)
        const cardName = card?.name || 'vBiz Me card'
        const slug = card?.slug || ''
        const eventId = `announce_db:${a.id}`
        if (stored.some((s) => s.eventId === eventId) || dbItems.some((d) => d.eventId === eventId)) continue
        dbItems.push({
          id: `ann_${a.id}`,
          eventId,
          kind: 'announcement_updates',
          category: 'announcement',
          channel: 'card_updates',
          audience: 'follower',
          title: a.title || `New announcement · ${cardName}`,
          body: a.description || 'Tap to view the latest update on the card.',
          lockTitle: cardName,
          lockBody: 'New announcement',
          cardName,
          cardSlug: slug,
          cardIcon: card?.icon,
          profileId: a.profileId,
          url: buildPublicCardPathWithTab(slug, 'announcement') || '/',
          createdAt: a.createdAt.toISOString(),
          read: false,
          actions: appAlertActions('announcement', 'customer'),
        })
      }

      // Personal customer notifications linked by this phone's `endpointHash`:
      // 1) Owner replied to a note left on the card (`UserNote.meta.pushEndpointHash`)
      const repliedNotes = await prisma.userNote
        .findMany({
          where: {
            profileId: { in: followedIds },
            meta: { path: ['pushEndpointHash'], equals: endpointHash },
          },
          orderBy: { updatedAt: 'desc' },
          take: 10,
        })
        .catch(() => [])

      for (const n of repliedNotes) {
        const metaObj =
          n.meta && typeof n.meta === 'object' && !Array.isArray(n.meta) ? (n.meta as Record<string, unknown>) : {}
        const adminObj =
          metaObj.admin && typeof metaObj.admin === 'object' && !Array.isArray(metaObj.admin)
            ? (metaObj.admin as Record<string, unknown>)
            : {}
        const lastReply = typeof adminObj.lastReply === 'string' ? adminObj.lastReply.trim() : ''
        if (!lastReply) continue
        const card = followedById.get(n.profileId)
        const cardName = card?.name || 'vBiz Me card'
        const slug = card?.slug || ''
        const eventId = `note_reply:${n.id}:${String(adminObj.lastReplyAt || '')}`
        if (stored.some((s) => s.eventId === eventId) || dbItems.some((d) => d.eventId === eventId)) continue
        dbItems.push({
          id: `notereply_${n.id}`,
          eventId,
          kind: 'note_replied',
          category: 'note',
          channel: 'messages',
          audience: 'follower',
          title: `${cardName} replied to your note`,
          body: `“${lastReply.slice(0, 120)}”`,
          lockTitle: cardName,
          lockBody: 'New reply on card',
          cardName,
          cardSlug: slug,
          cardIcon: card?.icon,
          profileId: n.profileId,
          url: buildFrontendPublicCardPath(slug),
          createdAt: n.updatedAt.toISOString(),
          read: false,
          actions: appAlertActions('note', 'customer'),
        })
      }

      // 2) 1-on-1 updates for this customer's device (`OneOnOneRequest.guestPushEndpointHash`)
      const customerOneOnOnes =
        (await prisma.oneOnOneRequest
          ?.findMany({
            where: {
              profileId: { in: followedIds },
              guestPushEndpointHash: endpointHash,
              status: { in: ['awaiting_guest', 'scheduled', 'cancelled'] },
            },
            orderBy: { updatedAt: 'desc' },
            take: 10,
          })
          .catch(() => [])) ?? []

      for (const reqRow of customerOneOnOnes) {
        const card = followedById.get(reqRow.profileId)
        const cardName = card?.name || 'vBiz Me card'
        const slug = card?.slug || ''
        const eventId = `cust_1on1:${reqRow.id}:${reqRow.status}`
        if (stored.some((s) => s.eventId === eventId) || dbItems.some((d) => d.eventId === eventId)) continue
        const statusTitle =
          reqRow.status === 'awaiting_guest'
            ? `${cardName} proposed 1-on-1 times`
            : reqRow.status === 'scheduled'
              ? `1-on-1 confirmed with ${cardName}`
              : `1-on-1 update from ${cardName}`
        dbItems.push({
          id: `cust1on1_${reqRow.id}`,
          eventId,
          kind: 'one_on_one_confirmed',
          category: 'meeting',
          channel: 'meetings',
          audience: 'follower',
          title: statusTitle,
          body: reqRow.proposedTitle || `Tap to view your 1-on-1 details with ${cardName}.`,
          lockTitle: cardName,
          lockBody: '1-on-1 update',
          cardName,
          cardSlug: slug,
          cardIcon: card?.icon,
          profileId: reqRow.profileId,
          url: `/1-on-1/${reqRow.id}`,
          createdAt: reqRow.updatedAt.toISOString(),
          read: false,
          actions: appAlertActions('meeting', 'customer'),
        })
      }
    }
  }

  const combined = mergeInboxRows(stored, dbItems)
  return {
    items: combined.slice(0, 50),
    unreadCount: combined.filter((i) => !i.read).length,
    dailyBrief,
  }
}

/** Most recent leads kept on one phone. */
const CALLER_LEADS_MAX = 5000

/** CRM leads with a phone number, from the cards linked to this account. */
export async function listCallerIdNumbers(user: { id: string; role: string }) {
  // Staff can open every card in the CRM, but their phone only recognises leads of their own cards.
  const ownCards = { OR: [{ userId: user.id }, { companyUserId: user.id }] }
  const cards = await prisma.profile.findMany({
    where: (isStaffRole(user.role) ? null : crmProfileWhere(user.id, resolveCrmScopeKind(user.role))) || ownCards,
    select: {
      id: true,
      name: true,
      slug: true,
      countryCode: true,
      addresses: { select: { country: true }, take: 1 },
    },
  })
  const cardById = new Map(cards.map((card) => [card.id, card]))
  const leads = cards.length
    ? await prisma.guestUserData.findMany({
        where: { profileId: { in: [...cardById.keys()] }, AND: [{ phone: { not: null } }, { NOT: { phone: '' } }] },
        select: { id: true, profileId: true, fullName: true, email: true, phone: true, meta: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: CALLER_LEADS_MAX,
      })
    : []
  const numbers = uniqueCallerLeads(leads.map((lead) => toCallerLead(lead, cardById.get(lead.profileId))))
  return { total: numbers.length, syncedAt: new Date().toISOString(), numbers }
}

export async function publishQuickAnnouncement(input: {
  user: { id: string; role: string } | null
  profileId?: string
  cardSlug?: string
  title?: string
  body: string
}) {
  if (!input.user) throw new AppError(401, 'Log in to Back Office to send an announcement')
  const message = (input.body || '').trim()
  if (!message) throw new AppError(400, 'Announcement text is required')
  const title = (input.title || 'New announcement').trim()

  const ownedOnly = isStaffRole(input.user.role)
    ? {}
    : { OR: [{ userId: input.user.id }, { companyUserId: input.user.id }] }
  const target = input.profileId ? { id: input.profileId } : input.cardSlug ? { slug: input.cardSlug } : null
  if (!target && isStaffRole(input.user.role)) throw new AppError(400, 'Choose a card for this announcement')

  const profile = await prisma.profile.findFirst({
    where: { ...(target || {}), ...ownedOnly },
    select: profileMediaSelect,
  })
  if (!profile) throw new AppError(403, 'You can only send announcements from your own card')

  const announcement = await prisma.announcementDirect.create({
    data: {
      profileId: profile.id,
      title,
      description: message,
      status: '1',
    },
  })

  const subs = await prisma.pushSubscription.findMany({
    where: {
      profileId: profile.id,
      isActive: true,
      endpoint: { startsWith: F2_PREFIX },
      OR: [{ preferences: { is: null } }, { preferences: { is: { announcementUpdates: true } } }],
    },
    select: { id: true, endpoint: true, browser: true, platform: true, audience: true },
  })
  const media = mediaFromProfile(profile)
  const slug = profile.slug || ''
  let delivered = 0
  for (const sub of subs) {
    const ok = await sendFcmNotification(sub, {
      title,
      body: message,
      type: 'announcement_updates',
      slug,
      businessName: profile.name || 'vBiz Me card',
      recipient: sub.audience === 'owner' ? 'owner' : 'customer',
      url: buildPublicCardPathWithTab(slug, 'announcement') || '/',
      icon: media.icon,
      avatarUrl: media.avatarUrl,
      profileId: profile.id,
      // Same id the inbox uses for this row, so the app shows it once.
      eventId: `announce_db:${announcement.id}`,
    })
    if (ok) delivered += 1
  }

  return {
    published: true,
    title,
    body: message,
    cardName: profile.name,
    cardSlug: slug,
    delivered,
    publishedAt: announcement.createdAt.toISOString(),
  }
}

type DeferredCardHandoff = {
  cardSlug: string
  profileId?: string
  guestId?: string
  browserEndpoint?: string
  expiresAt: number
}

/** Pending installs per network. Several people can share one IP, so each visitor keeps their own row. */
const deferredCardHandoffs = new Map<string, DeferredCardHandoff[]>()

function normalizeClientIp(raw?: string): string {
  const ip = (raw || '')
    .split(',')[0]
    .trim()
    .replace(/^::ffff:/, '')
  return ip || 'unknown'
}

export async function recordDeferredCardHandoff(input: {
  cardSlug?: string
  profileId?: string
  guestId?: string
  browserEndpoint?: string
  clientIp?: string
}) {
  const slug = (input.cardSlug || '').trim()
  const profileId = (input.profileId || '').trim() || undefined
  if (!slug && !profileId) {
    throw new AppError(400, 'cardSlug or profileId is required')
  }

  const key = normalizeClientIp(input.clientIp)
  const now = Date.now()
  for (const [k, rows] of deferredCardHandoffs.entries()) {
    const live = rows.filter((row) => row.expiresAt >= now)
    if (live.length) deferredCardHandoffs.set(k, live)
    else deferredCardHandoffs.delete(k)
  }

  const guestId = (input.guestId || '').trim() || undefined
  // The same visitor tapping install on another card replaces their earlier choice.
  const others = (deferredCardHandoffs.get(key) || []).filter((row) => !guestId || row.guestId !== guestId)
  deferredCardHandoffs.set(key, [
    ...others.slice(-19),
    {
      cardSlug: slug,
      profileId,
      guestId,
      browserEndpoint: (input.browserEndpoint || '').trim() || undefined,
      expiresAt: now + 15 * 60 * 1000,
    },
  ])

  return {
    recorded: true,
    cardSlug: slug,
    expiresInSeconds: 900,
  }
}

export async function claimDeferredCardHandoff(input: { deviceToken?: string; clientIp?: string; build?: AppBuild }) {
  const key = normalizeClientIp(input.clientIp)
  const pending = (deferredCardHandoffs.get(key) || []).filter((entry) => entry.expiresAt >= Date.now())
  // Two visitors on one network: the app asks the browser which card instead of guessing.
  if (pending.length !== 1) return { matched: false }
  const [row] = pending
  deferredCardHandoffs.delete(key)

  const deviceToken = (input.deviceToken || '').trim()
  if (deviceToken) {
    const connected = await connectPublicCard({
      cardSlug: row.cardSlug || undefined,
      profileId: row.profileId,
      deviceToken,
      build: input.build,
      guestId: row.guestId,
      browserEndpoint: row.browserEndpoint,
    }).catch(() => null)

    if (connected?.card) {
      return {
        matched: true,
        card: connected.card,
        guestId: row.guestId,
      }
    }
  }

  const profile = row.profileId
    ? await prisma.profile.findUnique({ where: { id: row.profileId }, select: profileMediaSelect })
    : await prisma.profile.findFirst({ where: { slug: row.cardSlug }, select: profileMediaSelect })

  if (!profile) {
    return { matched: false }
  }

  return {
    matched: true,
    card: {
      id: profile.id,
      profileId: profile.id,
      slug: profile.slug || profile.id,
      name: profile.name,
      designation: profile.designation || 'vBiz Me Card',
      companyName: profile.companyName || 'vBiz Me',
      icon: mediaFromProfile(profile).icon,
      role: 'follower' as const,
      muted: false,
    },
    guestId: row.guestId,
  }
}

export default {
  isFcmEndpoint,
  toFcmEndpoint,
  extractFcmToken,
  sendFcmNotification,
  registerAppDevice,
  updateAppDevicePrefs,
  sendAppDeviceTest,
  refreshAppSession,
  disconnectAppOwner,
  createBrowserConnectToken,
  exchangeBrowserConnectToken,
  connectPublicCard,
  recordDeferredCardHandoff,
  claimDeferredCardHandoff,
  listAppConnections,
  updateAppConnection,
  removeAppConnection,
  listAppNotifications,
  listCallerIdNumbers,
  publishQuickAnnouncement,
}
