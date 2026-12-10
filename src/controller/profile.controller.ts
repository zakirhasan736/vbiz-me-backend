import { isStaffRole } from '../constants/userRole'
import AppError from '../error/AppError'
import { assertCorporateBackOffice } from '../services/entitlement.service'
import profileService from '../services/profile.service'
import pushService from '../services/push.service'
import smsQuotaService from '../services/smsQuota.service'
import { buildOverviewPdf } from '../utils/buildOverviewPdf'
import catchAsyncError from '../utils/catchAsyncError'
import liveClicksHub from '../utils/liveClicksHub'
import { listMeta, parseListQuery } from '../utils/pagination'
import { prisma } from '../utils/prisma'
import { directCardOwnerId } from '../utils/pushAudience'
import sendResponse from '../utils/sendResponse'
import ProfileZodSchema from '../zodValidation/profile.zod'

const param = (value: string | string[]): string => (Array.isArray(value) ? value[0] : value)

const list = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const query = ProfileZodSchema.listProfilesQuery.parse(req.query)
  const data = await profileService.listProfilesPage(req.user.id, req.user.role, query)
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Profiles fetched',
    data,
    totalDoc: data.total,
    meta: listMeta(data.skip ?? query.skip, data.limit ?? query.limit, data.total),
  })
})

const smsQuota = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const query = ProfileZodSchema.smsQuotaQuery.parse(req.query)
  const ids = [
    ...new Set(
      query.ids
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ].slice(0, 100)
  if (!ids.length) {
    sendResponse(res, { success: true, statusCode: 200, message: 'SMS quota', data: [] })
    return
  }

  const visible = await prisma.profile.findMany({
    where: isStaffRole(req.user.role)
      ? { id: { in: ids } }
      : { id: { in: ids }, OR: [{ userId: req.user.id }, { companyUserId: req.user.id }] },
    select: { id: true },
  })
  const data = await smsQuotaService.smsQuotaAlertsForProfiles(visible.map((row) => row.id))
  sendResponse(res, { success: true, statusCode: 200, message: 'SMS quota', data })
})

const getOne = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.getOwned(param(req.params.id), req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'Profile fetched', data })
})

const create = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const body = ProfileZodSchema.createProfileBody.parse(req.body) as {
    name: string
    ownerUserId?: string
    creationKey?: string
    [key: string]: unknown
  }
  const data = await profileService.create(req.user.id, req.user.role, body)
  sendResponse(res, { success: true, statusCode: 201, message: 'Profile created', data })
})

const duplicate = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const raw = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null
  const hasMemberFields =
    raw &&
    ((typeof (raw as { email?: unknown }).email === 'string' && String((raw as { email?: unknown }).email).trim()) ||
      (typeof (raw as { name?: unknown }).name === 'string' && String((raw as { name?: unknown }).name).trim()))
  const member = hasMemberFields ? ProfileZodSchema.duplicateProfileBody.parse(raw) : undefined
  const data = await profileService.duplicate(param(req.params.id), req.user.id, req.user.role, member)
  sendResponse(res, { success: true, statusCode: 201, message: 'Profile duplicated as draft', data })
})

const update = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.update(param(req.params.id), req.user.id, req.user.role, req.body)
  sendResponse(res, { success: true, statusCode: 200, message: 'Profile updated', data })
})

const remove = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.remove(param(req.params.id), req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'Profile deleted', data })
})

const replaceEducation = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'education',
    items,
    (item) => ({
      institute: item.institute,
      degree: item.degree,
      fromDate: item.fromDate ? new Date(String(item.fromDate)) : null,
      toDate: item.toDate ? new Date(String(item.toDate)) : null,
      tillNow: Boolean(item.tillNow),
      description: item.description,
    })
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Education updated', data })
})

const replaceExperiences = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'experiences',
    items,
    (item) => ({
      company: item.company,
      jobTitle: item.jobTitle,
      description: item.description,
      fromDate: item.fromDate ? new Date(String(item.fromDate)) : null,
      toDate: item.toDate ? new Date(String(item.toDate)) : null,
      tillNow: Boolean(item.tillNow),
    })
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Experiences updated', data })
})

const replaceServices = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'services',
    items,
    (item) => ({
      id: item.id,
      corporateOwned: item.corporateOwned,
      title: item.title,
      description: item.description,
      status: item.status ?? 1,
      reviewUrl: item.reviewUrl,
      imageUrl: item.imageUrl,
      mediaFrame: item.mediaFrame,
    })
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Services updated', data })
})

const replacePortfolios = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'portfolios',
    items,
    (item) => {
      const featured =
        (typeof item.featuredImage === 'string' ? item.featuredImage.trim() : '') ||
        (typeof item.imageUrl === 'string' ? item.imageUrl.trim() : '') ||
        null
      return {
        id: item.id,
        corporateOwned: item.corporateOwned,
        title: item.title,
        description: item.description,
        status: String(item.status ?? '1'),
        url: item.url,
        featuredImage: featured,
        mediaFrame: item.mediaFrame,
        // Portfolio secondary attachments removed — always clear on save.
        attachmentUrl: null,
        attachmentName: null,
      }
    }
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Portfolios updated', data })
})

const replaceReviews = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'reviews',
    items,
    (item) => {
      const rawRating = typeof item.rating === 'number' ? item.rating : Number(item.rating)
      const rating = Number.isFinite(rawRating) ? Math.min(5, Math.max(1, Math.round(rawRating))) : 5
      return {
        id: item.id,
        corporateOwned: item.corporateOwned,
        author: item.author,
        text: item.text,
        rating,
        status: item.status ?? 1,
        imageUrl: typeof item.imageUrl === 'string' ? item.imageUrl : item.featuredImage,
        reviewUrl: typeof item.reviewUrl === 'string' ? item.reviewUrl : item.url,
        mediaFrame: item.mediaFrame,
      }
    }
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Reviews updated', data })
})

const replaceSkills = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const normalized = items
    .map((item) => ({
      name: typeof item.name === 'string' ? item.name.trim() : String(item.name ?? '').trim(),
      level:
        typeof item.level === 'string' && item.level.trim()
          ? item.level.trim()
          : item.level == null || item.level === ''
            ? null
            : String(item.level).trim() || null,
    }))
    .filter((item) => Boolean(item.name))
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'skillTags',
    normalized,
    (item) => ({
      name: item.name,
      level: item.level,
    })
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Skills updated', data })
})

const replaceSocialLinks = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const items = (Array.isArray(req.body) ? req.body : req.body.items || []) as Array<Record<string, unknown>>
  const data = await profileService.replaceCollection(
    param(req.params.id),
    req.user.id,
    req.user.role,
    'socialLinks',
    items,
    (item) => ({
      name: item.name,
      url: item.url,
      icon: item.icon,
    })
  )
  sendResponse(res, { success: true, statusCode: 200, message: 'Social links updated', data })
})

const getAboutMe = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.getAboutMe(param(req.params.id), req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'About Me fetched', data })
})

const upsertAboutMe = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const body = ProfileZodSchema.upsertAboutMeBody.parse(req.body || {})
  const data = await profileService.upsertAboutMe(param(req.params.id), req.user.id, req.user.role, {
    title: body.title == null ? null : String(body.title),
    description: body.description == null ? null : String(body.description),
    featuredMediaUrl:
      body.featuredMediaUrl == null && body.featured_image == null
        ? null
        : String(body.featuredMediaUrl ?? body.featured_image ?? ''),
    featuredMediaFocusY:
      body.featuredMediaFocusY === undefined && body.featured_media_focus_y === undefined
        ? undefined
        : (body.featuredMediaFocusY ?? body.featured_media_focus_y ?? null),
    galleryUrl: body.galleryUrl === undefined ? undefined : body.galleryUrl,
    galleryPreview: body.galleryPreview === undefined ? undefined : body.galleryPreview,
    status: body.status == null ? null : String(body.status),
  })
  sendResponse(res, { success: true, statusCode: 200, message: 'About Me updated', data })
})

const deleteAboutMe = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.deleteAboutMe(param(req.params.id), req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'About Me deleted', data })
})

const listPosts = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { skip, limit } = parseListQuery(req.query)
  const result = await profileService.listPosts(
    param(req.params.id),
    req.user.id,
    req.user.role,
    req.query.postType ? String(req.query.postType) : undefined,
    skip,
    limit
  )
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Posts fetched',
    data: result.items,
    totalDoc: result.total,
    meta: listMeta(result.skip, result.limit, result.total),
  })
})

const createPost = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.createPost(param(req.params.id), req.user.id, req.user.role, req.body)
  sendResponse(res, { success: true, statusCode: 201, message: 'Post created', data })
})

const updatePost = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.updatePost(param(req.params.postId), req.user.id, req.user.role, req.body)
  sendResponse(res, { success: true, statusCode: 200, message: 'Post updated', data })
})

const deletePost = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.deletePost(param(req.params.postId), req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'Post deleted', data })
})

const dashboard = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { period, scope } = ProfileZodSchema.dashboardPeriodQuery.parse(req.query)
  const data = await profileService.getDashboardStats(req.user.id, req.user.role, period, scope)
  sendResponse(res, { success: true, statusCode: 200, message: 'Dashboard stats', data })
})

const dashboardSummary = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { period, scope } = ProfileZodSchema.dashboardPeriodQuery.parse(req.query)
  const data = await profileService.getDashboardSummary(req.user.id, req.user.role, period, scope)
  res.set('Cache-Control', 'private, max-age=8, stale-while-revalidate=20')
  sendResponse(res, { success: true, statusCode: 200, message: 'Dashboard summary', data })
})

const recentEngagement = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const query = ProfileZodSchema.recentEngagementQuery.parse(req.query)
  const data = await profileService.listRecentEngagement(req.user.id, req.user.role, query)
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Recent engagement fetched',
    data,
    totalDoc: data.total,
    meta: listMeta(data.skip, data.limit, data.total),
  })
})

const checkSlug = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const query = ProfileZodSchema.checkSlugQuery.parse(req.query)
  const data = await profileService.checkSlugAvailability(query.slug, query.excludeId)
  sendResponse(res, { success: true, statusCode: 200, message: 'Slug availability', data })
})

const contacts = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { skip, limit } = parseListQuery(req.query, { limit: 50, max: 100 })
  const sourceRaw = String(req.query.source || 'guest_save')
    .trim()
    .toLowerCase()
  const source = sourceRaw === 'note' ? 'note' : sourceRaw === 'all' ? 'all' : 'guest_save'
  const data = await profileService.listContactsPage(req.user.id, req.user.role, {
    profileId: req.query.profileId ? String(req.query.profileId) : undefined,
    skip,
    limit,
    source: source === 'all' ? 'guest_save' : source,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Contacts fetched',
    data: data.items,
    totalDoc: data.total,
    meta: listMeta(data.skip, data.limit, data.total),
  })
})

const patchContact = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const body = ProfileZodSchema.patchContactBody.parse(req.body)
  const data = await profileService.patchContact(req.user.id, req.user.role, String(req.params.id), body)
  sendResponse(res, { success: true, statusCode: 200, message: 'Contact updated', data })
})

const deleteContact = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.deleteContact(req.user.id, req.user.role, String(req.params.id))
  sendResponse(res, { success: true, statusCode: 200, message: 'Contact deleted', data })
})

const exportContacts = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const csv = await profileService.exportContactsCsv(
    req.user.id,
    req.user.role,
    req.query.profileId ? String(req.query.profileId) : undefined
  )
  const stamp = new Date().toISOString().slice(0, 10)
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="corporate-leads_${stamp}.csv"`)
  res.status(200).send(csv)
})

const listTeamNotices = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  await assertCorporateBackOffice(req.user.id, req.user.role)
  const data = await profileService.listTeamNotices(req.user.id)
  sendResponse(res, { success: true, statusCode: 200, message: 'Team notices fetched', data })
})

const createTeamNotice = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  await assertCorporateBackOffice(req.user.id, req.user.role)
  const body = ProfileZodSchema.createTeamNoticeBody.parse(req.body)
  const data = await profileService.createTeamNotice(req.user.id, req.user.role, body)
  sendResponse(res, { success: true, statusCode: 201, message: 'Team notice created', data })
})

const deleteTeamNotice = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  await assertCorporateBackOffice(req.user.id, req.user.role)
  const data = await profileService.deleteTeamNotice(req.user.id, req.user.role, String(req.params.id))
  sendResponse(res, { success: true, statusCode: 200, message: 'Team notice deleted', data })
})

const packages = catchAsyncError(async (_req, res) => {
  const data = await profileService.listPackages()
  sendResponse(res, { success: true, statusCode: 200, message: 'Packages fetched', data })
})

const subscriptions = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.listSubscriptions(req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'Subscriptions fetched', data })
})

const entitlements = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const data = await profileService.getEntitlements(req.user.id, req.user.role)
  sendResponse(res, { success: true, statusCode: 200, message: 'Entitlements fetched', data })
})

const exportDashboard = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { period } = ProfileZodSchema.dashboardPeriodQuery.parse(req.query)
  const stats = await profileService.getDashboardStats(req.user.id, req.user.role, period)
  const pdf = await buildOverviewPdf(stats, period)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace(/Z$/, '')
  const periodLabel = period === 'all' ? 'all-time' : `last-${period}-days`
  const filename = `overview-${periodLabel}_${stamp}.pdf`
  res.setHeader('Content-Type', 'application/pdf')
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
  res.setHeader('Content-Length', String(pdf.length))
  res.status(200).send(pdf)
})

const weeklyEngagement = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { scope, profileId } = ProfileZodSchema.profileScopeQuery.parse(req.query)
  const data = await profileService.getWeeklyEngagement(req.user.id, req.user.role, scope, profileId)
  sendResponse(res, { success: true, statusCode: 200, message: 'Weekly engagement', data })
})

const consolidatedEngagement = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  await assertCorporateBackOffice(req.user.id, req.user.role)
  const { scope } = ProfileZodSchema.profileScopeQuery.parse(req.query)
  const data = await profileService.getConsolidatedEngagement(req.user.id, req.user.role, scope)
  sendResponse(res, { success: true, statusCode: 200, message: 'Consolidated engagement', data })
})

const liveClicks = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const userId = req.user.id
  const role = req.user.role

  const cleanup = liveClicksHub.subscribe(userId, res)
  try {
    const clicks = await profileService.getLiveSocialClicks(userId, role)
    liveClicksHub.publishSnapshot(userId, clicks)
  } catch (err) {
    cleanup()
    throw err
  }
  // Connection stays open until client disconnects; do not call res.end().
})

const socialClicks = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const { profileId } = ProfileZodSchema.profileScopeQuery.parse(req.query)
  const data = await profileService.getLiveSocialClicks(req.user.id, req.user.role, profileId)
  sendResponse(res, { success: true, statusCode: 200, message: 'Social clicks', data })
})

const socialClicksByCard = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  await assertCorporateBackOffice(req.user.id, req.user.role)
  const { scope } = ProfileZodSchema.profileScopeQuery.parse(req.query)
  const data = await profileService.getSocialClicksByCard(req.user.id, req.user.role, scope)
  sendResponse(res, { success: true, statusCode: 200, message: 'Social clicks by card', data })
})

/** Register this browser as an owner-device Web Push target for an owned card. */
const ownerPushSubscribe = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const profileId = param(req.params.id)
  await profileService.getOwned(profileId, req.user.id, req.user.role)

  const body = req.body as {
    endpoint: string
    keys: { p256dh: string; auth: string }
    browser?: string
    platform?: string
  }
  if (!body.endpoint?.trim() || !body.keys?.p256dh || !body.keys?.auth) {
    throw new AppError(400, 'endpoint and keys are required')
  }

  // Owner alerts belong to the card's DIRECT owner only. A corporate login (or staff
  // admin) can open a linked card, but must not register its device for that card's
  // owner alerts — corporate sees linked-card activity in the dashboard instead.
  const card = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { userId: true, companyUserId: true },
  })
  if (!card || directCardOwnerId(card) !== req.user.id) {
    sendResponse(res, {
      success: true,
      statusCode: 200,
      message: 'Not the direct owner of this card — owner push not registered',
      data: { subscribed: false, skipped: true, reason: 'not_direct_owner' },
    })
    return
  }

  const data = await pushService.subscribe({
    profile_id: profileId,
    endpoint: body.endpoint,
    keys: body.keys,
    browser: body.browser,
    platform: body.platform,
    audience: 'owner',
    allowPrivate: true,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: 'Owner push subscription saved',
    data,
  })
})

/** Owner backoffice: send a delayed test push to this owner's devices (lock-screen check). */
const ownerPushTest = catchAsyncError(async (req, res) => {
  if (!req.user) throw new AppError(403, 'Unauthorized')
  const profileId = param(req.params.id)
  await profileService.getOwned(profileId, req.user.id, req.user.role)

  const card = await prisma.profile.findUnique({
    where: { id: profileId },
    select: { userId: true, companyUserId: true },
  })
  if (!card || directCardOwnerId(card) !== req.user.id) {
    throw new AppError(400, 'Run the test alert from one of your own cards')
  }

  const body = (req.body || {}) as { endpoint?: string; delaySeconds?: number }
  const data = await pushService.sendOwnerTest({
    profileId,
    endpoint: typeof body.endpoint === 'string' ? body.endpoint : undefined,
    delaySeconds: typeof body.delaySeconds === 'number' ? body.delaySeconds : undefined,
  })
  sendResponse(res, {
    success: true,
    statusCode: 200,
    message: data.scheduled ? 'Test alert scheduled' : 'No owner devices registered for push',
    data,
  })
})

const profileController = {
  list,
  smsQuota,
  getOne,
  create,
  duplicate,
  update,
  remove,
  replaceEducation,
  replaceExperiences,
  replaceServices,
  replacePortfolios,
  replaceReviews,
  replaceSkills,
  replaceSocialLinks,
  getAboutMe,
  upsertAboutMe,
  deleteAboutMe,
  listPosts,
  createPost,
  updatePost,
  deletePost,
  dashboard,
  dashboardSummary,
  recentEngagement,
  weeklyEngagement,
  consolidatedEngagement,
  liveClicks,
  socialClicks,
  socialClicksByCard,
  checkSlug,
  exportDashboard,
  contacts,
  patchContact,
  deleteContact,
  exportContacts,
  listTeamNotices,
  createTeamNotice,
  deleteTeamNotice,
  packages,
  subscriptions,
  entitlements,
  ownerPushSubscribe,
  ownerPushTest,
}

export default profileController
