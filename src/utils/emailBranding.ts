/**
 * vBiz Me branding for every outgoing email: a "vBiz Me" sender name instead of the bare Zoho
 * mailbox, the vBiz Me logo at the top, and (when the email is about a card) that card's photo
 * and name, like the push notification shows.
 */

export const EMAIL_LOGO_CID = 'vbiz-logo'

export type EmailCardBranding = {
  cardName?: string | null
  cardImageUrl?: string | null
}

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function clip(value: string, max: number) {
  const text = value.trim()
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text
}

/** "Jane Doe via vBiz Me" for card emails, otherwise the plain brand name. */
export function emailFromName(brandName: string, cardName?: string | null): string {
  const card = clip(String(cardName || '').replace(/["<>]/g, ''), 50)
  return card ? `${card} via ${brandName}` : brandName
}

function safeImageUrl(url?: string | null): string {
  const value = String(url || '').trim()
  return /^https:\/\//i.test(value) ? value : ''
}

function cardStrip(card?: EmailCardBranding): string {
  const name = clip(String(card?.cardName || ''), 80)
  if (!name) return ''
  const image = safeImageUrl(card?.cardImageUrl)
  const photo = image
    ? `<td style="width:56px;padding-right:12px;vertical-align:middle"><img src="${escapeHtml(image)}" alt="" width="48" height="48" style="display:block;width:48px;height:48px;border-radius:24px;object-fit:cover;border:1px solid #e2e8f0"></td>`
    : ''
  return `<tr><td style="padding:14px 24px;border-bottom:1px solid #e2e8f0;background:#f8fafc">
      <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>${photo}
        <td style="vertical-align:middle">
          <div style="font-size:16px;font-weight:700;color:#0f172a;line-height:1.3">${escapeHtml(name)}</div>
          <div style="font-size:12px;color:#64748b">vBiz Me digital card</div>
        </td></tr></table>
    </td></tr>`
}

/**
 * Wrap an email body in the vBiz Me frame. Templates that already place the logo themselves
 * (sign-in codes, password emails, birthday wish) are left as they are.
 */
export function brandEmailHtml(html: string, card?: EmailCardBranding): string {
  if (html.includes(`cid:${EMAIL_LOGO_CID}`)) return html
  return `<div style="margin:0;padding:24px 12px;background:#f1f5f9">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;margin:0 auto;border-collapse:separate;background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden">
    <tr><td style="padding:16px 24px;border-bottom:1px solid #e2e8f0">
      <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
        <td style="padding-right:10px;vertical-align:middle"><img src="cid:${EMAIL_LOGO_CID}" alt="vBiz Me" width="36" height="36" style="display:block;width:36px;height:36px;border-radius:8px"></td>
        <td style="vertical-align:middle;font-family:Arial,sans-serif;font-size:18px;font-weight:800;color:#0f172a">vBiz Me</td>
      </tr></table>
    </td></tr>
    ${cardStrip(card)}
    <tr><td style="padding:20px 24px 24px">${html}</td></tr>
  </table>
  <p style="max-width:640px;margin:12px auto 0;text-align:center;font-family:Arial,sans-serif;font-size:12px;color:#94a3b8">Sent by vBiz Me · <a href="https://www.vbizme.com" style="color:#94a3b8">vbizme.com</a></p>
</div>`
}
