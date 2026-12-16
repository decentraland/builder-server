import { db } from '../database'
import { AutoApprovalService } from './AutoApproval.service'
import { AutoCurationService } from './AutoCuration.service'
import { SWEEP_INTERVAL_MS } from './AutoCuration.types'

export { SWEEP_INTERVAL_MS }
// Session-level advisory lock so only one server instance runs the sweep at a time.
export const SWEEP_LOCK_KEY = 20260929

// The advisory lock is re-entrant on this process's shared connection, so it can't stop a slow sweep from overlapping the next tick.
let isSweeping = false

export async function runAutoCurationSweep(
  service: AutoCurationService,
  approvals = new AutoApprovalService()
): Promise<boolean> {
  if (isSweeping) {
    return false
  }
  isSweeping = true
  try {
    return await sweepUnderLock(service, approvals)
  } finally {
    isSweeping = false
  }
}

async function sweepUnderLock(
  service: AutoCurationService,
  approvals: AutoApprovalService
): Promise<boolean> {
  const [lock] = (await db.query('SELECT pg_try_advisory_lock($1) AS locked', [
    SWEEP_LOCK_KEY,
  ])) as { locked: boolean }[]
  if (!lock?.locked) {
    return false
  }

  try {
    // Each step runs whatever the others did; the first failure is reported once all ran.
    let failure: unknown
    for (const step of [
      () => service.sweepStaleValidations(),
      () => service.revalidateEditedCollections(),
      () => approvals.sweep(),
    ]) {
      try {
        await step()
      } catch (error) {
        failure = failure ?? error
      }
    }
    if (failure) {
      throw failure
    }
  } finally {
    await db.query('SELECT pg_advisory_unlock($1)', [SWEEP_LOCK_KEY])
  }
  return true
}

export function startAutoCurationSweep(
  service = new AutoCurationService(),
  approvals = new AutoApprovalService()
): NodeJS.Timeout {
  const timer = setInterval(() => {
    runAutoCurationSweep(service, approvals).catch((error: Error) => {
      console.error('Error sweeping stale validations', error.message)
    })
  }, SWEEP_INTERVAL_MS)
  timer.unref()
  return timer
}
