import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import appPush from '../services/appPush.service'
import { prisma } from '../utils/prisma'

// Company "hq" manages Bob's card. "eve" is a separate business linked on the same phone.
const CARDS = [
  { id: 'hq-card', userId: 'hq', companyUserId: null },
  { id: 'bob-card', userId: 'bob', companyUserId: 'hq' },
  { id: 'eve-card', userId: 'eve', companyUserId: null },
]
let active: Set<string>

const define = (delegate: unknown, name: string, run: (args: never) => unknown) =>
  Object.defineProperty(delegate, name, { configurable: true, value: async (args: never) => run(args) })

define(prisma.user, 'findMany', ({ where }: { where: { email: { in: string[] } } }) =>
  where.email.in.map((email) => ({ id: email.split('@')[0] }))
)
define(prisma.profile, 'findMany', ({ where }: { where: { OR: [{ userId: { in: string[] } }] } }) =>
  CARDS.filter((c) => where.OR[0].userId.in.some((id) => id === c.userId || id === c.companyUserId))
)
define(prisma.pushSubscription, 'updateMany', ({ where }: { where: { profileId?: { in: string[] } } }) => {
  const hit = [...active].filter((id) => !where.profileId || where.profileId.in.includes(id))
  hit.forEach((id) => active.delete(id))
  return { count: hit.length }
})

beforeEach(() => {
  active = new Set(CARDS.map((card) => card.id))
})

test('unlinking one Back Office leaves the other one alone', async () => {
  await appPush.disconnectAppOwner('phone', { accountEmail: 'eve@x.co', linkedEmails: ['hq@x.co'] })
  assert.deepEqual([...active], ['hq-card', 'bob-card'])
})

test('a card the remaining account also manages keeps its switch', async () => {
  await appPush.disconnectAppOwner('phone', { accountEmail: 'bob@x.co', linkedEmails: ['hq@x.co'] })
  assert.ok(active.has('bob-card'))
})

test('disconnecting the whole phone still stops everything', async () => {
  await appPush.disconnectAppOwner('phone')
  assert.equal(active.size, 0)
})
