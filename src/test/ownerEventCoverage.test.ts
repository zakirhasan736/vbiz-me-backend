import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = (p: string) => readFileSync(join(here, '../services', p), 'utf8')
const savedContactPush = readFileSync(join(here, '../utils/savedContactPush.ts'), 'utf8')

/** Owner alert types the service worker shows as owner (lock-screen, stay-until-dismissed) alerts. */
const OWNER_TYPES = /type: '(save_contact|viewer_return|meeting_alert)'|savedContactPush\(|savedContactAgainPush\(/

/**
 * Every owner event must alert the card owner's Backoffice devices (browser or Home Screen app)
 * by push AND email. One row per event: [name, file, a unique anchor, window after the anchor].
 */
const EVENTS: Array<[string, string, RegExp]> = [
  ['New contact save / new CRM lead', 'publicCard.service.ts', /savedContactPush\(\{\s*qualifiedLead,/],
  ['Contact upgraded to a lead', 'publicCard.service.ts', /title: `\$\{displayName\} became a lead`/],
  [
    'Repeat contact save',
    'publicCard.service.ts',
    /emailSubject: `Contact Saves: \$\{displayName\} saved your card again`/,
  ],
  ['Anonymous contact download', 'publicCard.service.ts', /Contact Saves: someone saved your contact from/],
  ['Returning customer', 'publicCard.service.ts', /type: 'viewer_return'/],
  ['Note left on the card', 'publicCard.service.ts', /title: 'New note on your vBiz Me card'/],
  ['Lead added by someone else', 'crm.service.ts', /eventKey: `crm_lead_added:/],
  ['Lead note by someone else', 'leadNote.service.ts', /eventKey: `lead_note:/],
  ['CRM work note (owner)', 'workNote.service.ts', /title: ownerCopy\.title/],
  ['Wish & Outreach delivered (owner)', 'crmReminder.service.ts', /eventKey: `crm_wish_delivered:/],
  [
    'Wish scheduled / moved / cancelled on your card',
    'crmEvent.service.ts',
    /eventKey: `\$\{eventId\}:\$\{profileId\}`/,
  ],
]

describe('every owner event alerts by push and email', () => {
  for (const [name, file, anchor] of EVENTS) {
    it(name, () => {
      const code = src(file)
      const m = anchor.exec(code)
      assert.ok(m, `anchor not found in ${file}`)
      // The notifyExactCardOwnerInbox call around the anchor.
      const start = code.lastIndexOf('notifyExactCardOwnerInbox', m.index)
      assert.ok(start >= 0 && m.index - start < 2500, `${name}: no owner notify call before anchor`)
      const block = code.slice(start, m.index + 1500)
      assert.doesNotMatch(block.slice(0, block.indexOf('push')), /sendEmail: false/, `${name}: email is off`)
      assert.match(block, /push:/, `${name}: no push`)
      assert.match(block, OWNER_TYPES, `${name}: push type is not an owner alert type`)
    })
  }

  it('1-on-1 owner alerts: request (push+email+text) and confirmed (push+email+text)', () => {
    const code = src('oneOnOne.service.ts')
    assert.match(code, /notifyCardPush\(\s*profile\.id/)
    assert.match(code, /New 1-on-1 request from \$\{guestName\}`, emailHtml, '1-on-1 request owner'/)
    assert.match(code, /'1-on-1 confirm stakeholders'/)
    assert.match(code, /notifyOwnerMeetingPush\(/)
  })

  it('saved-contact pushes are owner alerts', () => {
    assert.equal((savedContactPush.match(/type: 'save_contact'/g) || []).length, 6)
  })
})
