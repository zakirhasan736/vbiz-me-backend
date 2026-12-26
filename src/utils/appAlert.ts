/**
 * What a phone alert is about, who it is for and how the app draws it.
 *
 * Several services send different events under one push type (`meeting_alert` covers 1-on-1s,
 * wishes and CRM notes), so the category also looks at the link and the title.
 */
export type AppAlertCategory =
  | 'lead'
  | 'returning'
  | 'meeting'
  | 'note'
  | 'wish'
  | 'offer'
  | 'post'
  | 'card_update'
  | 'announcement'
  | 'vbizme'
  | 'test'

/** `owner` = about a card this person manages. `customer` = from a card this person follows. */
export type AppAlertRecipient = 'owner' | 'customer'

/** Every alert has one button. Answering happens on the website. */
export type AppAlertAction = { id: 'open'; label: string; kind: 'primary' }

type AlertCopy = { type?: string; title?: string; body?: string; url?: string }

/** Alerts with one fixed kind, whatever they link to. */
const TYPE_CATEGORY: Record<string, AppAlertCategory> = {
  card_shared: 'returning',
  one_on_one_opened: 'returning',
  one_on_one_changed_by_customer: 'meeting',
  business_inquiry: 'lead',
  review_submitted: 'note',
  wish_opened: 'wish',
  wish_reminder: 'wish',
  wish_delivery_failed: 'wish',
  daily_brief: 'vbizme',
  security_new_login: 'vbizme',
  security_password_changed: 'vbizme',
  subscription_renewal: 'vbizme',
  payment_failed: 'vbizme',
  corporate_announcement: 'vbizme',
  card_assigned: 'vbizme',
}

const OWNER_TYPES = new Set([
  'save_contact',
  'viewer_return',
  'meeting_alert',
  'owner_test',
  'admin_announcement',
  'global_announcement',
  'birthday_greeting',
  ...Object.keys(TYPE_CATEGORY),
])

/** About the account itself: the lock screen says what kind of alert it is, not the details. */
const PRIVATE_ACCOUNT_TYPES = new Set([
  'daily_brief',
  'security_new_login',
  'security_password_changed',
  'subscription_renewal',
  'payment_failed',
  'corporate_announcement',
  'card_assigned',
])

export function classifyAppAlert(alert: AlertCopy): AppAlertCategory {
  const type = alert.type || ''
  const url = (alert.url || '').toLowerCase()
  const title = (alert.title || '').toLowerCase()
  if (Object.hasOwn(TYPE_CATEGORY, type)) return TYPE_CATEGORY[type]

  switch (type) {
    case 'owner_test':
      return 'test'
    case 'offers':
      return 'offer'
    case 'news':
      return 'post'
    case 'announcement_updates':
      return 'announcement'
    case 'admin_announcement':
    case 'global_announcement':
    case 'birthday_greeting':
      return 'vbizme'
    case 'viewer_return':
      return 'returning'
  }
  if (/\/wish\/|[?&]tab=(events|wish)\b/.test(url)) return 'wish'
  if (/[?&]tab=(notes|work_notes)\b/.test(url) || /replied to your (note|message)/.test(title)) return 'note'
  if (type === 'save_contact') return 'lead'
  if (type === 'meeting_alert') return /^wish\b/.test(title) ? 'wish' : 'meeting'
  return 'card_update'
}

export function defaultAppRecipient(type?: string): AppAlertRecipient {
  return OWNER_TYPES.has(type || '') ? 'owner' : 'customer'
}

const COLORS: Record<AppAlertCategory, { bg: string; fg: string }> = {
  lead: { bg: '#392C19', fg: '#EAC47B' },
  returning: { bg: '#392C19', fg: '#EAC47B' },
  meeting: { bg: '#1F2C4D', fg: '#A9C6FF' },
  note: { bg: '#14302A', fg: '#7FE3BE' },
  wish: { bg: '#342915', fg: '#FFE4AE' },
  offer: { bg: '#3A2C16', fg: '#EAC47B' },
  post: { bg: '#3A1E2A', fg: '#F5B3CF' },
  card_update: { bg: '#392C19', fg: '#EAC47B' },
  announcement: { bg: '#392C19', fg: '#EAC47B' },
  vbizme: { bg: '#000000', fg: '#EAC47B' },
  test: { bg: '#000000', fg: '#EAC47B' },
}

const OPEN_LABELS: Record<AppAlertCategory, string> = {
  lead: 'Open lead',
  returning: 'Open contact',
  meeting: 'Open request',
  note: 'Open note',
  wish: 'Open wish',
  offer: 'Open offer',
  post: 'Open post',
  card_update: 'Open card',
  announcement: 'Open announcement',
  vbizme: 'Open',
  test: 'Open',
}

const TYPE_OPEN_LABELS: Record<string, string> = {
  card_shared: 'Open card stats',
  one_on_one_opened: 'Open contact',
  business_inquiry: 'Open inquiry',
  review_submitted: 'Open review',
  daily_brief: 'Open summary',
  security_new_login: 'Open account',
  security_password_changed: 'Open account',
  subscription_renewal: 'Open billing',
  payment_failed: 'Open billing',
  card_assigned: 'Open card',
}

export function appAlertActions(category: AppAlertCategory, recipient: AppAlertRecipient, type = ''): AppAlertAction[] {
  const customer = recipient === 'customer'
  const label = Object.hasOwn(TYPE_OPEN_LABELS, type)
    ? TYPE_OPEN_LABELS[type]
    : customer && category === 'meeting'
      ? 'Open 1-on-1'
      : customer && category === 'note'
        ? 'Open reply'
        : OPEN_LABELS[category]
  return [{ id: 'open', label, kind: 'primary' }]
}

/** The website page an alert opens. Browser alerts keep their own links. */
export function appAlertUrl(alert: AlertCopy & { category: AppAlertCategory; recipient: AppAlertRecipient }) {
  const url = alert.url || '/'
  const person = url === '/crm?tab=leads' ? personInAlert(alert.title, alert.body) : null
  if (person) return `${url}&q=${encodeURIComponent(person)}`
  const editorCard = url.match(/^\/vcards\/edit\/home\/([^/?#]+)$/)?.[1]
  if (!editorCard || alert.recipient !== 'owner') return url
  // 1-on-1 requests are answered on the Events page. The editor needs `cardId`, or it falls back to the card list.
  return alert.category === 'meeting' ? `/events?profileId=${editorCard}` : `/vcards/edit/home?cardId=${editorCard}`
}

/** Shown while the phone is locked: what happened, never a customer's name or message. */
const TYPE_LOCK_TEXT: Record<string, string> = {
  card_shared: 'Your card was shared',
  one_on_one_opened: 'Someone is interested in a 1-on-1',
  one_on_one_changed_by_customer: '1-on-1 changed',
  business_inquiry: 'New business inquiry',
  review_submitted: 'New review',
  daily_brief: 'Your daily brief',
  wish_opened: 'Your wish was opened',
  wish_reminder: 'A wish goes out tomorrow',
  wish_delivery_failed: 'A wish was not delivered',
  security_new_login: 'Security alert',
  security_password_changed: 'Security alert',
  subscription_renewal: 'Plan update',
  payment_failed: 'Billing alert',
  corporate_announcement: 'Team announcement',
  card_assigned: 'Card access changed',
}

export function appAlertLockText(
  category: AppAlertCategory,
  recipient: AppAlertRecipient,
  title = '',
  type = ''
): string {
  if (Object.hasOwn(TYPE_LOCK_TEXT, type)) return TYPE_LOCK_TEXT[type]
  const customer = recipient === 'customer'
  switch (category) {
    case 'lead':
      return /^new lead|became a lead/i.test(title) ? 'New lead' : 'Someone saved your card'
    case 'returning':
      return 'A visitor is back on your card'
    case 'meeting':
      if (/start/i.test(title)) return 'A meeting is starting'
      if (/request/i.test(title)) return customer ? 'Update on your 1-on-1 request' : 'New 1-on-1 request'
      return 'Meeting update'
    case 'note':
      return customer ? 'Replied to your note' : 'New note on your card'
    case 'wish':
      return customer ? 'Sent you a wish' : 'Wish & Outreach update'
    case 'offer':
      return 'New offer'
    case 'post':
      return 'New post'
    case 'announcement':
      return 'New announcement'
    case 'card_update':
      return 'Card updated'
    case 'test':
      return 'Test alert'
    default:
      return 'News from vBiz Me'
  }
}

/** Card news is public, so the lock screen may show it in full. Everything else is about a person. */
export function isPublicAppAlert(category: AppAlertCategory, type = ''): boolean {
  if (PRIVATE_ACCOUNT_TYPES.has(type)) return false
  return ['offer', 'post', 'card_update', 'announcement', 'vbizme', 'test'].includes(category)
}

const PERSON_RE =
  /^(\p{Lu}[\p{L}'’.-]*(?: \p{Lu}[\p{L}'’.-]*){0,3}) (?:became|saved|shared|viewed|is|left|requested|asked|sent|added)\b/u
const NOT_A_PERSON = /^(someone|a|an|the|your|new|visitor|anonymous)\b/i

/** "Jane Doe became a lead" → "Jane Doe", for the round avatar. */
export function personInAlert(title = '', body = ''): string | null {
  for (const text of [title, body]) {
    const name = text.match(PERSON_RE)?.[1]
    if (name && !NOT_A_PERSON.test(name)) return name
  }
  return null
}

export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const picked = words.length > 1 ? [words[0], words[words.length - 1]] : words
  return (
    picked
      .map((word) => [...word][0])
      .join('')
      .toUpperCase() || 'vB'
  )
}

export function describeAppAlert(alert: AlertCopy & { recipient?: AppAlertRecipient; cardName: string }) {
  const category = classifyAppAlert(alert)
  const recipient = alert.recipient || defaultAppRecipient(alert.type)
  const isVbizme = category === 'vbizme' || category === 'test'
  const person = recipient === 'owner' ? personInAlert(alert.title, alert.body) : null
  return {
    category,
    recipient,
    /** Which card this is about, and the reader's relation to it. */
    contextLine: isVbizme ? 'vBiz Me' : `${recipient === 'owner' ? 'Your card' : 'Following'} · ${alert.cardName}`,
    lockText: appAlertLockText(category, recipient, alert.title, alert.type),
    isPublic: isPublicAppAlert(category, alert.type),
    initials: isVbizme ? 'vB' : initialsOf(person || alert.cardName),
    colors: COLORS[category],
    actions: appAlertActions(category, recipient, alert.type),
  }
}

type InboxRow = {
  eventId: string
  category: AppAlertCategory
  profileId?: string
  title: string
  body: string
  createdAt: string
}

const SAME_EVENT_MS = 3 * 60 * 1000

/**
 * The same event can be in the inbox twice: once as the alert that was pushed and once as the saved
 * record. Keep the record (it has the lead's details) under the pushed id, so a tapped alert finds it.
 */
export function mergeInboxRows<T extends InboxRow>(pushed: T[], records: T[]): T[] {
  const left = [...records]
  const merged = pushed.map((alert) => {
    const index = left.findIndex(
      (row) =>
        row.eventId === alert.eventId ||
        (row.category === alert.category &&
          Boolean(row.profileId) &&
          row.profileId === alert.profileId &&
          Math.abs(Date.parse(row.createdAt) - Date.parse(alert.createdAt)) < SAME_EVENT_MS &&
          `${alert.title} ${alert.body}`.toLowerCase().includes(row.title.toLowerCase()))
    )
    if (index < 0) return alert
    const [record] = left.splice(index, 1)
    return { ...record, eventId: alert.eventId }
  })
  return [...merged, ...left].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}
