/**
 * Back-office deep links for owner push + in-app notifications.
 * Keep paths relative so the web push SW can open the same origin.
 */

export type OwnerBackofficeArea =
  'contacts' | 'contact_notes' | 'leads' | 'calendar' | 'wish' | 'crm_notes' | 'card_home' | 'one_on_one'

/** Dashboard / CRM destinations for exact card-owner alerts. */
export function buildOwnerBackofficePath(area: OwnerBackofficeArea, profileId?: string | null): string {
  switch (area) {
    case 'contacts':
      return '/?contacts=1'
    case 'contact_notes':
      return '/?contacts=1&tab=notes'
    case 'leads':
      return '/crm?tab=leads'
    case 'calendar':
      return '/crm?tab=calendar'
    case 'wish':
      return '/crm?tab=events'
    case 'crm_notes':
      return '/crm?tab=work_notes'
    case 'one_on_one':
      return profileId?.trim() ? `/vcards/edit/home/${profileId.trim()}` : '/crm?tab=calendar'
    case 'card_home':
      return profileId?.trim() ? `/vcards/edit/home/${profileId.trim()}` : '/'
    default:
      return '/'
  }
}

/** Items an owner alert can open. The website reads the same names (`src/lib/alertItemLink.ts`). */
export type OwnerAlertItemKind = 'lead' | 'contact' | 'note' | 'request' | 'meeting' | 'wish' | 'work_note'

const ITEM_LINKS: Record<OwnerAlertItemKind, { area: OwnerBackofficeArea; param: string }> = {
  lead: { area: 'leads', param: 'lead' },
  contact: { area: 'contacts', param: 'contact' },
  note: { area: 'contact_notes', param: 'note' },
  request: { area: 'calendar', param: 'request' },
  meeting: { area: 'calendar', param: 'event' },
  wish: { area: 'wish', param: 'event' },
  work_note: { area: 'crm_notes', param: 'note' },
}

/** The page of ONE item, e.g. `/crm?tab=leads&lead={id}`. Without an id it opens the list. */
export function buildOwnerItemPath(kind: OwnerAlertItemKind, id?: string | null): string {
  const { area, param } = ITEM_LINKS[kind]
  const base = buildOwnerBackofficePath(area)
  return id?.trim() ? `${base}&${param}=${encodeURIComponent(id.trim())}` : base
}
