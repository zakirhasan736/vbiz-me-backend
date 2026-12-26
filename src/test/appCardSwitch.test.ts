import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import appPush from '../services/appPush.service'
import { prisma } from '../utils/prisma'

type Row = { id: string; profileId: string; audience: string; isActive: boolean }

// Corporate account "hq" owns card "own" and manages member card "member" (assigned to "bob").
const CARDS = [
  { id: 'member', userId: 'bob', companyUserId: 'hq' },
  { id: 'own', userId: 'hq', companyUserId: null },
  { id: 'stranger', userId: 'eve', companyUserId: null },
]
let rows: Row[] = []

const mine = (id: string) => CARDS.filter((c) => c.userId === id || c.companyUserId === id)

type StubArgs = {
  where: {
    id: string
    OR: Array<{ id: string; userId: string; profileId: string }>
    profileId_endpointHash: { profileId: string }
  }
  create: Row
  data: Partial<Row>
}

const stub = (delegate: unknown, methods: Record<string, (args: StubArgs) => unknown>) => {
  for (const [name, run] of Object.entries(methods)) {
    Object.defineProperty(delegate, name, {
      configurable: true,
      value: async (args: unknown) => run(args as StubArgs),
    })
  }
}

stub(prisma.profile, {
  findMany: ({ where }) =>
    mine(where.OR[0].userId).map((c) => ({ ...c, slug: c.id, name: c.id, settings: [], attachments: [] })),
  findFirst: ({ where }) => mine(where.OR[0].userId).find((c) => c.id === where.id) ?? null,
})
stub(prisma.pushSubscription, {
  findMany: () => rows.map((row) => ({ ...row, preferences: null, profile: { id: row.profileId } })),
  findFirst: ({ where }) =>
    where.OR ? (rows.find((r) => r.id === where.OR[0].id || r.profileId === where.OR[1].profileId) ?? null) : null,
  upsert: ({ where, create }) => {
    const row = { ...create, id: `row-${create.profileId}` }
    rows = [...rows.filter((r) => r.profileId !== where.profileId_endpointHash.profileId), row]
    return row
  },
  update: ({ where, data }) =>
    Object.assign(
      rows.find((r) => r.id === where.id)!,
      data
    ),
})

beforeEach(() => {
  rows = [{ id: 'row-own', profileId: 'own', audience: 'owner', isActive: true }]
})

const state = async () => {
  const { ownerCards } = await appPush.listAppConnections({ deviceToken: 'phone', userId: 'hq' })
  return ownerCards.map((card) => [card.profileId, card.id, card.muted])
}

test('a corporate owner sees every card, own card first and on, member cards on until switched off', async () => {
  assert.deepEqual(await state(), [
    ['own', 'row-own', false],
    ['member', 'conn_owner_member', false],
  ])
})

test('a member card can be switched on and off, and the own card off', async () => {
  const set = (id: string, muted: boolean) =>
    appPush.updateAppConnection(id, { deviceToken: 'phone', userId: 'hq', muted })
  assert.equal((await set('conn_owner_member', false)).muted, false)
  await set('row-own', true)
  assert.deepEqual(await state(), [
    ['own', 'row-own', true],
    ['member', 'row-member', false],
  ])
  // The app may still hold the first id.
  await set('conn_owner_member', true)
  assert.equal(rows.find((r) => r.profileId === 'member')?.isActive, false)
})

test("nobody can switch on alerts of a card they don't manage", async () => {
  const input = { deviceToken: 'phone', muted: false }
  await assert.rejects(appPush.updateAppConnection('conn_owner_stranger', { ...input, userId: 'hq' }), {
    statusCode: 404,
  })
  await assert.rejects(appPush.updateAppConnection('conn_owner_member', { ...input, userId: null }), {
    statusCode: 401,
  })
  assert.equal(rows.length, 1)
})
