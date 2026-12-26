import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildOwnerBackofficePath, buildOwnerItemPath } from '../utils/pushOwnerDeepLink'

describe('pushOwnerDeepLink', () => {
  it('maps owner areas to exact back-office paths', () => {
    assert.equal(buildOwnerBackofficePath('contacts'), '/?contacts=1')
    assert.equal(buildOwnerBackofficePath('contact_notes'), '/?contacts=1&tab=notes')
    assert.equal(buildOwnerBackofficePath('leads'), '/crm?tab=leads')
    assert.equal(buildOwnerBackofficePath('calendar'), '/crm?tab=calendar')
    assert.equal(buildOwnerBackofficePath('wish'), '/crm?tab=events')
    assert.equal(buildOwnerBackofficePath('crm_notes'), '/crm?tab=work_notes')
    assert.equal(buildOwnerBackofficePath('one_on_one', 'card-1'), '/vcards/edit/home/card-1')
  })

  it('opens one item when an id is given', () => {
    assert.equal(buildOwnerItemPath('lead', 'g1'), '/crm?tab=leads&lead=g1')
    assert.equal(buildOwnerItemPath('contact', 'g1'), '/?contacts=1&contact=g1')
    assert.equal(buildOwnerItemPath('note', 'n1'), '/?contacts=1&tab=notes&note=n1')
    assert.equal(buildOwnerItemPath('request', 'r1'), '/crm?tab=calendar&request=r1')
    assert.equal(buildOwnerItemPath('wish', 'w1'), '/crm?tab=events&event=w1')
  })
})
