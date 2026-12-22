import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REPEAT_SAVE_ALERT_WINDOW_MS,
  savedContactAgainPush,
  shouldAlertRepeatSave,
  stampOwnerSaveAlert,
} from '../utils/savedContactPush'

const here = dirname(fileURLToPath(import.meta.url))
const service = readFileSync(join(here, '../services/publicCard.service.ts'), 'utf8')

test('a repeat save alerts once per save tap (form + contact file report the same tap)', () => {
  const now = Date.parse('2026-12-22T16:00:00Z')
  assert.equal(shouldAlertRepeatSave({}, now), true)
  assert.equal(shouldAlertRepeatSave(null, now), true)
  const stamped = stampOwnerSaveAlert({ guestId: 'g1' }, new Date(now)) as Record<string, unknown>
  assert.equal(stamped.guestId, 'g1')
  assert.equal(shouldAlertRepeatSave(stamped, now + 5_000), false)
  assert.equal(shouldAlertRepeatSave(stamped, now + REPEAT_SAVE_ALERT_WINDOW_MS), true)
})

test('repeat save push is a plain owner lock-screen alert', () => {
  const push = savedContactAgainPush({ displayName: 'Ada Lovelace', cardName: 'MC', url: '/contacts' })
  assert.equal(push.type, 'save_contact')
  assert.equal(push.title, 'Ada Lovelace saved your contact again')
  assert.doesNotMatch(push.body, /@|https?:/)
})

test('the existing-contact branch alerts the owner instead of returning silently', () => {
  const branch = service.slice(
    service.indexOf('  if (existing) {\n    // A repeat save'),
    service.indexOf('already_saved: true')
  )
  assert.match(branch, /const alertRepeatSave = shouldAlertRepeatSave\(existing\.meta\)/)
  assert.match(branch, /\} else if \(alertRepeatSave\) \{[\s\S]*notifyExactCardOwnerInbox[\s\S]*savedContactAgainPush/)
  assert.match(service, /meta: stampOwnerSaveAlert\(meta\)/)
})
