import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import AdminLeadsZodSchema from '../zodValidation/adminLeads.zod'
import AdminProfileZodSchema from '../zodValidation/adminProfile.zod'
import ProfileZodSchema from '../zodValidation/profile.zod'

const here = dirname(fileURLToPath(import.meta.url))
const schema = readFileSync(join(here, '../../prisma/schema.prisma'), 'utf8')
const profileService = readFileSync(join(here, '../services/profile.service.ts'), 'utf8')
const publicCardService = readFileSync(join(here, '../services/publicCard.service.ts'), 'utf8')
const publicController = readFileSync(join(here, '../controller/public.controller.ts'), 'utf8')
const adminProfileService = readFileSync(join(here, '../services/adminProfile.service.ts'), 'utf8')
const announcementService = readFileSync(join(here, '../services/announcement.service.ts'), 'utf8')
const adminLeadsService = readFileSync(join(here, '../services/adminLeads.service.ts'), 'utf8')
const cardJobService = readFileSync(join(here, '../services/ai/cardJob.service.ts'), 'utf8')

describe('profile persistence safeguards', () => {
  it('accepts a bounded creation key and persists it under a unique constraint', () => {
    const parsed = ProfileZodSchema.createProfileBody.parse({ name: 'Card', creationKey: 'create-key-123' })
    assert.equal(parsed.creationKey, 'create-key-123')
    assert.throws(() => ProfileZodSchema.createProfileBody.parse({ name: 'Card', creationKey: 'short' }))
    assert.match(schema, /creationKey\s+String\?\s+@unique/)
    assert.match(profileService, /where: \{ creationKey, createdById: userId \}/)
  })

  it('saves card settings without a package entitlement gate', () => {
    const updateStart = profileService.indexOf('const update = async')
    const updateBody = profileService.slice(updateStart)
    const note = updateBody.indexOf('Card Settings and tab settings are not package-gated')
    const parentWrite = updateBody.indexOf('await prisma.profile.update')
    assert.ok(note >= 0)
    assert.ok(parentWrite > note)
    assert.doesNotMatch(
      updateBody,
      /assertCatalogFeatureGate|catalogGateForWallpaperChange|catalogGatesForSettingChange|assertCountWithinPackageLimit/
    )
  })

  it('backfills corporate companyUser via relation connect, not scalar companyUserId', () => {
    const updateStart = profileService.indexOf('const update = async')
    const updateBody = profileService.slice(updateStart, updateStart + 12000)
    assert.match(updateBody, /profileData\.companyUser = \{ connect: \{ id: corporateParentId \} \}/)
    assert.doesNotMatch(updateBody, /Object\.assign\(profileData, \{ companyUserId:/)
    assert.match(updateBody, /Never keep scalar FKs/)
    assert.match(updateBody, /delete \(profileData as Record<string, unknown>\)\.companyUserId/)
  })

  it('applies AI update jobs to their existing profile and keys create retries by job', () => {
    assert.match(cardJobService, /ready\.builderMode === 'update'/)
    assert.match(cardJobService, /profileService\.update\(String\(ready\.profileId\)/)
    assert.match(cardJobService, /creationKey: `ai-card-job:\$\{ready\.id\}`/)
  })

  it('keeps an admin card notice scoped to one card while delivering through owner and saver channels', () => {
    const parsed = ProfileZodSchema.createTeamNoticeBody.parse({
      text: 'Card update',
      type: 'info',
      audience: 'all',
      targetProfileId: 'profile_123',
      deliver: true,
    })
    assert.equal(parsed.deliver, true)
    assert.match(profileService, /Staff Notice is an admin action/)
    assert.match(profileService, /input\.audience === 'savers' \|\| shouldDeliver/)
    assert.doesNotMatch(profileService, /You can only publish public notices on cards you personally own/)
    assert.match(profileService, /pushService\.notifyProfileUpdate\(targetProfileId/)
    assert.match(profileService, /audience: 'followers'/)
    assert.match(profileService, /audience: 'owners'/)
    assert.match(profileService, /source: 'card_notice'/)
    assert.match(profileService, /channel: 'inbox'/)
    assert.match(profileService, /\.\.\.new Set\(\[\.\.\.saverEmails, \.\.\.ownerEmails\]\)/)
    assert.match(profileService, /Include admin-created notices/)
    assert.match(profileService, /staffAuthorIds\.has\(row\.ownerId\) \? 'admin' : 'owner'/)
    assert.match(publicController, /originRaw === 'admin' \|\| originRaw === 'owner'/)
    assert.doesNotMatch(profileService, /ownerId: \{ in: ownerIds \}/)
  })

  it('links contact saves to a stable guest and privately notifies owners after a return cooldown', () => {
    assert.match(publicController, /req\.query\.visitor_id/)
    // Same-visit dedupe (30m helper). Later visits the same day still notify the owner.
    assert.match(publicCardService, /RETURNING_SAVED_GUEST_COOLDOWN_MS/)
    assert.match(publicCardService, /meta: \{ path: \['guestId'\], equals: guestId \}/)
    assert.match(publicCardService, /eventType: 'save_contact_download'/)
    assert.match(publicCardService, /eventType: RETURNING_SAVED_GUEST_EVENT/)
    // Exact card owner only — push + email + inbox, plus one text a day after an earlier-day save.
    assert.match(publicCardService, /exactOwnerNotifyService/)
    assert.match(publicCardService, /type: 'viewer_return'/)
    assert.doesNotMatch(publicCardService, /sendSms:\s*true/)
    assert.match(publicCardService, /sendSms: textOwner,\s*smsTopic: 'Repeat view'/)
    assert.match(publicCardService, /wonReturningGuestClaim/)
  })

  it('searches specific card owners across professional and linked account identities', () => {
    assert.match(adminProfileService, /\.split\(\/\\s\+\//)
    assert.match(adminProfileService, /profession: \{ name: \{ contains: token/)
    assert.match(adminProfileService, /companyUser:/)
    assert.match(adminProfileService, /createdBy:/)
    assert.match(announcementService, /meta\.profileId === opts\.profileId/)
  })

  it('requires three-character admin searches and includes professional identity in lead matching', () => {
    assert.throws(() => AdminProfileZodSchema.listAdminProfilesQuery.parse({ q: 'ab' }))
    assert.throws(() => AdminLeadsZodSchema.listQuery.parse({ q: 'ab' }))
    assert.equal(AdminProfileZodSchema.listAdminProfilesQuery.parse({ q: 'abc' }).q, 'abc')
    assert.match(adminLeadsService, /designation: search/)
    assert.match(adminLeadsService, /profession: \{ name: search \}/)
    assert.match(adminLeadsService, /AND: tokens\.map/)
  })
})
