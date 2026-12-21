export enum CollectionEventType {
  COLLECTION_PUBLISHED = 'collection.published',
  REVIEW_HUMAN_REQUIRED = 'review.human_required',
  REVIEW_AUTOMATED_STARTED = 'review.automated_started',
  REVIEW_AUTOMATED_PASSED = 'review.automated_passed',
  REVIEW_AUTOMATED_REJECTED = 'review.automated_rejected',
  REVIEW_AUTOMATED_ERROR = 'review.automated_error',
  REVIEW_APPEAL_REQUESTED = 'review.appeal_requested',
  REVIEW_APPROVAL_REQUESTED = 'review.approval_requested',
  REVIEW_APPROVAL_DECLINED = 'review.approval_declined',
  REVIEW_ASSIGNED = 'review.assigned',
  REVIEW_APPROVED = 'review.approved',
  REVIEW_REJECTED = 'review.rejected',
  CHANGES_SUBMITTED = 'changes.submitted',
  REVIEW_COMMENT = 'review.comment',
}

export const HUMAN_DECISION_EVENT_TYPES: CollectionEventType[] = [
  CollectionEventType.REVIEW_APPROVED,
  CollectionEventType.REVIEW_REJECTED,
]

export const JUDGED_VERDICT_EVENT_TYPES: CollectionEventType[] = [
  CollectionEventType.REVIEW_AUTOMATED_PASSED,
  CollectionEventType.REVIEW_AUTOMATED_REJECTED,
]

/** Only curators read these: creators don't learn why their pass was not approved automatically. */
export const CURATOR_ONLY_EVENT_TYPES: CollectionEventType[] = [
  CollectionEventType.REVIEW_APPROVAL_DECLINED,
]

/** The events that move a review: an assignment, a comment or a declined approval doesn't. */
export const REVIEW_STAGE_EVENT_TYPES: CollectionEventType[] = Object.values(
  CollectionEventType
).filter(
  (type) =>
    type !== CollectionEventType.REVIEW_ASSIGNED &&
    type !== CollectionEventType.REVIEW_COMMENT &&
    type !== CollectionEventType.REVIEW_APPROVAL_DECLINED
)

export enum CollectionEventActor {
  CREATOR = 'creator',
  CURATOR = 'curator',
  VALIDATOR = 'validator',
  SYSTEM = 'system',
}

export type CollectionEventAttributes = {
  id: string
  collection_id: string
  type: CollectionEventType
  actor: CollectionEventActor
  actor_address: string | null
  payload: Record<string, unknown>
  created_at: Date
}

export type NewCollectionEvent = Omit<
  CollectionEventAttributes,
  'id' | 'created_at'
>

export type CollectionEventWithTotalCount = CollectionEventAttributes & {
  total_count: number
}

/** An error the sweep re-sends: the validator said so, or the request never reached it (`publish_failed`). */
export function isSweepResendableError(
  event: Pick<CollectionEventAttributes, 'type' | 'payload'>
): boolean {
  return (
    event.type === CollectionEventType.REVIEW_AUTOMATED_ERROR &&
    (event.payload.retryable === true ||
      event.payload.reason === 'publish_failed')
  )
}
