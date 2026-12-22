import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (file: string) => readFileSync(join(here, file), 'utf8')
const reminder = read('../services/crmReminder.service.ts')
const publicCard = read('../services/publicCard.service.ts')
const push = read('../services/push.service.ts')
const zod = read('../zodValidation/public.zod.ts')

test('saving a contact remembers the browser that allowed notifications (hash only)', () => {
  assert.match(publicCard, /const pushEndpointHash = await pushService\.visitorEndpointHash\(rawPushEndpoint\)/)
  assert.match(publicCard, /delete clientMeta\.pushEndpoint/)
  assert.match(publicCard, /\.\.\.\(pushEndpointHash \? \{ pushEndpointHash \} : \{\}\)/)
})

test('allowing notifications after saving links the device to that guest’s saved contacts', () => {
  assert.match(zod, /guest_id: z\.string\(\)\.trim\(\)\.max\(128\)\.optional\(\)/)
  assert.match(push, /const linkSavedContactsToDevice = async/)
  assert.match(push, /meta: \{ path: \['guestId'\], equals: id \}/)
})

test('a delivered wish is pushed to each lead’s own device and opens the wish page', () => {
  assert.match(
    reminder,
    /select: \{ id: true, email: true, fullName: true, phone: true, profileId: true, meta: true \}/
  )
  const block = reminder.slice(reminder.indexOf('const leadEndpointHash = wishLeadEndpointHash'))
  assert.match(block, /pushService\s*\.sendToVisitorDevice\(/)
  assert.match(block, /type: 'meeting_alert'/)
  assert.match(block, /url: wishLink/)
  assert.match(block, /seenEndpoints: leadPushSeen/)
})
