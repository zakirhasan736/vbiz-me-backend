import jwt from 'jsonwebtoken'
import assert from 'node:assert/strict'
import test from 'node:test'
import config from '../configs/config'
import appPushService from '../services/appPush.service'

const status = (code: number) => (err: unknown) => (err as { statusCode?: number }).statusCode === code

test('two visitors on one network: the install handoff never guesses a card', async () => {
  const clientIp = '203.0.113.10'
  await appPushService.recordDeferredCardHandoff({ cardSlug: 'card-a', guestId: 'guest-a', clientIp })
  await appPushService.recordDeferredCardHandoff({ cardSlug: 'card-b', guestId: 'guest-b', clientIp })
  assert.deepEqual(await appPushService.claimDeferredCardHandoff({ clientIp }), { matched: false })
})

test('a phone with no pending install is not linked to any card', async () => {
  assert.deepEqual(await appPushService.claimDeferredCardHandoff({ clientIp: '203.0.113.11' }), { matched: false })
})

test('a website refresh token cannot be used as an app session', async () => {
  config.REFRESH_TOKEN.SECRET ||= 'test-refresh-secret'
  const websiteToken = jwt.sign({ id: 'user-1' }, config.REFRESH_TOKEN.SECRET)
  await assert.rejects(appPushService.refreshAppSession(websiteToken), status(401))
  await assert.rejects(appPushService.refreshAppSession(''), status(401))
})

test('a browser connect link that was never issued is refused', async () => {
  await assert.rejects(appPushService.exchangeBrowserConnectToken({ exchangeToken: 'nope' }), status(400))
})

test('announcements need a signed-in owner', async () => {
  await assert.rejects(
    appPushService.publishQuickAnnouncement({ user: null, cardSlug: 'card-a', body: 'Hello' }),
    status(401)
  )
})

test('connections can only be changed from the phone that owns them', async () => {
  await assert.rejects(appPushService.updateAppConnection('sub-1', { muted: true }), status(400))
  await assert.rejects(appPushService.removeAppConnection('sub-1'), status(400))
})
