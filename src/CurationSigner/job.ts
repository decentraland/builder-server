import {
  ApprovalMessage,
  MAX_APPROVAL_DETAIL_LENGTH,
} from '../Curation/AutoApproval.types'
import { ApprovalDeps, approveCollection } from './approve'
import { ApprovalGoneError, ApprovalRefusedError } from './errors'
import { QueuedApproval, WorkQueue } from './workQueue'

/** Between attempts: a congested network, a Catalyst rate limit or an outage take minutes to clear. */
export const RETRY_DELAYS_MS = [30 * 1000, 2 * 60 * 1000, 5 * 60 * 1000]
const EMPTY_RECEIVES_TO_EXIT = 2

export type JobDeps = ApprovalDeps & {
  queue: Pick<WorkQueue, 'receive' | 'keep' | 'delete'>
  shouldStop: () => boolean
}

/** Works through the queue one approval at a time and ends once it is empty: the next request starts another job. */
export async function runJob(deps: JobDeps): Promise<void> {
  let emptyReceives = 0
  while (emptyReceives < EMPTY_RECEIVES_TO_EXIT && !deps.shouldStop()) {
    const queued = await deps.queue.receive()
    if (!queued) {
      emptyReceives++
      continue
    }
    emptyReceives = 0
    const release = deps.queue.keep(queued)
    try {
      await handle(queued, deps)
    } finally {
      release()
    }
  }
}

async function handle(queued: QueuedApproval, deps: JobDeps): Promise<void> {
  const { message } = queued
  if (!message) {
    deps.log('Dropping a message that is not an approval')
    await deps.queue.delete(queued)
    return
  }
  const log = (text: string) =>
    deps.log(`[${message.collectionId} ${message.approvalId}] ${text}`)
  const detail = await tryToApprove(message, { ...deps, log })
  if (detail !== undefined) {
    log(`Not approved: ${detail}`)
    try {
      await deps.builder.sendResult(message, {
        status: 'failed',
        detail: detail.slice(0, MAX_APPROVAL_DETAIL_LENGTH),
      })
    } catch (error) {
      // The Builder's sweep hands it to a curator by itself.
      log(`Could not report it: ${(error as Error).message}`)
    }
  }
  await deps.queue.delete(queued)
}

/** Undefined once it is done or nobody waits for it, otherwise why a curator has to take over. */
async function tryToApprove(
  message: ApprovalMessage,
  deps: JobDeps
): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      await approveCollection(message, deps)
      deps.log('Approved')
      return undefined
    } catch (error) {
      if (error instanceof ApprovalGoneError) {
        deps.log('It no longer exists')
        return undefined
      }
      const reason = (error as Error).message
      if (
        error instanceof ApprovalRefusedError ||
        attempt >= RETRY_DELAYS_MS.length
      ) {
        return reason
      }
      deps.log(`Attempt ${attempt + 1} failed: ${reason}`)
      await deps.sleep(RETRY_DELAYS_MS[attempt])
    }
  }
}
