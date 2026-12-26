import announcementService from '../services/announcement.service'
import appleWalletService from '../services/appleWallet.service'
import { issueLandingLiveToken, issuePublicLiveToken } from '../services/geminiLive.service'
import googleWalletService from '../services/googleWallet.service'
import landingDemoCardService from '../services/landingDemoCard.service'
import profileService from '../services/profile.service'
import publicCardService from '../services/publicCard.service'
import pushService from '../services/push.service'
import wishPageService from '../services/wishPage.service'
import catchAsyncError from '../utils/catchAsyncError'
import { logPublicSectionMedia } from '../utils/logPublicSectionMedia'
import { parseListQuery } from '../utils/pagination'
import { getPublicViewerIdentity } from '../utils/publicVisitor'
import sendPublicResponse from '../utils/sendPublicResponse'
import { resolveSlugRedirect } from '../utils/slugRedirects'

const param = (value: string | string[]): string => (Array.isArray(value) ? value[0] : value)

const getMyCard = catchAsyncError(async (req, res) => {
  const data = await publicCardService.getMyCardBySlug(param(req.params.slug))
  res.setHeader('Cache-Control', 'no-store')
  // profile_view is tracked client-side via POST /track-event with guestId (once per guest).
  sendPublicResponse(res, { success: true, data })
})

const getBootstrap = catchAsyncError(async (req, res) => {
  const data = await publicCardService.getPublicBootstrap(param(req.params.slug))
  res.setHeader('Cache-Control', 'no-store')
  sendPublicResponse(res, { success: true, data })
})

/** Old card address → current slug, so the frontend can 301 renamed cards instead of 404ing. */
const getSlugRedirect = catchAsyncError(async (req, res) => {
  const slug = await resolveSlugRedirect(param(req.params.slug))
  res.setHeader('Cache-Control', 'no-store')
  if (!slug) {
    return sendPublicResponse(res, { success: false, data: null, error: 'No redirect for this address' }, 404)
  }
  sendPublicResponse(res, { success: true, data: { slug } })
})

const getPostTypes = catchAsyncError(async (req, res) => {
  const profileId = String(req.query.profile_id || '')
  if (!profileId) {
    return sendPublicResponse(res, { success: false, data: null, error: 'profile_id is required' }, 400)
  }
  const data = await publicCardService.getPostTypesForProfile(profileId)
  sendPublicResponse(res, { success: true, data })
})

const getSettings = catchAsyncError(async (req, res) => {
  const data = await publicCardService.getProfileSettings(param(req.params.id))
  res.setHeader('Cache-Control', 'no-store')
  sendPublicResponse(res, { success: true, data })
})

/** The lead's wish page: message plus video, audio, recordings, images and files. */
const getWish = catchAsyncError(async (req, res) => {
  const data = await wishPageService.getPublicWish(param(req.params.token))
  sendPublicResponse(res, { success: true, data })
})

const getProfileAnnouncement = catchAsyncError(async (req, res) => {
  const viewer = getPublicViewerIdentity(req, req.query.visitorId)
  const { global: globalBanner, specific } = await announcementService.getActiveForPublicCard(
    param(req.params.id),
    viewer
  )
  sendPublicResponse(res, {
    success: true,
    data: globalBanner,
    specific,
  })
})

const dismissProfileAnnouncement = catchAsyncError(async (req, res) => {
  const viewer = getPublicViewerIdentity(req, req.body?.visitorId)
  const data = await announcementService.dismissPublicAnnouncement({
    profileId: param(req.params.id),
    announcementId: String(req.body?.announcementId || ''),
    viewer,
  })
  sendPublicResponse(res, { success: true, data })
})

const getProfileTeamNotice = catchAsyncError(async (req, res) => {
  const viewer = getPublicViewerIdentity(req, req.query.visitorId)
  const originRaw = String(req.query.origin || '')
    .trim()
    .toLowerCase()
  const origin = originRaw === 'admin' || originRaw === 'owner' ? originRaw : undefined
  const data = await profileService.getLatestPublicTeamNoticeForProfile(param(req.params.id), viewer, origin)
  sendPublicResponse(res, { success: true, data })
})

const dismissProfileTeamNotice = catchAsyncError(async (req, res) => {
  const viewer = getPublicViewerIdentity(req, req.body?.visitorId)
  const data = await profileService.dismissPublicTeamNotice({
    profileId: param(req.params.id),
    noticeId: param(req.params.noticeId),
    viewer,
  })
  sendPublicResponse(res, { success: true, data })
})

const getAiData = catchAsyncError(async (req, res) => {
  const data = await publicCardService.getProfileAiData(param(req.params.id))
  res.status(200).json(data)
})

const createAssistantLiveToken = catchAsyncError(async (req, res) => {
  const data = await issuePublicLiveToken(param(req.params.profileId))
  res.setHeader('Cache-Control', 'no-store, private')
  sendPublicResponse(res, { success: true, data })
})

const createLandingAssistantLiveToken = catchAsyncError(async (_req, res) => {
  const data = await issueLandingLiveToken()
  res.setHeader('Cache-Control', 'no-store, private')
  sendPublicResponse(res, { success: true, data })
})

const getDynamicSection = catchAsyncError(async (req, res) => {
  const profileId = String(req.query.profile_id || '')
  if (!profileId) {
    return sendPublicResponse(res, { success: false, data: null, error: 'profile_id is required' }, 400)
  }
  const { skip, limit } = parseListQuery(req.query, { limit: 100, max: 200 })
  const data = await publicCardService.getDynamicSection(
    param(req.params.name),
    profileId,
    undefined,
    skip > 0 ? skip + limit : limit
  )
  const section = data as { items?: unknown[] } | null | undefined
  if (section && Array.isArray(section.items) && skip > 0) {
    section.items = section.items.slice(skip, skip + limit)
  }
  const items = section && Array.isArray(section.items) ? section.items : null
  logPublicSectionMedia(param(req.params.name), profileId, data)
  sendPublicResponse(res, {
    success: true,
    data,
    meta: items
      ? {
          skip,
          limit,
          page: Math.floor(skip / limit) + 1,
          total: skip + items.length,
          hasMore: items.length === limit,
        }
      : undefined,
  })
})

const getPublicCards = catchAsyncError(async (req, res) => {
  const payload = await publicCardService.getPublicCards({
    page: Number(req.query.page) || undefined,
    per_page: Number(req.query.per_page) || undefined,
    state_id: req.query.state_id ? String(req.query.state_id) : undefined,
    city_id: req.query.city_id ? String(req.query.city_id) : undefined,
    profession_id: req.query.profession_id ? String(req.query.profession_id) : undefined,
    service: req.query.service ? String(req.query.service) : undefined,
    search: req.query.search ? String(req.query.search) : undefined,
    dropdowns: req.query.dropdowns === undefined ? undefined : String(req.query.dropdowns),
  })
  res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  res.status(200).json(payload)
})

const getLandingDemoCards = catchAsyncError(async (_req, res) => {
  const payload = await landingDemoCardService.getLandingDemoCards()
  res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
  res.status(200).json(payload)
})

const saveGuestUser = catchAsyncError(async (req, res) => {
  const body = req.body as Record<string, unknown>
  const forwardedIp =
    String(req.get('x-vbiz-client-ip') || '')
      .split(',')[0]
      ?.trim() ||
    String(req.get('x-forwarded-for') || '')
      .split(',')[0]
      ?.trim() ||
    ''
  const data = await publicCardService.saveGuestUser(
    {
      full_name: body.full_name != null ? String(body.full_name) : undefined,
      name: body.name != null ? String(body.name) : undefined,
      phone: body.phone != null ? String(body.phone) : undefined,
      email: body.email != null ? String(body.email) : undefined,
      profile_id: body.profile_id != null ? String(body.profile_id) : undefined,
      meta: body.meta,
    },
    {
      ip: forwardedIp || req.ip,
      userAgent: req.get('x-vbiz-client-ua') || req.get('user-agent') || undefined,
      cfCity: req.get('x-vbiz-cf-city') || req.get('cf-ipcity') || req.get('x-vercel-ip-city') || null,
      cfCountry: req.get('x-vbiz-cf-country') || req.get('cf-ipcountry') || req.get('x-vercel-ip-country') || null,
    }
  )
  sendPublicResponse(res, { success: true, data })
})

const saveNote = catchAsyncError(async (req, res) => {
  const profileId = String(req.query.profile_id || req.body.profile_id || '')
  const content = String(req.query.content || req.body.content || '')
  const authorName = String(req.query.author_name || req.body.author_name || '').trim()
  const visitorId = String(req.query.visitor_id || req.body.visitor_id || '').trim()
  if (!profileId || !content) {
    return sendPublicResponse(res, { success: false, data: null, error: 'profile_id and content are required' }, 400)
  }
  const guestId = String(req.query.guest_id || req.body?.guest_id || '').trim() || undefined
  const pushEndpoint = String(req.body?.push_endpoint || '').trim() || undefined
  const data = await publicCardService.saveNote(profileId, content, { authorName, visitorId, guestId, pushEndpoint })
  sendPublicResponse(res, { success: true, data })
})

const listNotes = catchAsyncError(async (req, res) => {
  const profileId = String(req.query.profile_id || '').trim()
  const visitorId = String(req.query.visitor_id || '').trim()
  if (!profileId || !visitorId) {
    return sendPublicResponse(
      res,
      {
        success: false,
        data: null,
        error: 'profile_id and visitor_id are required',
      },
      400
    )
  }

  const data = await publicCardService.listNotes(profileId, visitorId)
  res.setHeader('Cache-Control', 'no-store')
  sendPublicResponse(res, { success: true, data })
})

const saveContact = catchAsyncError(async (req, res) => {
  const data = await publicCardService.saveContactCard(
    param(req.params.id),
    {
      ip: req.ip,
      userAgent: req.get('user-agent') || undefined,
    },
    String(req.query.visitor_id || '').trim() || undefined
  )
  sendPublicResponse(res, { success: true, data })
})

const googleWallet = catchAsyncError(async (req, res) => {
  const data = await googleWalletService.createSaveUrl(param(req.params.slug))
  sendPublicResponse(res, { success: true, data, wallet_url: data.wallet_url })
})

const appleWallet = catchAsyncError(async (req, res) => {
  const { buffer, filename } = await appleWalletService.createPass(param(req.params.slug))
  // `inline` lets iOS Safari hand the pass to Wallet (Add Pass).
  // `attachment` often downloads a blank/useless page instead of opening Wallet.
  res.setHeader('Content-Type', 'application/vnd.apple.pkpass')
  res.setHeader('Content-Disposition', `inline; filename="${filename}"`)
  res.setHeader('Content-Length', String(buffer.length))
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
  res.setHeader('Pragma', 'no-cache')
  res.status(200).send(buffer)
})

const pushStatus = catchAsyncError(async (req, res) => {
  const data = await pushService.subscriptionStatus(
    param(req.params.slug),
    req.query.endpoint ? String(req.query.endpoint) : undefined,
    typeof req.query.guest_id === 'string' ? req.query.guest_id.slice(0, 128) : null
  )
  sendPublicResponse(res, { success: true, data })
})

const pushVapidPublicKey = catchAsyncError(async (_req, res) => {
  const data = pushService.getVapidPublicKey()
  sendPublicResponse(res, { success: true, data })
})

const pushSubscribe = catchAsyncError(async (req, res) => {
  const body = req.body as {
    profile_slug?: string
    profile_id?: string
    cardSlug?: string
    endpoint: string
    keys: { p256dh: string; auth: string }
    browser?: string
    platform?: string
    preferences?: Parameters<typeof pushService.subscribe>[0]['preferences']
    guest_id?: string
  }
  // Public card subscribe is always a follower (Allowed notifications — save-contact not required).
  const { guest_id: guestId, ...rest } = body
  const data = await pushService.subscribe({
    ...rest,
    profile_slug: body.profile_slug || body.cardSlug,
    audience: 'follower',
    guestId: guestId || null,
  })
  sendPublicResponse(res, { success: true, data })
})

const pushPreferences = catchAsyncError(async (req, res) => {
  const body = req.body as {
    profile_slug?: string
    profile_id?: string
    cardSlug?: string
    endpoint: string
    preferences: Parameters<typeof pushService.updatePreferences>[0]['preferences']
  }
  const data = await pushService.updatePreferences({
    ...body,
    profile_slug: body.profile_slug || body.cardSlug,
  })
  sendPublicResponse(res, { success: true, data })
})

/** Service worker: browser renewed the push endpoint — move this device's rows to it. */
const pushRotate = catchAsyncError(async (req, res) => {
  const body = req.body as { old_endpoint: string; endpoint: string; keys: { p256dh: string; auth: string } }
  const data = await pushService.rotateEndpoint({
    oldEndpoint: body.old_endpoint,
    endpoint: body.endpoint,
    keys: body.keys,
  })
  sendPublicResponse(res, { success: true, data })
})

const pushUnsubscribe = catchAsyncError(async (req, res) => {
  const body = req.body as {
    profile_slug?: string
    profile_id?: string
    cardSlug?: string
    endpoint: string
  }
  const data = await pushService.unsubscribe({
    ...body,
    profile_slug: body.profile_slug || body.cardSlug,
  })
  sendPublicResponse(res, { success: true, data })
})

const pushTest = catchAsyncError(async (req, res) => {
  const body = req.body as {
    profile_slug?: string
    profile_id?: string
    cardSlug?: string
    endpoint: string
    title?: string
    body?: string
  }
  const data = await pushService.sendTest(body)
  sendPublicResponse(res, { success: true, data })
})

const trackEvent = catchAsyncError(async (req, res) => {
  const body = req.body as {
    eventType: 'social_click' | 'profile_view' | 'card_share' | 'one_on_one_open'
    guestId: string
    channel?: string
    profileId?: string
    profile_id?: string
    slug?: string
    profile_slug?: string
  }
  const data = await publicCardService.trackEvent(body, {
    ip: req.ip,
    userAgent: req.get('user-agent') || undefined,
  })
  sendPublicResponse(res, { success: true, data })
})

const publicController = {
  getMyCard,
  getBootstrap,
  getSlugRedirect,
  getPostTypes,
  getSettings,
  getProfileAnnouncement,
  getWish,
  dismissProfileAnnouncement,
  getProfileTeamNotice,
  dismissProfileTeamNotice,
  getAiData,
  createAssistantLiveToken,
  createLandingAssistantLiveToken,
  getDynamicSection,
  getPublicCards,
  getLandingDemoCards,
  saveGuestUser,
  saveNote,
  listNotes,
  saveContact,
  googleWallet,
  appleWallet,
  pushStatus,
  pushVapidPublicKey,
  pushSubscribe,
  pushPreferences,
  pushUnsubscribe,
  pushRotate,
  pushTest,
  trackEvent,
}

export default publicController
