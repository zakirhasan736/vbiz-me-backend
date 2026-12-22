import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const service = readFileSync(join(here, '../services/crmEvent.service.ts'), 'utf8')
const zod = readFileSync(join(here, '../zodValidation/crmEvent.zod.ts'), 'utf8')
const resolver = service.slice(
  service.indexOf('async function resolveWishLeadIds('),
  service.indexOf('async function assertCanCreateEvent(')
)

test('a single wish never falls back to every lead of the card', () => {
  assert.doesNotMatch(resolver, /Single wish aimed at a card/)
  assert.match(resolver, /Pick the lead who should receive this wish/)
  assert.match(resolver, /A single wish goes to one lead/)
  assert.match(zod, /scope === 'one_to_one' && !hasLeads/)
})

test('"All leads" is every lead of ONE card, not the whole CRM', () => {
  assert.match(resolver, /where: \{ profileId: cardId, \.\.\.guestSaveCrmContactableWhere\(\) \}/)
  assert.match(resolver, /Pick the card whose leads should receive this wish/)
  assert.doesNotMatch(
    resolver,
    /access\.profileIds === null\s*\?\s*\{\}\s*:\s*\{ profileId: \{ in: access\.profileIds\.length/
  )
})

test('picked leads must belong to the wish card', () => {
  assert.match(resolver, /normalized\.profileId \? \{ profileId: normalized\.profileId \} : \{\}/)
})
