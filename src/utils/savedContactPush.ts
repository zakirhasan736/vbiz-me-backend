/**
 * Owner lock-screen alert for a contact save. One push per save, named when the visitor gave
 * a name, and no email/phone on the lock screen (that text helped Chrome on Android flag alerts
 * as "Possible spam"). Full details stay in the inbox, email and back office.
 */
export function savedContactPush(input: {
  qualifiedLead: boolean
  named: boolean
  displayName: string
  cardName: string
  url: string
}): { title: string; body: string; type: 'save_contact'; url: string } {
  const name = input.displayName.trim().slice(0, 40) || 'Someone'
  const card = input.cardName.trim().slice(0, 60) || 'your card'
  if (input.qualifiedLead) {
    return {
      title: `New lead: ${name}`.slice(0, 80),
      body: `${name} saved your contact from ${card} and shared their details. Open vBiz Me to follow up.`,
      type: 'save_contact',
      url: input.url,
    }
  }
  if (input.named) {
    return {
      title: `${name} saved your contact`.slice(0, 80),
      body: `${name} downloaded your contact card from ${card}. No email or phone was shared.`,
      type: 'save_contact',
      url: input.url,
    }
  }
  return {
    title: 'Someone saved your contact',
    body: `A visitor downloaded your contact card from ${card} without leaving their name.`,
    type: 'save_contact',
    url: input.url,
  }
}

/** Owner push for a contact who saved the card before and saved it again. */
export function savedContactAgainPush(input: { displayName: string; cardName: string; url: string }): {
  title: string
  body: string
  type: 'save_contact'
  url: string
} {
  const name = input.displayName.trim().slice(0, 40) || 'Someone'
  const card = input.cardName.trim().slice(0, 60) || 'your card'
  return {
    title: `${name} saved your contact again`.slice(0, 80),
    body: `${name} saved your contact card from ${card} again. Open vBiz Me to see it.`,
    type: 'save_contact',
    url: input.url,
  }
}

/**
 * One save tap reports twice (the Save Contact form, then the contact file download), seconds
 * apart. Alert the owner once per this window per contact; any later save alerts again.
 */
export const REPEAT_SAVE_ALERT_WINDOW_MS = 2 * 60 * 1000

function metaRecord(meta: unknown): Record<string, unknown> {
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {}
}

export function shouldAlertRepeatSave(meta: unknown, now: number = Date.now()): boolean {
  const last = Date.parse(String(metaRecord(meta).ownerSaveAlertAt || ''))
  return !Number.isFinite(last) || now - last >= REPEAT_SAVE_ALERT_WINDOW_MS
}

export function stampOwnerSaveAlert<T>(meta: T, now: Date = new Date()): T {
  return { ...metaRecord(meta), ownerSaveAlertAt: now.toISOString() } as T
}
