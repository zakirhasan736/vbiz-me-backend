import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_CAMPAIGN_TIMEZONE,
  isValidScheduleTime,
  normalizeIanaTimeZone,
  parseScheduleTimeParts,
  readScheduleTime,
  zonedLocalDateTimeToUtc,
  zonedNowDateTime,
} from '../utils/scheduleTimezone'

describe('scheduleTimezone', () => {
  it('defaults invalid zones to America/New_York', () => {
    assert.equal(normalizeIanaTimeZone(''), DEFAULT_CAMPAIGN_TIMEZONE)
    assert.equal(normalizeIanaTimeZone('Not/AZone'), DEFAULT_CAMPAIGN_TIMEZONE)
    assert.equal(normalizeIanaTimeZone('America/Los_Angeles'), 'America/Los_Angeles')
  })

  it('converts Eastern wall time to a UTC instant (winter)', () => {
    // 2024-01-15 15:00 America/New_York = 20:00 UTC (EST, UTC-5)
    const utc = zonedLocalDateTimeToUtc('2024-01-15', '3:00 PM', 'America/New_York')
    assert.equal(utc.toISOString(), '2024-01-15T20:00:00.000Z')
  })

  it('handles Pacific daylight-saving summer offset', () => {
    // 2024-07-04 09:00 America/Los_Angeles = 16:00 UTC (PDT, UTC-7)
    const utc = zonedLocalDateTimeToUtc('2024-07-04', '09:00', 'America/Los_Angeles')
    assert.equal(utc.toISOString(), '2024-07-04T16:00:00.000Z')
  })

  it('reads every common way of typing a time', () => {
    const cases: Array<[string, number, number]> = [
      ['10:00 AM', 10, 0],
      ['3 PM', 15, 0],
      ['3pm', 15, 0],
      ['3:30 p.m.', 15, 30],
      ['12:00 AM', 0, 0],
      ['12 PM', 12, 0],
      ['14:30', 14, 30],
      ['14:30:00', 14, 30],
      ['09:05', 9, 5],
    ]
    for (const [input, hours, minutes] of cases) {
      assert.deepEqual(readScheduleTime(input), { hours, minutes }, input)
    }
  })

  it('rejects unreadable times instead of silently using midnight', () => {
    for (const bad of ['', 'soon', '25:00', '13 PM', '10:75', 'noon']) {
      assert.equal(isValidScheduleTime(bad), false, bad)
    }
    // Old callers still get the midnight fallback.
    assert.deepEqual(parseScheduleTimeParts('soon'), { hours: 0, minutes: 0 })
  })

  it('3 PM typed without minutes is 3 PM, not midnight', () => {
    const utc = zonedLocalDateTimeToUtc('2026-12-07', '3 PM', 'America/New_York')
    assert.equal(utc.toISOString(), '2026-12-07T20:00:00.000Z')
  })

  it('gives the current local date and time in a zone (for "send now")', () => {
    const at = new Date('2026-12-06T09:45:00.000Z')
    assert.deepEqual(zonedNowDateTime('America/New_York', at), { date: '2026-12-06', time: '4:45 AM' })
    assert.deepEqual(zonedNowDateTime('America/Los_Angeles', at), { date: '2026-12-06', time: '1:45 AM' })
  })
})
