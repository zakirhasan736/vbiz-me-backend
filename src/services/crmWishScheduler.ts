import config from '../configs/config'
import logger from '../utils/logger'
import { prisma } from '../utils/prisma'

/**
 * Exact-time delivery for CRM Wish & Outreach.
 *
 * The 5-minute reminder cron alone sends a wish up to 5 minutes late. Instead, every wish due
 * within the next two minutes gets its own timer that fires on its scheduled second. A sweep
 * every 30 seconds arms timers as wishes come within that window, so nothing is lost after a
 * restart, and long timers are never held in memory. Delivery is claimed atomically
 * (claimCrmEventDelivery), so a timer, the sweep and the safety cron can never double-send.
 */

const ARM_WINDOW_MS = 2 * 60_000
const SWEEP_EVERY_MS = 30_000
const CATCHUP_MS = 7 * 24 * 60 * 60_000

const timers = new Map<string, ReturnType<typeof setTimeout>>()
let started = false

/** Wait until `startsAt`. A timer that fires a moment early must not miss the claim. */
async function waitUntil(startsAtMs: number) {
  let remaining = startsAtMs - Date.now()
  while (remaining > 20) {
    await new Promise((resolve) => setTimeout(resolve, remaining - 10))
    remaining = startsAtMs - Date.now()
  }
  while (Date.now() < startsAtMs) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

async function fire(id: string) {
  try {
    const row = await prisma.crmEvent.findUnique({
      where: { id },
      select: { startsAt: true, status: true, reminderSentAt: true },
    })
    if (!row || row.reminderSentAt || row.status !== 'Scheduled') return
    await waitUntil(row.startsAt.getTime())
    // Imported lazily: the reminder service imports the CRM event service, which imports this file.
    const { deliverCrmEventById } = await import('./crmReminder.service')
    await deliverCrmEventById(id)
  } catch (error) {
    logger.error('CRM wish exact delivery failed', { crmEventId: id, error })
  }
}

/** Stop a pending timer (cancelled, deleted or rescheduled wish). */
export function cancelCrmWishTimer(id: string) {
  const timer = timers.get(id)
  if (timer) clearTimeout(timer)
  timers.delete(id)
}

/**
 * Schedule delivery of a wish at `startsAt` (or now, if that time has passed). Wishes further
 * out than the arm window are left to the sweep, which arms them when they get close.
 */
export function armCrmWish(id: string, startsAt: Date) {
  cancelCrmWishTimer(id)
  const delay = startsAt.getTime() - Date.now()
  if (!Number.isFinite(delay) || delay > ARM_WINDOW_MS) return
  const timer = setTimeout(
    () => {
      timers.delete(id)
      void fire(id)
    },
    Math.max(0, delay)
  )
  timer.unref?.()
  timers.set(id, timer)
}

/** Arm every unsent wish that is due now or within the arm window. */
export async function sweepCrmWishes(now: Date = new Date()) {
  const rows = await prisma.crmEvent.findMany({
    where: {
      status: 'Scheduled',
      reminderSentAt: null,
      startsAt: { gte: new Date(now.getTime() - CATCHUP_MS), lte: new Date(now.getTime() + ARM_WINDOW_MS) },
    },
    select: { id: true, startsAt: true },
    orderBy: { startsAt: 'asc' },
    take: 200,
  })
  for (const row of rows) {
    if (!timers.has(row.id)) armCrmWish(row.id, row.startsAt)
  }
}

/** Start the sweep. Safe to call once at boot. Exact wish timers run even if the 5-minute cron is off. */
export function startCrmWishScheduler() {
  if (started) return
  started = true
  if (!config.CRM_REMINDER_CRON.ENABLED) {
    logger.info('CRM reminder cron is off; wish scheduler still arms exact send times')
  }
  const sweep = () => {
    void sweepCrmWishes().catch((error) => logger.error('CRM wish sweep failed', error))
  }
  sweep()
  setInterval(sweep, SWEEP_EVERY_MS).unref?.()
  logger.info(`CRM wish scheduler started (sweep every ${SWEEP_EVERY_MS / 1000}s, exact timers)`)
}

/** For tests. */
export function pendingCrmWishTimerIds(): string[] {
  return [...timers.keys()]
}
