import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildFcmMessage } from '../services/appPush.service'
import { callerLeadForPush, toCallerLead, uniqueCallerLeads } from '../utils/callerLead'

const lead = (over: Record<string, unknown> = {}) => ({
  id: 'g1',
  fullName: 'Jane Doe',
  email: 'jane@example.com',
  phone: '(860) 555-0134',
  meta: { company: 'Doe Ltd' },
  createdAt: new Date('2026-12-20T10:00:00Z'),
  ...over,
})
const card = { name: 'Card A', slug: 'card-a', countryCode: 'US' }

test('a lead is matched by number and shown with the card it came from', () => {
  const row = toCallerLead(lead(), card)
  assert.equal(row?.normalizedDigits, '8605550134')
  assert.equal(row?.e164, '+18605550134')
  assert.equal(row?.name, 'Jane Doe')
  assert.equal(row?.company, 'Doe Ltd')
  assert.equal(row?.cardName, 'Card A')
  assert.equal(row?.leadUrl, '/crm?tab=leads&q=jane%40example.com')
})

test('the card country completes a local number', () => {
  const row = toCallerLead(lead({ phone: '01711-000000' }), { ...card, countryCode: 'BD' })
  assert.equal(row?.e164, '+8801711000000')
  assert.equal(row?.normalizedDigits, '1711000000')
})

test('leads without a usable phone are left out, and a missing company stays empty', () => {
  assert.equal(toCallerLead(lead({ phone: null }), card), null)
  assert.equal(toCallerLead(lead({ phone: '123' }), card), null)
  assert.equal(toCallerLead(lead({ meta: null }), card)?.company, '')
})

test('the same number on two cards is listed once, newest first', () => {
  const newest = toCallerLead(lead({ id: 'new', phone: '+1 860 555 0134' }), card)
  const older = toCallerLead(lead({ id: 'old' }), card)
  assert.deepEqual(
    uniqueCallerLeads([newest, null, older]).map((row) => row.id),
    ['new']
  )
})

test('only the owner’s own app receives the caller details', () => {
  const callerLead = callerLeadForPush(toCallerLead(lead(), card)!)
  const send = (recipient: 'owner' | 'customer', ownAlerts: boolean) =>
    buildFcmMessage(
      't',
      { type: 'save_contact', title: 'New lead: Jane', body: 'b', recipient, callerLead },
      'e',
      ownAlerts
    ).data as Record<string, string>
  assert.equal(JSON.parse(send('owner', true).callerLead).phone, '(860) 555-0134')
  assert.equal(send('customer', true).callerLead, undefined)
  assert.equal(send('owner', false).callerLead, undefined)
})
