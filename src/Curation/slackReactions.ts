import { CollectionAttributes } from '../Collection/Collection.types'
import { isTPCollection } from '../utils/urn'
import { CollectionCuration } from './CollectionCuration/CollectionCuration.model'
import { CollectionCurationAttributes } from './CollectionCuration/CollectionCuration.types'
import {
  CollectionEvent,
  SWEEP_EXHAUSTED_REASON,
  TOO_LARGE_REASON,
} from './CollectionEvent/CollectionEvent.model'
import {
  CollectionEventAttributes,
  CollectionEventType,
  REVIEW_STAGE_EVENT_TYPES,
} from './CollectionEvent/CollectionEvent.types'
import { CurationStatus } from './Curation.types'
import { ItemCuration } from './ItemCuration/ItemCuration.model'
import { ValidationFinding, VALIDATOR_REVIEWER } from './AutoCuration.types'

const FINAL_ERROR_REASONS = [SWEEP_EXHAUSTED_REASON, TOO_LARGE_REASON]

export enum CurationReaction {
  // A custom emoji of the Decentraland workspace.
  AWAITING_CURATOR = 'review-pls',
  ASSIGNED = 'eyes',
  APPROVED = 'white_check_mark',
  REJECTED = 'x',
  AUTOMATED_RUNNING = 'hourglass_flowing_sand',
  AUTOMATED_PASSED = 'large_green_circle',
  AUTOMATED_PASSED_WITH_WARNINGS = 'large_yellow_circle',
  AUTOMATED_REJECTED = 'red_circle',
  AUTOMATED_UNDECIDED = 'white_circle',
}

export type CurationReactionState = {
  curation?: Pick<
    CollectionCurationAttributes,
    'status' | 'assignee' | 'reviewed_by'
  >
  latestStart?: Pick<CollectionEventAttributes, 'created_at'>
  /** The latest start's verdict, a hand-off included. */
  verdict?: Pick<CollectionEventAttributes, 'type' | 'payload'>
  latestApproval?: Pick<CollectionEventAttributes, 'created_at'>
  isBeingApproved?: boolean
}

/** The reactions a review thread's root should carry: at most one for the curator and one for the automated review. */
export function pickCurationReactions(
  state: CurationReactionState
): CurationReaction[] {
  const automated = pickAutomatedReaction(state)
  return [pickCuratorReaction(state, automated), automated].filter(
    (reaction): reaction is CurationReaction => reaction !== undefined
  )
}

export async function getCurationReactions(
  collection: CollectionAttributes
): Promise<CurationReaction[]> {
  const collectionId = collection.id
  const [curation, latestStart, latestApproval, stage] = await Promise.all([
    isTPCollection(collection)
      ? getThirdPartyCuration(collectionId)
      : CollectionCuration.findLatestByCollectionId(collectionId),
    CollectionEvent.findLatestByCollectionIdAndType(
      collectionId,
      CollectionEventType.REVIEW_AUTOMATED_STARTED
    ),
    CollectionEvent.findLatestByCollectionIdAndType(
      collectionId,
      CollectionEventType.REVIEW_APPROVED
    ),
    CollectionEvent.findLatestByCollectionIdAndTypes(
      collectionId,
      REVIEW_STAGE_EVENT_TYPES
    ),
  ])
  const verdict = latestStart
    ? await CollectionEvent.findVerdictByValidationId(
        collectionId,
        latestStart.payload.validationId as string
      )
    : undefined
  return pickCurationReactions({
    curation,
    latestStart,
    verdict,
    latestApproval,
    isBeingApproved:
      stage?.type === CollectionEventType.REVIEW_APPROVAL_REQUESTED,
  })
}

/**
 * A Third Party collection's request stays pending forever and only holds the assignee; the decisions are its items'
 * latest curations: pending while any item waits, rejected once none waits and any was rejected, approved otherwise.
 */
export function summarizeItemCurations(
  itemStatuses: CurationStatus[]
): CurationStatus {
  if (
    itemStatuses.length === 0 ||
    itemStatuses.includes(CurationStatus.PENDING)
  ) {
    return CurationStatus.PENDING
  }
  return itemStatuses.includes(CurationStatus.REJECTED)
    ? CurationStatus.REJECTED
    : CurationStatus.APPROVED
}

async function getThirdPartyCuration(
  collectionId: string
): Promise<CurationReactionState['curation']> {
  const [collectionCuration, itemCurations] = await Promise.all([
    CollectionCuration.findLatestByCollectionId(collectionId),
    ItemCuration.findByCollectionId(collectionId),
  ])
  if (!collectionCuration && itemCurations.length === 0) {
    return undefined
  }
  return {
    status: summarizeItemCurations(
      itemCurations.map((itemCuration) => itemCuration.status)
    ),
    assignee: collectionCuration?.assignee ?? null,
    reviewed_by: null,
  }
}

function pickCuratorReaction(
  { curation, isBeingApproved }: CurationReactionState,
  automated: CurationReaction | undefined
): CurationReaction | undefined {
  switch (curation?.status) {
    case CurationStatus.APPROVED:
      return CurationReaction.APPROVED
    // The validator's rejection is the automated review's reaction, not a curator's.
    case CurationStatus.REJECTED:
      return curation.reviewed_by === VALIDATOR_REVIEWER
        ? undefined
        : CurationReaction.REJECTED
    case CurationStatus.PENDING:
      if (curation.assignee) {
        return CurationReaction.ASSIGNED
      }
      // While the automated review or approval runs, the collection is not in the curators' queue yet.
      return automated === CurationReaction.AUTOMATED_RUNNING || isBeingApproved
        ? undefined
        : CurationReaction.AWAITING_CURATOR
    default:
      return undefined
  }
}

function pickAutomatedReaction({
  curation,
  latestStart,
  verdict,
  latestApproval,
}: CurationReactionState): CurationReaction | undefined {
  if (!latestStart) {
    return undefined
  }
  // A run older than the last approval belongs to the previous review: a new review without a run of its own shows none.
  if (
    curation?.status !== CurationStatus.APPROVED &&
    latestApproval &&
    new Date(latestStart.created_at).getTime() <
      new Date(latestApproval.created_at).getTime()
  ) {
    return undefined
  }
  switch (verdict?.type) {
    case undefined:
      return CurationReaction.AUTOMATED_RUNNING
    case CollectionEventType.REVIEW_AUTOMATED_PASSED:
      return hasWarnings(verdict.payload)
        ? CurationReaction.AUTOMATED_PASSED_WITH_WARNINGS
        : CurationReaction.AUTOMATED_PASSED
    case CollectionEventType.REVIEW_AUTOMATED_REJECTED:
      return CurationReaction.AUTOMATED_REJECTED
    case CollectionEventType.REVIEW_AUTOMATED_ERROR:
      // The sweep re-sends the same validation until it gets a verdict or gives up with a final reason.
      return FINAL_ERROR_REASONS.includes(String(verdict.payload.reason))
        ? CurationReaction.AUTOMATED_UNDECIDED
        : CurationReaction.AUTOMATED_RUNNING
    default:
      return CurationReaction.AUTOMATED_UNDECIDED
  }
}

function hasWarnings(payload: Record<string, unknown>): boolean {
  return countWarnings(payload).warnings > 0
}

export function countWarnings(
  payload: Record<string, unknown>
): {
  warnings: number
  itemsWithWarnings: number
  items: number
} {
  const items = Array.isArray(payload.items) ? payload.items : []
  let warnings = 0
  let itemsWithWarnings = 0
  for (const item of items as { findings?: ValidationFinding[] }[]) {
    const found = Array.isArray(item?.findings)
      ? item.findings.filter((finding) => finding?.severity === 'warning')
          .length
      : 0
    warnings += found
    itemsWithWarnings += found > 0 ? 1 : 0
  }
  return { warnings, itemsWithWarnings, items: items.length }
}
