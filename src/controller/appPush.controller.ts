import { Request } from 'express'
import jwt from 'jsonwebtoken'
import config from '../configs/config'
import { toApiRole } from '../constants/userRole'
import AppError from '../error/AppError'
import appPushService from '../services/appPush.service'
import catchAsyncError from '../utils/catchAsyncError'
import { prisma } from '../utils/prisma'
import sendResponse from '../utils/sendResponse'

const param = (value: string | string[]): string => (Array.isArray(value) ? value[0] : value)

async function resolveOptionalUser(req: Request): Promise<{ id: string; email: string; role: string } | null> {
  if (req.user?.id) {
    return { id: req.user.id, email: req.user.email || '', role: req.user.role || 'vcard-owner' }
  }
  const cookieToken = req.cookies?.accessToken as string | undefined
  const header = req.headers.authorization
  const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined
  const token = cookieToken || bearer
  if (!token || !config.ACCESS_TOKEN.SECRET) return null

  try {
    const decoded = jwt.verify(token, config.ACCESS_TOKEN.SECRET) as { id?: string }
    if (!decoded?.id) return null
    const user = await prisma.user.findUnique({
      where: { id: decoded.id },
      select: { id: true, email: true, role: true },
    })
    if (!user) return null
    return { id: user.id, email: user.email, role: toApiRole(user.role) }
  } catch {
    return null
  }
}

const registerDevice = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.registerAppDevice({
    token: String(body.token || body.fcmToken || ''),
    platform: typeof body.platform === 'string' ? body.platform : 'android',
    model: typeof body.model === 'string' ? body.model : undefined,
    osVersion: typeof body.osVersion === 'string' ? body.osVersion : undefined,
    appVersion: typeof body.appVersion === 'string' ? body.appVersion : undefined,
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
    cardSlug: typeof body.cardSlug === 'string' ? body.cardSlug : undefined,
    audience: body.audience === 'owner' ? 'owner' : 'follower',
    userId: user?.id ?? null,
    browserEndpoint: typeof body.browserEndpoint === 'string' ? body.browserEndpoint : undefined,
    pauseBrowserPush: body.pauseBrowserPush !== false,
    capabilities:
      body.capabilities && typeof body.capabilities === 'object'
        ? { crm: (body.capabilities as { crm?: unknown }).crm === true }
        : undefined,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Device registered for vBiz Me Connects alerts',
    data,
  })
})

const updateDevicePrefs = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.updateAppDevicePrefs({
    token: String(body.token || body.deviceToken || ''),
    ownerPrefs:
      body.ownerPrefs && typeof body.ownerPrefs === 'object' ? (body.ownerPrefs as Record<string, boolean>) : undefined,
    cardSlug: typeof body.cardSlug === 'string' ? body.cardSlug : undefined,
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Notification preferences updated',
    data,
  })
})

const sendDeviceTest = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.sendAppDeviceTest({
    token: typeof body.token === 'string' ? body.token : undefined,
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
    cardSlug: typeof body.cardSlug === 'string' ? body.cardSlug : undefined,
    kind: typeof body.kind === 'string' ? body.kind : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    body: typeof body.body === 'string' ? body.body : undefined,
    userId: user?.id ?? null,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Test alert sent to vBiz Me Connects',
    data,
  })
})

const acknowledgeReceived = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Delivery receipt recorded',
    data: {
      eventId: String(body.eventId || ''),
      receivedAt: new Date().toISOString(),
    },
  })
})

const refreshSession = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.refreshAppSession(String(body.refreshToken || ''))
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'App session renewed',
    data,
  })
})

/** Emails of the other Back Office accounts linked on the same phone. */
const linkedEmails = (body: Record<string, unknown>) =>
  (Array.isArray(body.linkedEmails) ? body.linkedEmails : [])
    .filter((email): email is string => typeof email === 'string' && Boolean(email.trim()))
    .slice(0, 20)

const disconnectOwner = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.disconnectAppOwner(
    typeof body.deviceToken === 'string' ? body.deviceToken : undefined,
    {
      accountEmail: typeof body.accountEmail === 'string' ? body.accountEmail.trim() || undefined : undefined,
      linkedEmails: linkedEmails(body),
    }
  )
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Phone disconnected from Back Office',
    data,
  })
})

const connectBrowser = catchAsyncError(async (req, res) => {
  if (!req.user) {
    sendResponse(res, {
      success: false,
      statusCode: 403,
      message: 'Sign in required',
      data: null,
    })
    return
  }
  const browserEndpoint =
    typeof req.query.browserEndpoint === 'string'
      ? req.query.browserEndpoint
      : typeof (req.body as Record<string, unknown> | undefined)?.browserEndpoint === 'string'
        ? String((req.body as Record<string, unknown>).browserEndpoint)
        : undefined
  const data = await appPushService.createBrowserConnectToken({
    id: req.user.id,
    email: req.user.email || '',
    browserEndpoint,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Connect token created',
    data,
  })
})

const appBuild = (body: Record<string, unknown>) => ({
  ...(typeof body.appVersion === 'string' ? { appVersion: body.appVersion } : {}),
  ...(typeof body.platform === 'string' ? { platform: body.platform } : {}),
})

const exchangeBrowserConnect = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.exchangeBrowserConnectToken({
    exchangeToken: String(body.exchangeToken || body.token || ''),
    deviceToken: typeof body.deviceToken === 'string' ? body.deviceToken : undefined,
    browserEndpoint: typeof body.browserEndpoint === 'string' ? body.browserEndpoint : undefined,
    linkedEmails: linkedEmails(body),
    build: appBuild(body),
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Account connected to vBiz Me Connects',
    data,
  })
})

const connectCard = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.connectPublicCard({
    cardSlug: typeof body.cardSlug === 'string' ? body.cardSlug : undefined,
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
    deviceToken: String(body.deviceToken || body.token || ''),
    userId: user?.id ?? null,
    guestId: typeof body.guestId === 'string' ? body.guestId : undefined,
    browserEndpoint: typeof body.browserEndpoint === 'string' ? body.browserEndpoint : undefined,
    build: appBuild(body),
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Card connected in vBiz Me Connects',
    data,
  })
})

const listConnections = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const deviceToken = typeof req.query.deviceToken === 'string' ? req.query.deviceToken : undefined
  const data = await appPushService.listAppConnections({
    deviceToken,
    userId: user?.id ?? null,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Connections fetched',
    data,
  })
})

const updateConnection = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.updateAppConnection(param(req.params.id), {
    userId: user?.id ?? null,
    deviceToken: typeof body.deviceToken === 'string' ? body.deviceToken : undefined,
    muted: typeof body.muted === 'boolean' ? body.muted : undefined,
    preferences:
      body.preferences && typeof body.preferences === 'object'
        ? (body.preferences as Record<string, boolean>)
        : undefined,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Connection updated',
    data,
  })
})

const deleteConnection = catchAsyncError(async (req, res) => {
  const data = await appPushService.removeAppConnection(
    param(req.params.id),
    typeof req.query.deviceToken === 'string' ? req.query.deviceToken : undefined
  )
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Card unfollowed',
    data,
  })
})

const listNotifications = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const deviceToken = typeof req.query.deviceToken === 'string' ? req.query.deviceToken : undefined
  const filter = typeof req.query.filter === 'string' ? req.query.filter : undefined
  const data = await appPushService.listAppNotifications({
    deviceToken,
    userId: user?.id ?? null,
    filter,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Notifications fetched',
    data,
  })
})

const listCallerIdNumbers = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  // Not an empty list: the phone would delete the leads it already recognises.
  if (!user) throw new AppError(401, 'Log in to Back Office to identify callers')
  const data = await appPushService.listCallerIdNumbers(user)
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Caller ID numbers fetched',
    data,
  })
})

const createAnnouncementAction = catchAsyncError(async (req, res) => {
  const user = await resolveOptionalUser(req)
  const body = (req.body || {}) as Record<string, unknown>
  const data = await appPushService.publishQuickAnnouncement({
    user,
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
    cardSlug: typeof body.cardSlug === 'string' ? body.cardSlug : undefined,
    title: typeof body.title === 'string' ? body.title : undefined,
    body: String(body.body || body.message || ''),
  })
  sendResponse(res, {
    success: true,
    statusCode: 201,
    message: 'Announcement sent to card followers',
    data,
  })
})

const recordDeferredCard = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  const clientIp =
    (typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : undefined) || req.ip
  const data = await appPushService.recordDeferredCardHandoff({
    cardSlug: typeof body.cardSlug === 'string' ? body.cardSlug : undefined,
    profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
    guestId: typeof body.guestId === 'string' ? body.guestId : undefined,
    browserEndpoint: typeof body.browserEndpoint === 'string' ? body.browserEndpoint : undefined,
    clientIp,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Deferred card handoff recorded',
    data,
  })
})

const claimDeferredCard = catchAsyncError(async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>
  const clientIp =
    (typeof req.headers['x-forwarded-for'] === 'string' ? req.headers['x-forwarded-for'] : undefined) || req.ip
  const data = await appPushService.claimDeferredCardHandoff({
    deviceToken: typeof body.deviceToken === 'string' ? body.deviceToken : undefined,
    clientIp,
    build: appBuild(body),
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: data.matched ? 'Deferred card handoff claimed' : 'No pending card handoff',
    data,
  })
})

export default {
  registerDevice,
  updateDevicePrefs,
  sendDeviceTest,
  acknowledgeReceived,
  refreshSession,
  disconnectOwner,
  connectBrowser,
  exchangeBrowserConnect,
  connectCard,
  recordDeferredCard,
  claimDeferredCard,
  listConnections,
  updateConnection,
  deleteConnection,
  listNotifications,
  listCallerIdNumbers,
  createAnnouncementAction,
}
