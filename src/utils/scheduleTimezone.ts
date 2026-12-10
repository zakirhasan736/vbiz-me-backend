/** Default campaign / cron timezone for USA-facing schedules. */
export const DEFAULT_CAMPAIGN_TIMEZONE = 'America/New_York'

const USA_TIMEZONES = new Set([
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Phoenix',
  'America/Anchorage',
  'Pacific/Honolulu',
])

/** Normalize free-text / IANA zone; falls back to America/New_York. */
export function normalizeIanaTimeZone(timeZone?: string | null): string {
  const raw = (timeZone || '').trim()
  if (!raw) return DEFAULT_CAMPAIGN_TIMEZONE
  if (USA_TIMEZONES.has(raw)) return raw
  try {
    // Throws RangeError for invalid IANA ids.
    Intl.DateTimeFormat('en-US', { timeZone: raw }).format(new Date())
    return raw
  } catch {
    return DEFAULT_CAMPAIGN_TIMEZONE
  }
}

const AMPM_TIME = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*([ap])\.?\s*m\.?$/i
const TWENTY_FOUR_TIME = /^(\d{1,2}):(\d{2})(?::\d{2})?$/

/** Hours/minutes from "10:00 AM", "3 PM", "3pm", "3:30 p.m.", "14:30" or "14:30:00"; null if unreadable. */
export function readScheduleTime(time: string): { hours: number; minutes: number } | null {
  const trimmed = (time || '').trim()
  const ampm = trimmed.match(AMPM_TIME)
  if (ampm) {
    let hours = Number(ampm[1])
    const minutes = Number(ampm[2] || 0)
    if (hours < 1 || hours > 12 || minutes > 59) return null
    const pm = ampm[3].toLowerCase() === 'p'
    if (pm && hours < 12) hours += 12
    if (!pm && hours === 12) hours = 0
    return { hours, minutes }
  }
  const twentyFour = trimmed.match(TWENTY_FOUR_TIME)
  if (twentyFour) {
    const hours = Number(twentyFour[1])
    const minutes = Number(twentyFour[2])
    if (hours > 23 || minutes > 59) return null
    return { hours, minutes }
  }
  return null
}

/** True when {@link readScheduleTime} can read the time (use to reject input instead of guessing midnight). */
export function isValidScheduleTime(time: string): boolean {
  return readScheduleTime(time) !== null
}

/** Parse display time like "10:00 AM" / "14:30" into hours/minutes (unreadable → 00:00, kept for old callers). */
export function parseScheduleTimeParts(time: string): { hours: number; minutes: number } {
  return readScheduleTime(time) ?? { hours: 0, minutes: 0 }
}

/** "h:mm AM" display form used for stored schedule times. */
export function formatScheduleTime(hours: number, minutes: number): string {
  const period = hours >= 12 ? 'PM' : 'AM'
  const h12 = hours % 12 === 0 ? 12 : hours % 12
  return `${h12}:${String(minutes).padStart(2, '0')} ${period}`
}

function zonedParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const map: Record<string, string> = {}
  for (const part of parts) {
    if (part.type !== 'literal') map[part.type] = part.value
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    second: Number(map.second),
  }
}

/**
 * Convert a wall-clock local date+time in an IANA zone to a UTC Date.
 * Handles DST by measuring the zone offset at the guessed instant.
 */
export function zonedLocalDateTimeToUtc(dateYmd: string, time: string, timeZone?: string | null): Date {
  const tz = normalizeIanaTimeZone(timeZone)
  const { hours, minutes } = parseScheduleTimeParts(time)
  const [y, m, d] = dateYmd.split('-').map(Number)
  if (!y || !m || !d) return new Date(NaN)

  // Initial guess: treat wall time as UTC, then correct by zone offset.
  let utcMs = Date.UTC(y, m - 1, d, hours, minutes, 0, 0)
  for (let i = 0; i < 3; i += 1) {
    const asZone = zonedParts(utcMs, tz)
    const asZoneUtc = Date.UTC(asZone.year, asZone.month - 1, asZone.day, asZone.hour, asZone.minute, asZone.second)
    const wantedUtc = Date.UTC(y, m - 1, d, hours, minutes, 0, 0)
    const delta = wantedUtc - asZoneUtc
    if (delta === 0) break
    utcMs += delta
  }
  return new Date(utcMs)
}

/** The current wall-clock date ("YYYY-MM-DD") and time ("h:mm AM") in an IANA zone. */
export function zonedNowDateTime(timeZone?: string | null, at: Date = new Date()): { date: string; time: string } {
  const p = zonedParts(at.getTime(), normalizeIanaTimeZone(timeZone))
  return {
    date: `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`,
    time: formatScheduleTime(p.hour, p.minute),
  }
}

/** @deprecated Prefer {@link zonedLocalDateTimeToUtc} with an explicit IANA zone. */
export function computeStartsAt(
  date: string,
  time: string,
  timeZone: string | null | undefined = DEFAULT_CAMPAIGN_TIMEZONE
): Date {
  return zonedLocalDateTimeToUtc(date, time, timeZone)
}
