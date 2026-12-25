import 'dotenv/config'
import crypto from 'node:crypto'
import { buildFcmMessage } from './src/services/appPush.service'

const env = process.env
const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url')
async function accessToken() {
  const now = Math.floor(Date.now() / 1000)
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const body = b64(
    JSON.stringify({
      iss: env.FIREBASE_CLIENT_EMAIL,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  )
  const key = (env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n')
  const sig = crypto.createSign('RSA-SHA256').update(`${head}.${body}`).sign(key)
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${head}.${body}.${b64(sig)}`,
    }),
  })
  return ((await res.json()) as { access_token: string }).access_token
}
const icon = 'https://picsum.photos/id/64/300/300'
const samples: Record<string, any> = {
  lead: {
    type: 'save_contact',
    recipient: 'owner',
    title: 'Sample Person became a lead',
    body: 'Sample Person shared their contact details through Card A. Open vBiz Me to follow up.',
    cardName: 'Card A',
    profileId: 'pa',
    slug: 'card-a',
    url: '/crm?tab=leads',
    icon,
  },
  note: {
    type: 'save_contact',
    recipient: 'owner',
    title: 'New note on your vBiz Me card',
    body: 'Sample Person left you a note. Open vBiz Me to read it.',
    cardName: 'Card A',
    profileId: 'pa',
    slug: 'card-a',
    url: '/?contacts=1&tab=notes',
    icon,
  },
  offer: {
    type: 'offers',
    recipient: 'customer',
    title: 'Spring offer: 20% off',
    body: 'Card B published a new offer. Tap to see the details and how long it lasts.',
    cardName: 'Card B',
    profileId: 'pb',
    slug: 'card-b',
    url: '/vCard/card-b',
    icon,
  },
  meet: {
    type: 'meeting_alert',
    recipient: 'owner',
    title: 'New 1-on-1 request',
    body: 'Sample Person asked to meet on Monday at 10:00.',
    cardName: 'Card C',
    profileId: 'pc',
    slug: 'card-c',
    url: '/vcards/edit/home/pc',
    icon: 'https://picsum.photos/id/91/300/300',
  },
}
async function main() {
  const [token, ...names] = process.argv.slice(2)
  const auth = await accessToken()
  for (const name of names) {
    const message = buildFcmMessage(token, samples[name], `sample:${name}:${Date.now()}`, true)
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    })
    console.log(name, res.status, res.ok ? '' : (await res.text()).slice(0, 300))
  }
  process.exit(0)
}
void main()
