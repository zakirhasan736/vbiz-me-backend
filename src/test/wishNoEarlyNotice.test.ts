import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const service = readFileSync(join(here, '../services/crmEvent.service.ts'), 'utf8')
const reminder = readFileSync(join(here, '../services/crmReminder.service.ts'), 'utf8')
const scheduler = readFileSync(join(here, '../services/crmWishScheduler.ts'), 'utf8')

test('a scheduled wish never invites the lead to a calendar event (no early invite or reminder emails)', () => {
  assert.doesNotMatch(service, /attendeeEmail: recipientEmail/)
  for (const name of ['createMeetingEvent(', 'updateMeetingEvent(existing.googleEventId']) {
    const at = service.indexOf(`calendarIntegrationService.${name}`)
    assert.ok(at > 0, name)
    assert.match(service.slice(at, at + 1200), /attendeeEmail: wishCalendarAttendee\(/, name)
  }
})

test('moving or cancelling a wish tells only the card owner, never the lead', () => {
  const notifier = service.slice(
    service.indexOf('async function notifyCrmEventChange('),
    service.indexOf('async function listEventsForAccess(')
  )
  assert.match(notifier, /notifyExactCardOwnerInbox/)
  assert.doesNotMatch(notifier, /guestUserData|recipientEmail|sendTopicSms|notifyVisitorChannels/)
})

test('leads get the wish only at its time: send now right away, scheduled on the exact second', () => {
  assert.match(service, /if \(status === 'Scheduled' && sendNow\) \{\s*const \{ deliverCrmEventById \}/)
  assert.match(service, /else if \(status === 'Scheduled'\) armCrmWish\(row\.id, startsAt\)/)
  assert.match(scheduler, /await waitUntil\(row\.startsAt\.getTime\(\)\)/)
  // Delivery is claimed only once startsAt has passed.
  assert.match(reminder, /startsAt: \{ lte: now \}/)
})
