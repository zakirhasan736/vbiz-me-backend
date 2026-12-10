import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const crmEventService = readFileSync(join(here, '../services/crmEvent.service.ts'), 'utf8')
const reminderService = readFileSync(join(here, '../services/crmReminder.service.ts'), 'utf8')
const meetingService = readFileSync(join(here, '../services/meeting.service.ts'), 'utf8')
const exactOwnerNotify = readFileSync(join(here, '../services/exactOwnerNotify.service.ts'), 'utf8')
const wishScheduler = readFileSync(join(here, '../services/crmWishScheduler.ts'), 'utf8')
const serverSource = readFileSync(join(here, '../server.ts'), 'utf8')

describe('CRM Wish & Outreach delivery timing', () => {
  it('does not deliver wish email/push to leads on create — only schedules and confirms the owner', () => {
    assert.match(crmEventService, /On create: schedule only/)
    assert.match(crmEventService, /Scheduled: \$\{row\.type\}/)
    assert.doesNotMatch(crmEventService, /notifyVisitorChannels/)
    // Owner push on create only when someone ELSE scheduled on their card (corporate / admin).
    assert.match(crmEventService, /actedByDirectOwner\(profileId, actor\.id\)/)
    assert.match(crmEventService, /scheduled \$\{row\.type\} on your card/)
    assert.match(crmEventService, /recipientLeadIds/)
    assert.match(crmEventService, /resolveWishLeadIds/)
  })

  it('loads global wish leads from the full CRM scope, not a single owner profileId', () => {
    const fnStart = crmEventService.indexOf('async function resolveWishLeadIds')
    const fnBody = crmEventService.slice(fnStart, fnStart + 2500)
    assert.match(fnBody, /Do NOT narrow by input\.profileId/)
    assert.doesNotMatch(fnBody, /normalized\.profileId \? \{ profileId: normalized\.profileId \}/)
    assert.match(crmEventService, /Lead is outside your CRM scope/)
    assert.match(crmEventService, /OR: \[\{ companyUserId \}, \{ userId: companyUserId \}\]/)
  })

  it('notifies the owner and the lead when a scheduled event is moved, cancelled or deleted', () => {
    assert.match(crmEventService, /async function notifyCrmEventChange/)
    assert.match(crmEventService, /kind: 'rescheduled'/)
    assert.match(crmEventService, /kind: 'cancelled'/)
    assert.match(crmEventService, /notifyScheduleChanged/)
  })

  it('at startsAt delivers lead email+SMS link and confirms the card owner (inbox/email/push/SMS)', () => {
    assert.match(reminderService, /startsAt:\s*\{\s*gte:\s*catchupFloor,\s*lte:\s*now\s*\}/)
    assert.match(reminderService, /wishOwnerDeliveredPush|Wish sent:/)
    assert.match(reminderService, /wishLeadPush|Wish for you:/)
    assert.match(reminderService, /notifyExactCardOwnerInbox/)
    assert.match(reminderService, /smsTopic:\s*'Wish'/)
    assert.match(reminderService, /notifyVisitorChannels/)
    assert.match(reminderService, /leadWishLink/)
    assert.match(reminderService, /recipientLeadIds/)
  })

  it('never enables public-saver browser push from CRM reminder inbox helpers', () => {
    assert.match(reminderService, /showPublic: '0'/)
    assert.match(reminderService, /onlyBackoffice: '1'/)
    assert.match(reminderService, /allowPush = options\?\.sendPush === true/)
  })
})

describe('CRM Wish & Outreach exact-time and send-now delivery', () => {
  it('claims a wish atomically before sending, so it is never sent twice', () => {
    assert.match(reminderService, /export async function claimCrmEventDelivery/)
    assert.match(
      reminderService,
      /updateMany\(\{\s*where: \{ id, status: 'Scheduled', reminderSentAt: null, startsAt: \{ lte: now \} \}/
    )
    const byId = reminderService.slice(reminderService.indexOf('export async function deliverCrmEventById'))
    assert.ok(byId.indexOf('claimCrmEventDelivery(id)') < byId.indexOf('deliverCrmEvent(event)'))
  })

  it('one failing reminder step or wish never blocks the others', () => {
    assert.match(reminderService, /async function runStep\(/)
    assert.match(reminderService, /runStep\('wishes', processCrmEventReminders\)/)
    assert.match(reminderService, /CRM wish delivery failed/)
  })

  it('texts a single-lead wish to the lead phone (was always null)', () => {
    assert.match(reminderService, /phone: event\.guestUserData\.phone/)
    assert.doesNotMatch(reminderService, /phone: null as string \| null/)
  })

  it('arms an exact timer on create, re-arms on reschedule and cancels on delete', () => {
    assert.match(crmEventService, /if \(status === 'Scheduled'\) armCrmWish\(row\.id, startsAt\)/)
    assert.match(crmEventService, /armCrmWish\(row\.id, row\.startsAt\)/)
    assert.match(crmEventService, /cancelCrmWishTimer\(id\)/)
    assert.match(wishScheduler, /ARM_WINDOW_MS = 2 \* 60_000/)
    assert.match(wishScheduler, /SWEEP_EVERY_MS = 30_000/)
    assert.match(wishScheduler, /async function waitUntil/)
    assert.match(reminderService, /Play audio/)
    assert.match(reminderService, /Play video/)
    assert.match(reminderService, /View image/)
    assert.match(reminderService, /fitWishSms/)
    assert.match(serverSource, /startCrmWishScheduler\(\)/)
  })

  it('"send now" delivers immediately without "scheduled" notices', () => {
    assert.match(crmEventService, /const sendNow = input\.sendNow === true/)
    assert.match(crmEventService, /zonedNowDateTime\(timezone\)/)
    assert.match(crmEventService, /deliverCrmEventById\(row\.id\)/)
    assert.match(crmEventService, /for \(const profileId of sendNow \? \[\] : targetProfileIds\)/)
    assert.match(crmEventService, /status === 'Scheduled' && !sendNow\) \{\n\s*void smsService\.notifyScheduleCreated/)
  })

  it('rejects an unreadable send time instead of sending at midnight', () => {
    assert.match(crmEventService, /isValidScheduleTime\(when\.time\)/)
    assert.match(crmEventService, /Enter a valid send time/)
  })
})

describe('Wish cards: sent vs waiting', () => {
  it('tells the app when a wish actually went out', () => {
    assert.match(crmEventService, /sentAt: row\.reminderSentAt \? row\.reminderSentAt\.toISOString\(\) : null/)
  })
})

describe('Admin CRM wishes', () => {
  it('lets staff send wishes to any lead in their CRM (no card-owner outreach 403)', () => {
    assert.doesNotMatch(crmEventService, /assertAdminCanContactProfile/)
    assert.match(crmEventService, /You can only create wishes for cards in your CRM scope/)
    assert.match(crmEventService, /Lead is outside your CRM scope/)
  })
})

describe('Schedule / event public push isolation', () => {
  it('does not browser-push guests for meeting schedule alerts', () => {
    assert.match(meetingService, /never public Web Push for schedules\/events/)
    assert.doesNotMatch(meetingService, /audience: 'all'/)
  })

  it('visitor channel push is opt-in and owner-audience only (no public saver fan-out)', () => {
    assert.match(exactOwnerNotify, /allowPush\?: boolean/)
    assert.match(exactOwnerNotify, /if \(opts\.allowPush\)/)
    assert.match(exactOwnerNotify, /audience: 'owners'/)
    assert.match(exactOwnerNotify, /not for public card-saver fan-out/)
  })
})
