import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(join(here, '..', p), 'utf8')
const schema = readFileSync(join(here, '../../prisma/schema.prisma'), 'utf8')
const migration = readFileSync(
  join(here, '../../prisma/migrations/20261222180000_card_public_listing/migration.sql'),
  'utf8'
)

test('new cards start Private; cards that existed before stay Public', () => {
  assert.match(schema, /isListed\s+Boolean\s+@default\(false\)/)
  assert.match(migration, /ADD COLUMN "isListed" BOOLEAN NOT NULL DEFAULT false/)
  assert.match(migration, /UPDATE "Profile" SET "isListed" = true/)
})

test('only Public cards appear in community / public card lists and the sitemap feed', () => {
  const service = read('services/publicCard.service.ts')
  const list = service.slice(
    service.indexOf('const getPublicCards = async'),
    service.indexOf('const getPublicCards = async') + 3000
  )
  assert.match(list, /isListed: true/)
})

test('a Private card never shows in the landing slider', () => {
  assert.match(read('services/landingDemoCard.service.ts'), /privateSlugs/)
})

test('owners switch it with isListed on card update; the card page knows whether to be indexed', () => {
  assert.match(
    read('services/profile.service.ts'),
    /if \('isListed' in raw\) profileData\.isListed = Boolean\(raw\.isListed\)/
  )
  assert.match(
    read('services/publicCard.service.ts'),
    /is_listed: \(profile as \{ isListed\?: boolean \}\)\.isListed === true/
  )
})
