import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { brandEmailHtml, emailFromName } from '../utils/emailBranding'

describe('email branding', () => {
  it('sender reads vBiz Me, or "<card> via vBiz Me" for customer emails', () => {
    assert.equal(emailFromName('vBiz Me'), 'vBiz Me')
    assert.equal(emailFromName('vBiz Me', 'Michaelangelo'), 'Michaelangelo via vBiz Me')
    assert.equal(emailFromName('vBiz Me', 'Bad "<name>"'), 'Bad name via vBiz Me')
  })
  it('adds the vBiz Me logo and the card photo + name', () => {
    const html = brandEmailHtml('<p>Hello</p>', {
      cardName: 'Michaelangelo',
      cardImageUrl: 'https://cdn.example.com/a.jpg',
    })
    assert.match(html, /cid:vbiz-logo/)
    assert.match(html, /Michaelangelo/)
    assert.match(html, /https:\/\/cdn\.example\.com\/a\.jpg/)
    assert.match(html, /<p>Hello<\/p>/)
  })
  it('skips non-https images and leaves templates that already have the logo', () => {
    assert.doesNotMatch(brandEmailHtml('x', { cardName: 'A', cardImageUrl: 'http://x/a.jpg' }), /http:\/\/x/)
    const own = '<img src="cid:vbiz-logo"><p>OTP</p>'
    assert.equal(brandEmailHtml(own, { cardName: 'A' }), own)
  })
})
