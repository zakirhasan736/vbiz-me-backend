import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { savedContactPush } from '../utils/savedContactPush'

const base = { cardName: 'Michaelangelo', url: '/vcards?tab=contacts' }

describe('savedContactPush', () => {
  it('uses the saver name, not the card owner, when a name was given', () => {
    const p = savedContactPush({ ...base, qualifiedLead: false, named: true, displayName: 'Jane Doe' })
    assert.equal(p.title, 'Jane Doe saved your contact')
    assert.match(p.body, /^Jane Doe downloaded your contact card from Michaelangelo/)
  })
  it('anonymous save reads plainly', () => {
    const p = savedContactPush({ ...base, qualifiedLead: false, named: false, displayName: 'Visitor' })
    assert.equal(p.title, 'Someone saved your contact')
  })
  it('qualified lead never puts email or phone on the lock screen', () => {
    const p = savedContactPush({ ...base, qualifiedLead: true, named: true, displayName: 'Jane Doe' })
    assert.equal(p.title, 'New lead: Jane Doe')
    assert.doesNotMatch(p.body, /@|Email|Phone/)
  })
})
