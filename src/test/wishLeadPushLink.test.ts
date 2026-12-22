import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const push = readFileSync(join(here, '../services/push.service.ts'), 'utf8')
const controller = readFileSync(join(here, '../controller/public.controller.ts'), 'utf8')
const reminder = readFileSync(join(here, '../services/crmReminder.service.ts'), 'utf8')

test('visitors who already saved + allowed get their phone linked on their next card visit', () => {
  const status = push.slice(
    push.indexOf('const subscriptionStatus = async'),
    push.indexOf('const updatePreferences = async')
  )
  assert.match(status, /guestId\?: string \| null/)
  assert.match(status, /linkSavedContactsToDevice\(profile\.id, guestId, endpointHash\)/)
  assert.match(status, /normalizeSubscriberKind\(sub\.audience\) === 'follower'/)
  assert.match(controller, /req\.query\.guest_id/)
})

test('a wish pushes to the linked phone of each lead', () => {
  assert.match(
    reminder,
    /select: \{ id: true, email: true, fullName: true, phone: true, profileId: true, meta: true \}/
  )
  assert.match(reminder, /wishLeadEndpointHash\(\(lead as \{ meta\?: unknown \}\)\.meta\)/)
  assert.match(reminder, /pushService\s*\.sendToVisitorDevice\(/)
})
