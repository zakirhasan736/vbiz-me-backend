import { crmLeadDisplayName } from './crmLeadOrigin'
import { toE164 } from './smsMessage'

/** A CRM lead the phone app can recognise when they call. */
export type CallerLead = {
  id: string
  phone: string
  /** Last 10 digits. Matches with or without a country code. */
  normalizedDigits: string
  /** iPhone caller ID needs the full international number. Null when the country is unknown. */
  e164: string | null
  name: string
  company: string
  tag: string
  cardName: string
  cardSlug: string
  savedAt: string
  lastActivity: string
  leadUrl: string
}

type LeadRow = {
  id: string
  fullName?: string | null
  email?: string | null
  phone?: string | null
  meta?: unknown
  createdAt: Date
}

type CardRow = {
  name?: string | null
  slug?: string | null
  countryCode?: string | null
  addresses?: { country: string | null }[]
}

const MIN_DIGITS = 7

/** `null` when the lead left no usable phone number. */
export function toCallerLead(lead: LeadRow, card?: CardRow | null): CallerLead | null {
  const phone = (lead.phone || '').trim()
  const digits = phone.replace(/\D/g, '')
  if (digits.length < MIN_DIGITS) return null
  const meta = lead.meta && typeof lead.meta === 'object' && !Array.isArray(lead.meta) ? lead.meta : {}
  const company = (meta as Record<string, unknown>).company
  const savedAt = lead.createdAt.toISOString()
  return {
    id: lead.id,
    phone,
    normalizedDigits: digits.slice(-10),
    e164: toE164(phone, card?.countryCode?.trim() || card?.addresses?.[0]?.country?.trim() || null),
    name: crmLeadDisplayName(lead),
    company: typeof company === 'string' ? company.trim() : '',
    tag: 'Lead',
    cardName: card?.name?.trim() || 'vBiz Me',
    cardSlug: card?.slug || '',
    savedAt,
    lastActivity: `Saved your card · ${savedAt.slice(0, 10)}`,
    leadUrl: `/crm?tab=leads&q=${encodeURIComponent(lead.email?.trim() || phone)}`,
  }
}

/** Newest first in, one lead per phone number out: the latest save is the one shown. */
export function uniqueCallerLeads(leads: (CallerLead | null)[]): CallerLead[] {
  const seen = new Set<string>()
  return leads.filter((lead): lead is CallerLead => {
    if (!lead || seen.has(lead.normalizedDigits)) return false
    seen.add(lead.normalizedDigits)
    return true
  })
}

const clip = (value: string, max: number) => (value.length > max ? value.slice(0, max) : value)

/** Sent inside the owner's "new lead" push, so the phone recognises the caller straight away. */
export function callerLeadForPush(lead: CallerLead): string {
  return JSON.stringify({
    id: lead.id,
    phone: clip(lead.phone, 40),
    name: clip(lead.name, 80),
    company: clip(lead.company, 80),
    cardName: clip(lead.cardName, 80),
    savedAt: lead.savedAt,
    leadUrl: clip(lead.leadUrl, 300),
  })
}
