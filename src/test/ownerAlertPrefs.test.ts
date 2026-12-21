import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import AuthZodSchema from '../zodValidation/auth.zod'

const here = dirname(fileURLToPath(import.meta.url))
const read = (p: string) => readFileSync(join(here, p), 'utf8')

describe('card-owner alert switches (email / text / push)', () => {
  it('adds the three switches, on by default, with a migration', () => {
    const schema = read('../../prisma/schema.prisma')
    for (const f of ['alertEmail', 'alertSms', 'alertPush'])
      assert.match(schema, new RegExp(`${f}\\s+Boolean\\s+@default\\(true\\)`))
    const sql = read('../../prisma/migrations/20261221180000_owner_alert_switches/migration.sql')
    assert.match(sql, /ADD COLUMN "alertSms" BOOLEAN NOT NULL DEFAULT true/)
  })

  it('every owner channel checks its switch', () => {
    assert.match(read('../services/sms.service.ts'), /ownerChannelOnForProfile\(profileId, 'sms'\)/)
    assert.match(read('../services/push.service.ts'), /ownerChannelOnForProfile\(profileId, 'push'\)/)
    assert.match(read('../services/push.service.ts'), /partial\.type !== 'owner_test'/)
    assert.match(read('../services/exactOwnerNotify.service.ts'), /withOwnerEmailAlertsOn\(owner\.emails\)/)
    assert.match(
      read('../services/oneOnOne.service.ts'),
      /brand\?\.toGuest \? unique : await withOwnerEmailAlertsOn\(unique\)/
    )
    assert.match(read('../services/meeting.service.ts'), /withOwnerEmailAlertsOn\(input\.ownerEmails\)/)
  })

  it('auth emails (codes, passwords) never go through the switch', () => {
    assert.doesNotMatch(read('../utils/auth.utils.ts'), /withOwnerEmailAlertsOn|alertEmail/)
  })

  it('PATCH /auth/alert-preferences accepts only the three booleans', () => {
    assert.equal(AuthZodSchema.alertPreferences.safeParse({ sms: false }).success, true)
    assert.equal(AuthZodSchema.alertPreferences.safeParse({}).success, false)
    assert.equal(AuthZodSchema.alertPreferences.safeParse({ sms: 'no' }).success, false)
    assert.equal(AuthZodSchema.alertPreferences.safeParse({ admin: true }).success, false)
    assert.match(read('../router/auth.route.ts'), /'\/alert-preferences'/)
  })
})
