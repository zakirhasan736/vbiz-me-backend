import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildFcmMessage, drawsOwnAlerts } from '../services/appPush.service'
import { classifyAppAlert, describeAppAlert, mergeInboxRows, personInAlert } from '../utils/appAlert'
import { buildOwnerBackofficePath } from '../utils/pushOwnerDeepLink'

test('one push type is told apart by what it links to', () => {
  const kind = (url: string, title = 'CRM alert', type = 'meeting_alert') => classifyAppAlert({ type, url, title })
  assert.equal(kind(buildOwnerBackofficePath('wish')), 'wish')
  assert.equal(kind('https://app.vbizme.com/wish/abc.sig', 'Birthday from Sam'), 'wish')
  assert.equal(kind(buildOwnerBackofficePath('crm_notes')), 'note')
  assert.equal(kind(buildOwnerBackofficePath('one_on_one', 'p1')), 'meeting')
  assert.equal(kind(buildOwnerBackofficePath('contact_notes'), 'New note', 'save_contact'), 'note')
  assert.equal(kind(buildOwnerBackofficePath('leads'), 'Jane became a lead', 'save_contact'), 'lead')
  assert.equal(kind('/vCard/a', 'Card A replied to your note', 'contact_updates'), 'note')
  assert.equal(kind('/vCard/a', 'Contact info updated', 'contact_updates'), 'card_update')
  assert.equal(kind('/vCard/a', 'Notes on wishes', 'news'), 'post')
})

test('the alert says which card it is about and how the reader relates to it', () => {
  const owner = describeAppAlert({ type: 'save_contact', title: 'Jane Doe became a lead', cardName: 'Card A' })
  assert.equal(owner.contextLine, 'Your card · Card A')
  assert.equal(owner.initials, 'JD')
  const customer = describeAppAlert({ type: 'offers', title: 'Spring sale', cardName: 'Card B' })
  assert.equal(customer.contextLine, 'Following · Card B')
})

test('every alert has one button, and it only opens the website', () => {
  const kinds = [
    'save_contact',
    'viewer_return',
    'meeting_alert',
    'offers',
    'news',
    'announcement_updates',
    'owner_test',
  ]
  for (const type of kinds) {
    for (const recipient of ['owner', 'customer'] as const) {
      const { data } = buildFcmMessage('t', { type, recipient, title: 'x', body: 'y', profileId: 'p1' }, 'e1', true)
      assert.equal(data.primaryId, 'open')
      assert.match(data.primaryLabel, /^Open/)
      assert.equal('secondaryId' in data, false)
    }
  }
})

test('the button opens the page where the owner answers', () => {
  const url = (type: string, link: string) =>
    buildFcmMessage('t', { type, title: 'x', body: 'y', profileId: 'p1', url: link }, 'e1', true).data.url
  assert.equal(url('meeting_alert', buildOwnerBackofficePath('one_on_one', 'p1')), '/events?profileId=p1')
  assert.equal(url('save_contact', buildOwnerBackofficePath('card_home', 'p1')), '/vcards/edit/home?cardId=p1')
  assert.equal(url('save_contact', buildOwnerBackofficePath('contact_notes')), '/?contacts=1&tab=notes')
  assert.equal(url('offers', '/vCard/a#services'), '/vCard/a#services')
  const lead = {
    type: 'save_contact',
    title: 'Jane Doe became a lead',
    body: '',
    url: buildOwnerBackofficePath('leads'),
  }
  assert.equal(buildFcmMessage('t', lead, 'e1', true).data.url, '/crm?tab=leads&q=Jane%20Doe')
})

test('the card photo is sent with owner and customer alerts', () => {
  const icon = 'https://cdn.example/photo.jpg'
  for (const type of ['save_contact', 'offers']) {
    assert.equal(buildFcmMessage('t', { type, title: 'x', body: 'y', icon }, 'e1', true).data.cardIcon, icon)
  }
})

test('the lock screen never shows the person', () => {
  const alert = describeAppAlert({ type: 'save_contact', title: 'Jane Doe became a lead', cardName: 'Card A' })
  assert.equal(alert.isPublic, false)
  assert.doesNotMatch(alert.lockText, /Jane/)
  assert.equal(personInAlert('Someone saved your card'), null)
})

test('new app versions draw the alert themselves; older ones and iPhones still get a system one', () => {
  assert.equal(drawsOwnAlerts('vBizMeConnect/1.1.0 (Android Phone)', 'android'), true)
  assert.equal(drawsOwnAlerts('vBizMeConnect/1.0.0 (Android Phone)', 'android'), false)
  assert.equal(drawsOwnAlerts('vBizMeConnect/1.1.0 (iPhone)', 'ios'), false)
  assert.equal(drawsOwnAlerts(null, 'android'), false)

  const payload = { type: 'offers', title: 'Spring sale', body: '20% off', cardName: 'Card B', slug: 'b' }
  assert.equal('notification' in buildFcmMessage('t', payload, 'e1', true), false)
  assert.equal('notification' in buildFcmMessage('t', payload, 'e1', false), true)
  const { data } = buildFcmMessage('t', payload, 'e1', true)
  assert.ok(Object.values(data).every((value) => typeof value === 'string'))
})

test('a pushed alert and its saved record appear once in the inbox', () => {
  const at = (ms: number) => new Date(1_800_000_000_000 + ms).toISOString()
  const row = (eventId: string, title: string, ms: number, profileId = 'p1') => ({
    eventId,
    category: 'lead' as const,
    profileId,
    title,
    body: '',
    createdAt: at(ms),
  })
  const merged = mergeInboxRows(
    [row('push-1', 'Jane Doe became a lead', 1000)],
    [
      row('save_contact:1', 'Jane Doe', 0),
      row('save_contact:2', 'Bob Ray', 500),
      row('save_contact:3', 'Jane Doe', 0, 'p2'),
    ]
  )
  assert.deepEqual(merged.map((r) => r.eventId).sort(), ['push-1', 'save_contact:2', 'save_contact:3'])
  assert.equal(merged.find((r) => r.eventId === 'push-1')?.title, 'Jane Doe')
})
