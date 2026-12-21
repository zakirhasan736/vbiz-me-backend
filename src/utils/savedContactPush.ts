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
