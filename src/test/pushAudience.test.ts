import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  cardChangeAlsoReachesSavers,
  corporateBlockedEndpointHashes,
  defaultPushDeliveryAudience,
  directCardOwnerId,
  exactOwnerPushProfileIds,
  excludedCorporateOwnerId,
  isDeadPushResponse,
  isOperationalPushType,
  isServerSidePushRejection,
  matchesDirectOwnerAnnouncement,
  mergeAnnouncementPushProfiles,
  normalizeVapidSubject,
  ownerDeviceCardWhere,
  phoneChoseCard,
  resolveStoredAudience,
  skipsPublicProfileGate,
  staffAdminAllowsBrowserPush,
  subscriberKindsForDelivery,
  userMatchesSpecificAnnouncement,
  webPushSendOptions,
} from '../utils/pushAudience'

describe('push audience', () => {
  it('treats meetings, repeat views, and save-contact as operational alerts', () => {
    for (const type of ['meeting_alert', 'viewer_return', 'save_contact']) {
      assert.equal(isOperationalPushType(type), true)
      assert.equal(skipsPublicProfileGate(type), true)
      assert.equal(cardChangeAlsoReachesSavers(type), false)
      assert.equal(staffAdminAllowsBrowserPush(type), true)
    }
    assert.equal(staffAdminAllowsBrowserPush('announcement_updates'), false)
    assert.equal(staffAdminAllowsBrowserPush('contact_updates'), false)
  })

  it('keeps card-edit pushes on the updated card only (no cross-card saver fan-out)', () => {
    for (const type of ['contact_updates', 'theme_updates', 'service_updates', 'news', 'business_hours']) {
      assert.equal(cardChangeAlsoReachesSavers(type), false)
      assert.equal(skipsPublicProfileGate(type), false)
    }
  })

  it('delivers global notices to every subscribed card and specific notices only to matched cards', () => {
    assert.equal(skipsPublicProfileGate('announcement_updates'), true)

    const globalIds = mergeAnnouncementPushProfiles({
      targetType: 'all',
      showPublic: true,
      explicitProfileIds: ['owner-card'],
      emailMatchedProfileIds: [],
      activeSubscriptionProfileIds: ['saver-a', 'saver-b', 'owner-card'],
    })
    assert.deepEqual(globalIds.sort(), ['owner-card', 'saver-a', 'saver-b'])

    const specificIds = mergeAnnouncementPushProfiles({
      targetType: 'specific',
      showPublic: true,
      explicitProfileIds: ['owner-card'],
      emailMatchedProfileIds: ['guest-card'],
      activeSubscriptionProfileIds: ['someone-else'],
    })
    assert.deepEqual(specificIds.sort(), ['guest-card', 'owner-card'])

    const inboxOnly = mergeAnnouncementPushProfiles({
      targetType: 'all',
      showPublic: false,
      explicitProfileIds: ['owner-card'],
      emailMatchedProfileIds: ['guest-card'],
      activeSubscriptionProfileIds: ['someone-else'],
    })
    assert.deepEqual(inboxOnly.sort(), ['guest-card', 'owner-card'])
  })

  it('keeps owner push on the exact card profile only', () => {
    assert.deepEqual(exactOwnerPushProfileIds({ primaryProfileId: 'julie-card' }), ['julie-card'])
    assert.deepEqual(
      exactOwnerPushProfileIds({
        primaryProfileId: null,
        additionalProfileIds: ['a', 'b', 'a'],
      }).sort(),
      ['a', 'b']
    )
  })

  it('routes owner-only events away from public-card savers', () => {
    assert.equal(defaultPushDeliveryAudience('save_contact'), 'owners')
    assert.equal(defaultPushDeliveryAudience('viewer_return'), 'owners')
    assert.equal(defaultPushDeliveryAudience('meeting_alert'), 'owners')
    assert.equal(defaultPushDeliveryAudience('contact_updates'), 'followers')
    assert.equal(defaultPushDeliveryAudience('theme_updates'), 'followers')
    assert.equal(defaultPushDeliveryAudience('announcement_updates'), 'followers')
    assert.deepEqual(subscriberKindsForDelivery('owners'), ['owner'])
    assert.deepEqual(subscriberKindsForDelivery('followers'), ['follower'])
    assert.equal(subscriberKindsForDelivery('all'), null)
  })

  it('gives a specific card announcement only to that card’s direct owner', () => {
    assert.equal(matchesDirectOwnerAnnouncement({ profileId: 'julie-card', directProfileIds: ['julie-card'] }), true)
    assert.equal(
      matchesDirectOwnerAnnouncement({ profileId: 'julie-card', directProfileIds: ['corp-hq', 'other-card'] }),
      false
    )
    assert.equal(matchesDirectOwnerAnnouncement({ profileId: '', directProfileIds: ['julie-card'] }), false)
  })

  it('matches inbox notices by userId / owned profile, not shared corporate email', () => {
    assert.equal(
      userMatchesSpecificAnnouncement({
        userId: 'julie',
        userEmail: 'corp@vbizme.com',
        targetEmails: ['corp@vbizme.com'],
        metaUserId: 'julie',
        metaProfileId: 'julie-card',
        ownedProfileIds: ['julie-card'],
      }),
      true
    )
    // Corporate parent sees linked member-card notices via ownedProfileIds scope.
    assert.equal(
      userMatchesSpecificAnnouncement({
        userId: 'corp-parent',
        userEmail: 'corp@vbizme.com',
        targetEmails: ['julie@vbizme.com'],
        metaUserId: 'julie',
        metaProfileId: 'julie-card',
        ownedProfileIds: ['corp-hq', 'julie-card'],
      }),
      true
    )
    assert.equal(
      userMatchesSpecificAnnouncement({
        userId: 'corp-parent',
        userEmail: 'corp@vbizme.com',
        targetEmails: ['corp@vbizme.com'],
        metaUserId: 'julie',
        metaProfileId: 'julie-card',
        ownedProfileIds: ['other-card'],
      }),
      false
    )
    assert.equal(
      userMatchesSpecificAnnouncement({
        userId: 'julie',
        userEmail: 'julie@vbizme.com',
        targetEmails: ['ignored@example.com'],
        metaUserId: null,
        metaProfileId: 'julie-card',
        ownedProfileIds: ['julie-card'],
      }),
      true
    )
  })

  it('sends every push with high urgency so locked phones show it immediately', () => {
    for (const type of ['save_contact', 'viewer_return', 'meeting_alert']) {
      assert.deepEqual(webPushSendOptions(type), { urgency: 'high', TTL: 86400 })
    }
    for (const type of ['service_updates', 'event_updates', 'announcement_updates', 'theme_updates']) {
      assert.deepEqual(webPushSendOptions(type), { urgency: 'high', TTL: 259200 })
    }
  })

  it('never lets a follower subscribe downgrade an owner device on the same card', () => {
    assert.equal(resolveStoredAudience('owner', 'follower'), 'owner')
    assert.equal(resolveStoredAudience('owner', 'owner'), 'owner')
    assert.equal(resolveStoredAudience('follower', 'owner'), 'owner')
    assert.equal(resolveStoredAudience('follower', 'follower'), 'follower')
    assert.equal(resolveStoredAudience(undefined, 'follower'), 'follower')
    assert.equal(resolveStoredAudience(null, 'owner'), 'owner')
  })

  it('routes the owner self-test like other operational owner alerts', () => {
    assert.equal(isOperationalPushType('owner_test'), true)
    assert.equal(defaultPushDeliveryAudience('owner_test'), 'owners')
    assert.equal(staffAdminAllowsBrowserPush('owner_test'), true)
    assert.deepEqual(webPushSendOptions('owner_test'), { urgency: 'high', TTL: 86400 })
  })

  it("sends owner alerts to the card's direct owner only — never the corporate parent or other members", () => {
    // Member card B owned by member b under corporate AA → only b's cards.
    assert.equal(directCardOwnerId({ userId: 'b', companyUserId: 'AA' }), 'b')
    assert.deepEqual(ownerDeviceCardWhere({ userId: 'b', companyUserId: 'AA' }), {
      OR: [{ userId: 'b' }, { userId: null, companyUserId: 'b' }],
    })
    assert.equal(excludedCorporateOwnerId({ userId: 'b', companyUserId: 'AA' }), 'AA')
    // Corporate AA's own card → AA's cards, nothing excluded.
    assert.equal(directCardOwnerId({ userId: 'AA', companyUserId: null }), 'AA')
    assert.equal(excludedCorporateOwnerId({ userId: 'AA', companyUserId: null }), null)
    // Linked card not yet assigned to a member is still corporate AA's own card.
    assert.equal(directCardOwnerId({ userId: null, companyUserId: 'AA' }), 'AA')
    assert.deepEqual(ownerDeviceCardWhere({ userId: null, companyUserId: 'AA' }), {
      OR: [{ userId: 'AA' }, { userId: null, companyUserId: 'AA' }],
    })
    assert.equal(excludedCorporateOwnerId({ userId: null, companyUserId: 'AA' }), null)
    assert.equal(ownerDeviceCardWhere({ userId: null, companyUserId: null }), null)
  })
})

describe('push delivery: iPhone and shared-phone fixes', () => {
  const at = (iso: string) => new Date(iso)

  it("keeps a member's own phone when the company account was also signed in on it earlier", () => {
    const blocked = corporateBlockedEndpointHashes(
      [{ endpointHash: 'phone', updatedAt: at('2026-12-06T10:00:00Z') }],
      [{ endpointHash: 'phone', updatedAt: at('2026-11-01T10:00:00Z') }]
    )
    assert.equal(blocked.has('phone'), false)
  })

  it('still drops the corporate parent devices (their registration is newer or only theirs)', () => {
    const blocked = corporateBlockedEndpointHashes(
      [
        { endpointHash: 'stale-corp-row', updatedAt: at('2026-10-01T00:00:00Z') },
        { endpointHash: 'member-phone', updatedAt: at('2026-12-06T00:00:00Z') },
      ],
      [
        { endpointHash: 'stale-corp-row', updatedAt: at('2026-12-05T00:00:00Z') },
        { endpointHash: 'corp-laptop', updatedAt: at('2026-12-05T00:00:00Z') },
      ]
    )
    assert.deepEqual([...blocked].sort(), ['corp-laptop', 'stale-corp-row'])
  })

  it("lets a corporate owner's phone receive a member card only when it was switched on for that card", () => {
    const row = { profileId: 'member-card', endpoint: 'fcm:phone', audience: 'owner' }
    assert.equal(phoneChoseCard(row, 'member-card'), true)
    assert.equal(phoneChoseCard({ ...row, profileId: 'corporate-card' }, 'member-card'), false)
    assert.equal(phoneChoseCard({ ...row, endpoint: 'https://push.example/browser' }, 'member-card'), false)
    assert.equal(phoneChoseCard({ ...row, audience: 'follower' }, 'member-card'), false)
  })

  it('does not switch devices off when Apple rejects our own signature', () => {
    assert.equal(isServerSidePushRejection('{"reason":"BadJwtToken"}'), true)
    assert.equal(isDeadPushResponse(403, '{"reason":"BadJwtToken"}'), false)
    assert.equal(isDeadPushResponse(403, '{"reason":"ExpiredJwtToken"}'), false)
    // Real dead devices are still switched off.
    assert.equal(isDeadPushResponse(410, '{"reason":"Unregistered"}'), true)
    assert.equal(isDeadPushResponse(404, ''), true)
    assert.equal(isDeadPushResponse(400, '{"reason":"VapidPkHashMismatch"}'), true)
    assert.equal(isDeadPushResponse(500, 'server error'), false)
  })

  it('repairs or replaces a VAPID contact Apple would reject', () => {
    assert.equal(normalizeVapidSubject('mailto:admin@vbizme.com'), 'mailto:admin@vbizme.com')
    assert.equal(normalizeVapidSubject('mailto: admin@vbizme.com'), 'mailto:admin@vbizme.com')
    assert.equal(normalizeVapidSubject('admin@vbizme.com'), 'mailto:admin@vbizme.com')
    assert.equal(normalizeVapidSubject('https://vbizme.com'), 'https://vbizme.com')
    assert.equal(normalizeVapidSubject('https://localhost:3000'), 'mailto:admin@vbizme.com')
    assert.equal(normalizeVapidSubject('vbizme'), 'mailto:admin@vbizme.com')
    assert.equal(normalizeVapidSubject(undefined), 'mailto:admin@vbizme.com')
  })
})
