import { z } from 'zod'
import { strongPassword } from './auth.zod'

const ENGAGEMENT_EVENT_TYPES = [
  'profile_view',
  'save_guest_user',
  'save_contact_download',
  'social_click',
  'save_note',
] as const

const recentEngagementQuery = z.object({
  skip: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  profileId: z.string().min(1).optional(),
  eventType: z.enum(ENGAGEMENT_EVENT_TYPES).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
})

const profileScopeQuery = z.object({
  scope: z.enum(['created']).optional(),
  profileId: z.string().min(1).optional(),
})

const smsQuotaQuery = z.object({
  ids: z.string().trim().min(1).max(4000),
})

const listProfilesQuery = z.object({
  /** created = cards I created; owned = only cards I directly own (also for admins). */
  scope: z.enum(['created', 'owned']).optional(),
  q: z.string().trim().max(200).optional(),
  status: z.enum(['all', 'active', 'inactive', 'paused', 'suspended', 'draft']).optional().default('all'),
  sortBy: z.enum(['createdAt', 'updatedAt', 'name', 'viewCount']).default('updatedAt'),
  sortDir: z.enum(['asc', 'desc']).default('desc'),
  skip: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(24),
})

const dashboardPeriodQuery = z.object({
  period: z.enum(['all', '7', '30', '90']).default('all'),
  scope: z.enum(['created']).optional(),
})

const checkSlugQuery = z.object({
  slug: z.string().min(1),
  excludeId: z.string().min(1).optional(),
})

const patchContactBody = z.object({
  privateNotes: z.string().max(5000).optional(),
  lastReply: z.string().max(2000).optional(),
  source: z.enum(['guest_save', 'contact', 'note']).optional(),
})

const createTeamNoticeBody = z.object({
  text: z.string().trim().min(1).max(2000),
  type: z.enum(['broadcast', 'system', 'info', 'warning', 'success']).default('broadcast'),
  audience: z.enum(['all', 'savers']).default('all'),
  targetProfileId: z.string().min(1).optional(),
  /** Admin card action: also deliver to this card's savers, owner inbox, push, and email. */
  deliver: z.boolean().optional().default(false),
  /** Owner backoffice + in-app only — no public banner and no saver push/email. */
  onlyBackoffice: z.boolean().optional().default(false),
  mediaUrl: z.string().trim().max(2000).optional(),
  mediaKind: z.enum(['audio', 'video', 'gif']).optional(),
})

/** Staff may assign ownership on create; other create fields pass through unchanged. */
const createProfileBody = z
  .object({
    ownerUserId: z.string().trim().min(1).optional(),
    creationKey: z.string().trim().min(8).max(128).optional(),
  })
  .passthrough()

/**
 * Corporate owners must provision a member login when duplicating a team card.
 * Staff/admin duplicates may omit this body (legacy clone ownership).
 */
const duplicateProfileBody = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(200),
    email: z.string().trim().email('Valid email is required').max(320),
    password: strongPassword.optional(),
    phone: z.string().trim().max(40).optional().nullable(),
    designation: z.string().trim().max(200).optional().nullable(),
  })
  .refine((data) => !data.password || data.password.trim().toLowerCase() !== data.email.trim().toLowerCase(), {
    message: "Password can't be the same as email",
    path: ['password'],
  })

const upsertAboutMeBody = z.object({
  title: z.string().max(500).optional().nullable(),
  description: z.string().max(100_000).optional().nullable(),
  featuredMediaUrl: z.string().max(2000).optional().nullable(),
  featured_image: z.string().max(2000).optional().nullable(),
  featuredMediaFocusY: z.coerce.number().min(0).max(100).optional().nullable(),
  featured_media_focus_y: z.coerce.number().min(0).max(100).optional().nullable(),
  galleryUrl: z.string().max(2000).optional().nullable(),
  galleryPreview: z
    .object({
      url: z.string().max(2000).optional().nullable(),
      title: z.string().max(300).optional().nullable(),
      description: z.string().max(500).optional().nullable(),
      image: z.string().max(2000).optional().nullable(),
      siteName: z.string().max(200).optional().nullable(),
    })
    .optional()
    .nullable(),
  status: z.string().max(20).optional().nullable(),
})

const ProfileZodSchema = {
  recentEngagementQuery,
  dashboardPeriodQuery,
  profileScopeQuery,
  listProfilesQuery,
  smsQuotaQuery,
  checkSlugQuery,
  patchContactBody,
  createTeamNoticeBody,
  createProfileBody,
  duplicateProfileBody,
  upsertAboutMeBody,
  ENGAGEMENT_EVENT_TYPES,
}

export type ListProfilesQuery = z.infer<typeof listProfilesQuery>
export type PatchContactBody = z.infer<typeof patchContactBody>
export type CreateTeamNoticeBody = z.infer<typeof createTeamNoticeBody>
export type DuplicateProfileBody = z.infer<typeof duplicateProfileBody>

export default ProfileZodSchema
