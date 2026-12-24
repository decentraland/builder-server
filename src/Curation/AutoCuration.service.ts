import { v4 as uuid } from 'uuid'
import { createConsoleLogComponent } from '@well-known-components/logger'
import { env, utils } from 'decentraland-commons'
import { isFeatureFlagEnabled } from '../utils/features'
import { isTPCollection } from '../utils/urn'
import { getStartOfTodayUTC } from '../utils/dates'
import { Collection } from '../Collection/Collection.model'
import { CollectionAttributes } from '../Collection/Collection.types'
import { Item } from '../Item/Item.model'
import { ItemAttributes } from '../Item/Item.types'
import { sanitizeItemContents } from '../Item/sanitize'
import {
  buildEntityMetadata,
  calculateItemContentHash,
  getHashedContents,
} from '../Item/hashes'
import { collectionAPI } from '../ethereum/api/collection'
import { generatePaginatedResponse, getOffset } from '../Pagination/utils'
import {
  CollectionCuration,
  CollectionCurationAttributes,
} from './CollectionCuration'
import {
  APPROVAL_FAILED_REASON,
  CollectionEvent,
  CollectionEventActor,
  CollectionEventAttributes,
  CollectionEventType,
  CURATOR_ONLY_EVENT_TYPES,
  HUMAN_DECISION_EVENT_TYPES,
  isSweepResendableError,
  JUDGED_VERDICT_EVENT_TYPES,
  REVIEW_STAGE_EVENT_TYPES,
  PUBLISH_FAILED_REASON,
  SWEEP_EXHAUSTED_REASON,
  TOO_LARGE_REASON,
  UNSUPPORTED_ITEMS_REASON,
} from './CollectionEvent'
import { CurationStatus } from './Curation.types'
import { curationNotifications } from './notifications'
import {
  requestValidation as publishValidationRequest,
  ValidationTooLargeError,
} from './validationQueue'
import { escapeSlackText, toOneLine } from './slack'
import {
  getValidationThread,
  notifyCurationSlack,
  syncCurationThread,
} from './slackThreads'
import { withCollectionLock } from './collectionLock'
import {
  AutoApprovalService,
  UNSIGNED_PASS_REASON,
} from './AutoApproval.service'
import {
  AUTO_CURATION_FEATURE_FLAG,
  AUTO_CURATION_REVIEW_FLOW_FEATURE_FLAG,
  MAX_VALIDATION_ITEMS,
  CollectionEventsPage,
  MAX_VALIDATION_ATTEMPTS_PER_DAY,
  UNSUPPORTED_VALIDATION_REASON,
  ValidationManifest,
  ValidationManifestItem,
  ValidationResult,
  ValidationTrigger,
  VALIDATOR_REVIEWER,
} from './AutoCuration.types'
import {
  AppealAlreadyOpenError,
  CommentItemNotInCollectionError,
  ReviewClosedError,
  CurationNotRejectedError,
  CurationRejectedByCuratorError,
  NothingToRevalidateError,
  NothingToValidateError,
  NotStandardCollectionError,
  TooLargeToValidateError,
  ValidationInProgressError,
  ValidationLimitReachedError,
} from './AutoCuration.errors'

export { AUTO_CURATION_FEATURE_FLAG, AUTO_CURATION_REVIEW_FLOW_FEATURE_FLAG }
// A job may hold a collection for up to 55 minutes and SQS redelivers it after 30, so a start is lost only well after that.
export const STALE_VALIDATION_MS = 2 * 60 * 60 * 1000
export const SWEEP_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000
// Each re-send renders the whole collection again.
export const MAX_SWEEP_RESENDS = 3

const DAY_MS = 24 * 60 * 60 * 1000
// Runs the server starts on its own: they are not held against the creator's daily limit.
const UNCOUNTED_TRIGGERS: ValidationTrigger[] = ['sweep', 'edit']
const MAX_LOGGED_ERROR_LENGTH = 1000
const VERDICT_EVENT_TYPE_BY_VERDICT: Record<
  ValidationResult['verdict'],
  CollectionEventType
> = {
  passed: CollectionEventType.REVIEW_AUTOMATED_PASSED,
  rejected: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
  error: CollectionEventType.REVIEW_AUTOMATED_ERROR,
}

const CURATOR_DECIDES_NOTICE =
  'A curator rejected it before, so a curator decides.'

const READY_FOR_CURATOR_NOTICE = 'It is ready for a curator approval.'
const APPROVING_NOTICE = 'It is being approved automatically.'

const logger = createConsoleLogComponent().getLogger('AutoCuration')
let warnedMissingTopic = false

/** A line for the curators' channel, posted in the collection's review thread. */
type CurationNotice = { collectionId: string; text: string }

/** The content hash the chain has for each of a collection's items, by blockchain item id. */
type OnChainHashes = Map<string, string>

/** A run whose start is recorded; its request is sent to the validator once the collection lock is released. */
type StartedValidation = {
  event: CollectionEventAttributes
  collection: CollectionAttributes
  manifest: ValidationManifest
  /** Set when there are more items than one request carries: nothing was hashed and the send hands it off. */
  tooManyItems?: number
}

/** What a creator's request sends to the validator: every item that would go live, or none when nothing changed. */
export type SubmittedChanges = {
  collection: CollectionAttributes
  items: ItemAttributes[]
  /** The ones that changed since they were last judged. */
  editedItemIds: string[]
  previousStatus?: CurationStatus
  latestStartId?: string
  /** Past the owner's daily limit the changes go to a curator without an automated review. */
  limitReached?: boolean
}

export const LIMIT_REACHED_REASON = 'limit_reached'

/** Counts the automated reviews a creator used: every start that is not a sweep re-send, an edit run or a request that was never sent. */
export function countValidationAttempts(
  events: CollectionEventAttributes[]
): number {
  // A start whose request never reached the topic did not run; it is not held against the creator.
  const unsentValidationIds = new Set(
    events
      .filter(
        (event) =>
          event.type === CollectionEventType.REVIEW_AUTOMATED_ERROR &&
          event.payload.reason === PUBLISH_FAILED_REASON
      )
      .map((event) => event.payload.validationId)
  )
  let attempts = 0
  for (const event of events) {
    if (
      event.type === CollectionEventType.REVIEW_AUTOMATED_STARTED &&
      !UNCOUNTED_TRIGGERS.includes(
        event.payload.trigger as ValidationTrigger
      ) &&
      !unsentValidationIds.has(event.payload.validationId)
    ) {
      attempts++
    }
  }
  return attempts
}

/**
 * What a creator must not read: the id a validator result is matched by, its attestation, what its AI doubted, the
 * committee's reason to approve it (`needsCurator`) and the raw failures. `curatorReasons` is theirs to read.
 */
export function redactCollectionEvent(
  event: CollectionEventAttributes
): CollectionEventAttributes {
  const hiddenKeys = [
    'validationId',
    'attestation',
    'doubtedContentHash',
    'detail',
  ]
  // Creators never get these events; the reason is dropped too in case one reaches them.
  if (CURATOR_ONLY_EVENT_TYPES.includes(event.type)) {
    hiddenKeys.push('reason')
  }
  const payload = utils.omit<Record<string, unknown>>(event.payload, hiddenKeys)
  if (Array.isArray(payload.items)) {
    payload.items = payload.items.map((item) =>
      item && typeof item === 'object'
        ? utils.omit(item, ['error', 'needsCurator'])
        : item
    )
  }
  return { ...event, payload }
}

export class AutoCurationService {
  constructor(private approvals = new AutoApprovalService()) {}

  /** The flag, as long as there is a topic to publish on: without one every trigger would only alert curators. */
  async isEnabled(): Promise<boolean> {
    if (!(await isFeatureFlagEnabled(AUTO_CURATION_FEATURE_FLAG))) {
      return false
    }
    if (!env.get('AWS_SNS_ARN', '')) {
      if (!warnedMissingTopic) {
        warnedMissingTopic = true
        logger.warn(
          'The auto curation flag is on but AWS_SNS_ARN is not set: no validation will be requested'
        )
      }
      return false
    }
    return true
  }

  /**
   * Whether the review flow is on, on top of the validator: the timeline, the creator routes and verdicts that
   * decide. Without it the validator still runs in the background and only the curators' channel hears of it.
   */
  async isReviewFlowEnabled(): Promise<boolean> {
    if (!(await this.isEnabled())) {
      return false
    }
    return isFeatureFlagEnabled(AUTO_CURATION_REVIEW_FLOW_FEATURE_FLAG)
  }

  /** The oldest start the curator queues still count as running, or undefined while the review flow is off. */
  async getAutoReviewingSince(): Promise<Date | undefined> {
    return (await this.isReviewFlowEnabled())
      ? new Date(Date.now() - SWEEP_LOOKBACK_MS)
      : undefined
  }

  /**
   * Publish hook: every item of a standard collection on its first publication. The items are read again
   * because the publication just stored their blockchain ids, which their URNs need. The review request itself
   * is opened by the client. Never throws: the publication already happened.
   */
  async onStandardCollectionPublished(
    collection: CollectionAttributes,
    ethAddress: string
  ): Promise<void> {
    try {
      if (isTPCollection(collection) || !(await this.isEnabled())) {
        return
      }
      if (!(await this.isReviewFlowEnabled())) {
        this.validateInBackground(collection, 'publish')
        return
      }
      const started = await withCollectionLock(collection.id, () =>
        this.doOnStandardCollectionPublished(collection, ethAddress)
      )
      this.sendInBackground(started)
    } catch (error) {
      logger.error(
        `Error starting the auto curation of collection ${collection.id}: ${
          (error as Error).message
        }`
      )
    }
  }

  /** Publish hook for Third Party collections: their items are curated by hand. Never throws. */
  async onThirdPartyCollectionPublished(
    collection: CollectionAttributes
  ): Promise<void> {
    try {
      if (!(await this.isReviewFlowEnabled())) {
        return
      }
      // Third Party items are published in batches; the hand-off is recorded once per collection.
      const handedOff = await CollectionEvent.findLatestByCollectionIdAndType(
        collection.id,
        CollectionEventType.REVIEW_HUMAN_REQUIRED
      )
      if (handedOff?.payload.reason === 'third_party') {
        return
      }
      await CollectionEvent.record({
        collection_id: collection.id,
        type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
        actor: CollectionEventActor.SYSTEM,
        actor_address: null,
        payload: { reason: 'third_party' },
      })
    } catch (error) {
      logger.error(
        `Error recording the human review request of collection ${
          collection.id
        }: ${(error as Error).message}`
      )
    }
  }

  /**
   * Reads what a creator's request would send to the validator, refusing it while a run is in flight, before the
   * request is stored. Null when the review flow is off or the collection has nothing a validator could judge.
   */
  async prepareChanges(
    collectionId: string,
    previousStatus: CurationStatus | undefined
  ): Promise<SubmittedChanges | null> {
    if (!(await this.isReviewFlowEnabled())) {
      return null
    }
    const collection = await Collection.findOne<CollectionAttributes>(
      collectionId
    )
    if (
      !collection ||
      isTPCollection(collection) ||
      !collection.contract_address
    ) {
      return null
    }
    const { items, editedItemIds } = await this.findItemsToSubmit(collection)
    if (items.length > 0) {
      if (await this.isValidationInProgress(collectionId)) {
        throw new ValidationInProgressError(collectionId)
      }
    }
    // Soft for changes: checked outside the owner lock, so submissions racing on several collections can overshoot.
    const limitReached =
      items.length > 0 &&
      !!(await this.getDailyLimitRetryAt(collection.eth_address))
    const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
      collectionId,
      CollectionEventType.REVIEW_AUTOMATED_STARTED
    )
    return {
      collection,
      items,
      editedItemIds,
      previousStatus,
      latestStartId: latestStart?.id,
      limitReached,
    }
  }

  /**
   * Records the review start of a stored request before the creator gets an answer, so the timeline already shows
   * it. A request after a rejection that changes nothing is an appeal: the validator would repeat its verdict.
   * Never throws: the request is already stored.
   */
  async onChangesSubmitted(
    changes: SubmittedChanges,
    ethAddress: string,
    note = ''
  ): Promise<void> {
    const { collection, items, editedItemIds, previousStatus } = changes
    try {
      if (items.length === 0) {
        if (previousStatus === CurationStatus.REJECTED) {
          await CollectionEvent.record({
            collection_id: collection.id,
            type: CollectionEventType.REVIEW_APPEAL_REQUESTED,
            actor: CollectionEventActor.CREATOR,
            actor_address: ethAddress.toLowerCase(),
            payload: { note },
          })
        }
        return
      }
      const started = await withCollectionLock(collection.id, async () => {
        // The checks ran before the request was stored: a concurrent request may have started a run since.
        if (await this.wasOvertaken(changes)) {
          logger.warn(
            `Not validating the changes of collection ${collection.id} again: another request started a run or an approval meanwhile`
          )
          return undefined
        }
        await CollectionEvent.record({
          collection_id: collection.id,
          type: CollectionEventType.CHANGES_SUBMITTED,
          actor: CollectionEventActor.CREATOR,
          actor_address: ethAddress.toLowerCase(),
          payload: {
            itemIds: editedItemIds,
            ...(note ? { note } : {}),
          },
        })
        if (changes.limitReached) {
          await CollectionEvent.record({
            collection_id: collection.id,
            type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
            actor: CollectionEventActor.SYSTEM,
            actor_address: null,
            payload: { reason: LIMIT_REACHED_REASON },
          })
          return undefined
        }
        return this.recordStart(collection, items, 'changes')
      })
      this.sendInBackground(started)
    } catch (error) {
      logger.error(
        `Error requesting the validation of the changes of collection ${
          collection.id
        }: ${(error as Error).message}`
      )
    }
  }

  /**
   * Changes hook while the review flow is off: the items whose content differs from what is on chain go to the
   * validator, and nothing is stored. Never throws, and answers before the request is sent.
   */
  async onChangesSubmittedInBackground(collectionId: string): Promise<void> {
    try {
      if (!(await this.isEnabled()) || (await this.isReviewFlowEnabled())) {
        return
      }
      const collection = await Collection.findOne<CollectionAttributes>(
        collectionId
      )
      if (
        !collection ||
        isTPCollection(collection) ||
        !collection.contract_address
      ) {
        return
      }
      this.validateInBackground(collection, 'changes')
    } catch (error) {
      logger.error(
        `Error requesting the validation of the changes of collection ${collectionId}: ${
          (error as Error).message
        }`
      )
    }
  }

  async requestValidation(
    collectionId: string,
    ethAddress: string
  ): Promise<CollectionEventAttributes> {
    const collection = await this.getStandardCollection(collectionId)
    const onChainHashes = await this.findOnChainHashes(collection)
    const started = await withCollectionLock(collectionId, () =>
      this.doRequestValidation(collection, ethAddress, onChainHashes)
    )
    await this.sendValidation(started)
    // The caller is a creator: the id is what a validator result is matched by.
    return redactCollectionEvent(started.event)
  }

  async appeal(
    collectionId: string,
    ethAddress: string,
    note: string
  ): Promise<CollectionCurationAttributes> {
    const { curation, notices } = await withCollectionLock(collectionId, () =>
      this.doAppeal(collectionId, ethAddress, note)
    )
    await sendNotices(notices)
    return curation
  }

  /**
   * Adds a message to the timeline, while a review is open or was sent back: an approval ends the conversation.
   * It takes no lock: a comment is not part of any review decision.
   */
  async comment(
    collectionId: string,
    ethAddress: string,
    isCurator: boolean,
    message: string,
    itemId?: string
  ): Promise<CollectionEventAttributes> {
    const latestCuration = await CollectionCuration.findLatestByCollectionId(
      collectionId
    )
    if (!latestCuration || latestCuration.status === CurationStatus.APPROVED) {
      throw new ReviewClosedError(collectionId)
    }
    if (itemId) {
      const item = await Item.findOne<ItemAttributes>(itemId)
      if (item?.collection_id !== collectionId) {
        throw new CommentItemNotInCollectionError(collectionId, itemId)
      }
    }
    const event = await CollectionEvent.record({
      collection_id: collectionId,
      type: CollectionEventType.REVIEW_COMMENT,
      actor: isCurator
        ? CollectionEventActor.CURATOR
        : CollectionEventActor.CREATOR,
      actor_address: ethAddress.toLowerCase(),
      payload: { message, ...(itemId ? { itemId } : {}) },
    })
    return isCurator ? event : redactCollectionEvent(event)
  }

  async handleValidationResult(
    collectionId: string,
    result: ValidationResult
  ): Promise<void> {
    const items = result.items
      .map((item) => `${item.itemId}=${item.passed ?? 'undecided'}`)
      .join(' ')
    logger.info(
      `Validation ${result.validationId} of collection ${collectionId} ended ${result.verdict} (rules ${result.rulesVersion}): ${items}`
    )
    // Background reviews record no start, so with the review flow off their verdicts end at the log line.
    if (!(await this.isReviewFlowEnabled())) {
      const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
        collectionId,
        CollectionEventType.REVIEW_AUTOMATED_STARTED
      )
      if (latestStart?.payload.validationId !== result.validationId) {
        return
      }
    }
    const notices = await withCollectionLock(collectionId, () =>
      this.doHandleValidationResult(collectionId, result)
    )
    if (result.verdict === 'passed') {
      await this.requestApproval(collectionId, result, notices)
    }
    await sendNotices(notices)
    // A rejection that acts has no notice of its own (the validator's run summary says it in the thread); a notice
    // syncs by itself.
    if (!notices.some((notice) => notice.collectionId === collectionId)) {
      void syncCurationThread(collectionId)
    }
  }

  /** Asks for the approval of a pass that can do without a curator, and says in its notice what comes next. */
  private async requestApproval(
    collectionId: string,
    result: ValidationResult,
    notices: CurationNotice[]
  ): Promise<void> {
    const approval = await this.approvals.request(
      collectionId,
      result.validationId
    )
    const notice = notices.find(
      (notice) => notice.collectionId === collectionId
    )
    if (!approval || !notice) {
      return
    }
    if (approval.requested) {
      notice.text = notice.text.replace(
        READY_FOR_CURATOR_NOTICE,
        APPROVING_NOTICE
      )
      return
    }
    const reason =
      (approval.reason === UNSIGNED_PASS_REASON &&
        (await describeNeedsCurator(result))) ||
      approval.reason
    notice.text = `${notice.text} It is not approved automatically: ${reason}.`
  }

  async getEvents(
    collectionId: string,
    page: number,
    limit: number,
    canSeeValidationIds: boolean
  ): Promise<CollectionEventsPage<CollectionEventAttributes>> {
    const [rows, collection] = await Promise.all([
      CollectionEvent.findPageByCollectionId(
        collectionId,
        limit,
        getOffset(page, limit),
        canSeeValidationIds ? [] : CURATOR_ONLY_EVENT_TYPES
      ),
      Collection.findOne<CollectionAttributes>(collectionId),
    ])
    const total = Number(rows[0]?.total_count ?? 0)
    const results = rows.map((row) => {
      const event = utils.omit<CollectionEventAttributes>(row, ['total_count'])
      return canSeeValidationIds ? event : redactCollectionEvent(event)
    })

    return {
      ...generatePaginatedResponse(results, total, limit, page),
      // Third Party collections never run automated reviews. Managers see it too: their requests use it.
      reviewsUsedToday:
        collection && !isTPCollection(collection)
          ? await this.countReviewsUsedToday(collection.eth_address)
          : 0,
    }
  }

  /** Re-sends validations that ended in a retryable error, or whose start is older than the stale threshold and got no verdict. */
  async sweepStaleValidations(): Promise<void> {
    if (!(await this.isReviewFlowEnabled())) {
      return
    }

    const staleStarts = await CollectionEvent.findStaleAutomatedStarted(
      new Date(Date.now() - STALE_VALIDATION_MS),
      new Date(Date.now() - SWEEP_LOOKBACK_MS)
    )

    for (const staleStart of staleStarts) {
      try {
        const collection = await Collection.findOne<CollectionAttributes>(
          staleStart.collection_id
        )
        if (!collection || isTPCollection(collection)) {
          continue
        }

        const onChainHashes = await this.findOnChainHashes(collection)
        let giveUpNotice: string | undefined
        const started = await withCollectionLock(collection.id, async () => {
          // A creator retry may have started a newer validation since the query ran.
          const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
            collection.id,
            CollectionEventType.REVIEW_AUTOMATED_STARTED
          )
          if (latestStart?.id !== staleStart.id) {
            return undefined
          }
          // A verdict or a curator's decision may have landed since the query ran.
          const verdict = await CollectionEvent.findVerdictByValidationId(
            collection.id,
            staleStart.payload.validationId as string
          )
          if (
            (verdict && !isSweepResendableError(verdict)) ||
            (await this.hasHumanDecisionSince(
              collection.id,
              new Date(staleStart.created_at)
            ))
          ) {
            return undefined
          }

          const sweepStarts = await CollectionEvent.countSweepStartsSinceManualStart(
            collection.id
          )
          if (sweepStarts >= MAX_SWEEP_RESENDS) {
            giveUpNotice = await this.giveUpValidation(collection, staleStart)
            return undefined
          }

          // Nobody waits for this run, so it is left to a sweep that can tell which items changed.
          if (!onChainHashes) {
            return undefined
          }
          const items = await this.findItemsToRevalidate(
            collection,
            onChainHashes,
            staleStart
          )
          return this.recordStart(collection, items, 'sweep')
        })
        await this.sendValidation(started)
        if (giveUpNotice) {
          await notifyCurationSlack(collection.id, giveUpNotice)
        }
      } catch (error) {
        logger.error(
          `Error re-sending the validation of collection ${
            staleStart.collection_id
          }: ${(error as Error).message}`
        )
      }
    }
  }

  /**
   * Re-runs the automated review of the collections under review whose items changed since the validator judged
   * them, so curators never decide on a verdict about other files. Runs from the sweep, which spaces the runs out.
   */
  async revalidateEditedCollections(): Promise<void> {
    if (!(await this.isReviewFlowEnabled())) {
      return
    }

    for (const collection of await Collection.findPendingWithEditedItems()) {
      try {
        const onChainHashes = await this.fetchOnChainHashes(collection)
        const started = await withCollectionLock(collection.id, () =>
          this.doRevalidateEdited(collection, onChainHashes)
        )
        await this.sendValidation(started)
      } catch (error) {
        logger.error(
          `Error validating the edited items of collection ${collection.id}: ${
            (error as Error).message
          }`
        )
      }
    }
  }

  async buildManifest(
    validationId: string,
    collection: CollectionAttributes,
    items: ItemAttributes[]
  ): Promise<ValidationManifest> {
    const manifestItems: ValidationManifestItem[] = []

    for (const item of items) {
      const cleanItem = sanitizeItemContents(item)

      manifestItems.push({
        itemId: item.id,
        contentHash: await this.getContentHash(item, collection),
        metadata: buildEntityMetadata(cleanItem, collection),
        contents: getHashedContents(cleanItem),
      })
    }

    return {
      validationId,
      collectionId: collection.id,
      collectionName: collection.name,
      items: manifestItems,
    }
  }

  private async doOnStandardCollectionPublished(
    collection: CollectionAttributes,
    ethAddress: string
  ): Promise<StartedValidation | undefined> {
    // /publish keeps answering once the collection is on chain; a start means the review already began. A
    // publication recorded without one (the start failed) is resumed.
    const anyStart = await CollectionEvent.findLatestByCollectionIdAndType(
      collection.id,
      CollectionEventType.REVIEW_AUTOMATED_STARTED
    )
    if (anyStart) {
      return undefined
    }
    const published = await CollectionEvent.findLatestByCollectionIdAndType(
      collection.id,
      CollectionEventType.COLLECTION_PUBLISHED
    )
    if (!published) {
      await CollectionEvent.record({
        collection_id: collection.id,
        type: CollectionEventType.COLLECTION_PUBLISHED,
        actor: CollectionEventActor.CREATOR,
        actor_address: ethAddress.toLowerCase(),
        payload: {},
      })
    }

    const items = await Item.findOrderedByCollectionId(collection.id)
    return this.recordStart(collection, items, 'publish')
  }

  private async doRevalidateEdited(
    collection: CollectionAttributes,
    onChainHashes: OnChainHashes
  ): Promise<StartedValidation | undefined> {
    if (isTPCollection(collection)) {
      return undefined
    }
    // A rejection, by the validator or a curator, is answered by the creator's retry or appeal, not by a save.
    const latestCuration = await CollectionCuration.findLatestByCollectionId(
      collection.id
    )
    if (latestCuration?.status !== CurationStatus.PENDING) {
      return undefined
    }
    // Only a verdict that is still where the review stands is refreshed (on a pending request, a rejection is an
    // informational one): a run in flight already flags what changed under it, errors and hand-offs belong to the
    // sweep or a curator, and a later decision to the curators.
    const latestStage = await CollectionEvent.findLatestByCollectionIdAndTypes(
      collection.id,
      REVIEW_STAGE_EVENT_TYPES
    )
    // An appeal skipped the validator. After a curator's rejection a run only informs them; after the validator's own
    // it could reject the collection again before a curator looks.
    const isAppealToCurator =
      latestStage?.type === CollectionEventType.REVIEW_APPEAL_REQUESTED &&
      (await this.wasRejectedByCurator(collection.id))
    // Its verdict was a pass, and the edit may be what stopped the approval.
    const isFailedApproval =
      latestStage?.type === CollectionEventType.REVIEW_HUMAN_REQUIRED &&
      latestStage.payload.reason === APPROVAL_FAILED_REASON
    if (
      !latestStage ||
      (!JUDGED_VERDICT_EVENT_TYPES.includes(latestStage.type) &&
        !isAppealToCurator &&
        !isFailedApproval)
    ) {
      return undefined
    }
    // Edit runs are not held against the creator, but are bounded like their requests.
    const todaysEditRuns = (
      await CollectionEvent.findByCollectionIdSince(
        collection.id,
        getStartOfTodayUTC()
      )
    ).filter(
      (event) =>
        event.type === CollectionEventType.REVIEW_AUTOMATED_STARTED &&
        event.payload.trigger === 'edit'
    )
    if (todaysEditRuns.length >= MAX_VALIDATION_ATTEMPTS_PER_DAY) {
      return undefined
    }

    const judgedHashes = await CollectionEvent.findJudgedHashesByCollectionId(
      collection.id
    )
    const editedItems: ItemAttributes[] = []
    for (const item of await Item.findOrderedByCollectionId(collection.id)) {
      // The hash is only stored by a save after the publication, also one that changed nothing. An item no run judged
      // is compared with the chain: it was left out of the runs for being as the chain has it.
      if (
        item.blockchain_item_id !== null &&
        item.local_content_hash &&
        (judgedHashes[item.id] ??
          onChainHashes.get(item.blockchain_item_id)) !==
          item.local_content_hash
      ) {
        editedItems.push(item)
      }
    }
    if (editedItems.length === 0) {
      return undefined
    }
    const items = await this.withChangedItems(
      collection,
      editedItems,
      onChainHashes
    )
    return this.recordStart(collection, items, 'edit')
  }

  private async doRequestValidation(
    collection: CollectionAttributes,
    ethAddress: string,
    onChainHashes: OnChainHashes | undefined
  ): Promise<StartedValidation> {
    const collectionId = collection.id
    const latestCuration = await CollectionCuration.findLatestByCollectionId(
      collectionId
    )
    // Approved content changes go through a review request, which validates them.
    if (latestCuration?.status === CurationStatus.APPROVED) {
      throw new NothingToValidateError(collectionId)
    }

    // A validator rejection is reopened by the retry; a curator's stands until the creator submits changes or
    // appeals, whatever the last run's outcome. With no request at all (a legacy publish) the collection already
    // reads as under review.
    if (
      latestCuration?.status === CurationStatus.REJECTED &&
      latestCuration.reviewed_by !== VALIDATOR_REVIEWER
    ) {
      throw new CurationRejectedByCuratorError(collectionId)
    }

    if (await this.isValidationInProgress(collectionId)) {
      throw new ValidationInProgressError(collectionId)
    }

    // The limit is the owner's, so retries on their other collections must not pass the same count at once.
    const started = await withCollectionLock(
      `review-limit:${collection.eth_address.toLowerCase()}`,
      async () => {
        const retryAt = await this.getDailyLimitRetryAt(collection.eth_address)
        if (retryAt) {
          throw new ValidationLimitReachedError(collectionId, retryAt)
        }
        const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
          collectionId,
          CollectionEventType.REVIEW_AUTOMATED_STARTED
        )
        const itemsToValidate = await this.findItemsToRetry(
          collection,
          onChainHashes,
          latestStart
        )
        if (!itemsToValidate) {
          throw new NothingToRevalidateError(collectionId)
        }
        // The start goes first: a reopened request with no run behind it would never be recovered by the sweep.
        return this.recordStart(
          collection,
          itemsToValidate,
          'retry',
          ethAddress
        )
      }
    )
    if (latestCuration?.status === CurationStatus.REJECTED) {
      await this.createPendingCuration(collectionId)
    }
    return started
  }

  private async doAppeal(
    collectionId: string,
    ethAddress: string,
    note: string
  ): Promise<{
    curation: CollectionCurationAttributes
    notices: CurationNotice[]
  }> {
    const latestEvent = await CollectionEvent.findLatestByCollectionId(
      collectionId
    )
    const latestCuration = await CollectionCuration.findLatestByCollectionId(
      collectionId
    )
    const appealRecorded =
      latestEvent?.type === CollectionEventType.REVIEW_APPEAL_REQUESTED
    if (appealRecorded && latestCuration?.status === CurationStatus.PENDING) {
      throw new AppealAlreadyOpenError(collectionId)
    }
    if (!latestCuration || latestCuration.status !== CurationStatus.REJECTED) {
      throw new CurationNotRejectedError(collectionId)
    }

    // The appeal is recorded before the request, so a retry after a failed insert only opens the request.
    const trimmedNote = note.trim()
    if (!appealRecorded) {
      await CollectionEvent.record({
        collection_id: collectionId,
        type: CollectionEventType.REVIEW_APPEAL_REQUESTED,
        actor: CollectionEventActor.CREATOR,
        actor_address: ethAddress.toLowerCase(),
        payload: { note: trimmedNote },
      })
    }
    const curation = await this.createPendingCuration(collectionId)

    const collection = await Collection.findOne<CollectionAttributes>(
      collectionId
    )
    // The note is quoted on one line so a creator cannot forge a message of its own in the channel.
    const quotedNote = trimmedNote
      ? `\n> ${escapeSlackText(toOneLine(trimmedNote))}`
      : ''
    const notice = `Human review requested for collection ${describeCollection(
      collection,
      collectionId
    )}.${quotedNote}`

    return { curation, notices: [{ collectionId, text: notice }] }
  }

  /** Applies a validator callback. Results for anything but the latest validation, or already recorded, are ignored. */
  private async doHandleValidationResult(
    collectionId: string,
    result: ValidationResult
  ): Promise<CurationNotice[]> {
    const notices: CurationNotice[] = []
    const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
      collectionId,
      CollectionEventType.REVIEW_AUTOMATED_STARTED
    )
    if (
      !latestStart ||
      latestStart.payload.validationId !== result.validationId
    ) {
      logger.warn(
        `Ignoring the validation result ${result.validationId} for collection ${collectionId}: it is not the latest validation`
      )
      return notices
    }
    const recorded = await CollectionEvent.findVerdictByValidationId(
      collectionId,
      result.validationId
    )
    // A request the server could not confirm sending, or one the sweep gave up on, may still get its verdict; after
    // a give-up only a final one, since nothing would re-send a retryable error.
    const replaceable =
      recorded?.payload.reason === PUBLISH_FAILED_REASON ||
      (recorded?.payload.reason === SWEEP_EXHAUSTED_REASON &&
        !(result.verdict === 'error' && result.retryable))
    if (recorded && !replaceable) {
      logger.warn(
        `Ignoring the validation result ${result.validationId} for collection ${collectionId}: it was already recorded`
      )
      return notices
    }

    // Creators never read these, so the log is where a developer finds them.
    for (const item of result.items) {
      if (item.error) {
        logger.warn(
          `Validation ${
            result.validationId
          } of collection ${collectionId} could not validate item ${
            item.itemId
          }: ${toOneLine(item.error).slice(0, MAX_LOGGED_ERROR_LENGTH)}`
        )
      }
    }

    // A curator may also have rejected it while it ran, and the creator asked for another review since.
    const informational =
      latestStart.payload.informational === true ||
      (await this.wasRejectedByCurator(collectionId))
    const verdictPayload = informational
      ? { ...result, informational: true }
      : result

    // With the review flow off the verdict only feeds the timeline: nothing is decided in the validator's name.
    if (!(await this.isReviewFlowEnabled())) {
      await CollectionEvent.recordOnce({
        collection_id: collectionId,
        actor: CollectionEventActor.VALIDATOR,
        actor_address: null,
        payload: verdictPayload,
        type: VERDICT_EVENT_TYPE_BY_VERDICT[result.verdict],
      })
      return notices
    }

    const collection = await Collection.findOne<CollectionAttributes>(
      collectionId
    )
    // A curator decided while it ran: their decision stands, the verdict is only kept for the timeline.
    const decidedByCurator = await this.hasHumanDecisionSince(
      collectionId,
      new Date(latestStart.created_at)
    )
    const staleItemIds = collection
      ? await this.findStaleItemIds(collection, result)
      : []
    const event = {
      collection_id: collectionId,
      actor: CollectionEventActor.VALIDATOR,
      actor_address: null,
      payload: staleItemIds.length
        ? { ...verdictPayload, staleItemIds }
        : verdictPayload,
    }
    const stale = staleItemIds.length
      ? ` ${staleItemIds.length} item(s) changed while it ran, so it needs a new review.`
      : ''

    switch (result.verdict) {
      case 'passed': {
        // A pass supersedes the validator's own rejection, also when the retry could not reopen the request.
        if (!decidedByCurator && !informational) {
          await this.reopenValidatorRejection(collectionId)
        }
        const recorded = await CollectionEvent.recordOnce({
          ...event,
          type: CollectionEventType.REVIEW_AUTOMATED_PASSED,
        })
        if (!recorded) {
          break
        }
        if (decidedByCurator) {
          break
        }
        notices.push({
          collectionId,
          text: stale
            ? `Automated review passed for collection ${describeCollection(
                collection,
                collectionId
              )}, but${stale}`
            : `Automated review passed for collection ${describeCollection(
                collection,
                collectionId
              )}. ${
                informational
                  ? CURATOR_DECIDES_NOTICE
                  : READY_FOR_CURATOR_NOTICE
              }`,
        })
        break
      }
      case 'rejected': {
        // The curation goes first and the event last: the event is what marks a redelivery as done.
        if (!decidedByCurator && !informational) {
          await this.rejectByValidator(collectionId)
        }
        const recorded = await CollectionEvent.recordOnce({
          ...event,
          type: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
        })
        if (!recorded || decidedByCurator || !informational) {
          break
        }
        notices.push({
          collectionId,
          text: `Automated review found problems in collection ${describeCollection(
            collection,
            collectionId
          )}. ${CURATOR_DECIDES_NOTICE}${stale}`,
        })
        break
      }
      case 'error': {
        if (result.reason === UNSUPPORTED_VALIDATION_REASON) {
          const unsupportedItems = result.items.filter(
            (item) => item.unsupported
          )
          const handedOff = await CollectionEvent.recordOnce({
            collection_id: collectionId,
            type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
            actor: CollectionEventActor.SYSTEM,
            actor_address: null,
            payload: {
              reason: UNSUPPORTED_ITEMS_REASON,
              validationId: result.validationId,
              rulesVersion: result.rulesVersion,
              // The whole result: the curator also reads what the validator found in the items it did judge.
              items: result.items,
            },
          })
          if (!handedOff) {
            break
          }
          notices.push({
            collectionId,
            text: `Collection ${describeCollection(
              collection,
              collectionId
            )} needs a curator review: the validator cannot check ${
              unsupportedItems.length
            } item(s) (${unsupportedItems
              .map((item) => item.itemId)
              .join(', ')}).`,
          })
          break
        }
        // Only an explicitly retryable error is left for the sweep; anything else would be re-sent forever.
        if (!result.retryable) {
          const handedOff = await CollectionEvent.recordOnce({
            collection_id: collectionId,
            type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
            actor: CollectionEventActor.SYSTEM,
            actor_address: null,
            payload: {
              reason: 'validator_error',
              validationId: result.validationId,
              rulesVersion: result.rulesVersion,
              items: result.items,
            },
          })
          if (!handedOff) {
            break
          }
          notices.push({
            collectionId,
            text: `Collection ${describeCollection(
              collection,
              collectionId
            )} needs a curator review: the validator could not validate it (validation ${
              result.validationId
            }).`,
          })
          break
        }
        const recorded = await CollectionEvent.recordOnce({
          ...event,
          type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
        })
        if (!recorded) {
          break
        }
        notices.push({
          collectionId,
          text: `Automated review failed for collection ${describeCollection(
            collection,
            collectionId
          )} (validation ${
            result.validationId
          }). It will be re-sent automatically.`,
        })
        break
      }
    }
    return notices
  }

  /**
   * A sweep re-send or an edit run does not count: the changes supersede it, and its verdict is no longer the latest.
   * The daily limit is not checked again: the request passed it and is already stored, and a run on another of the
   * owner's collections since would leave these changes without one.
   */
  private async wasOvertaken(changes: SubmittedChanges): Promise<boolean> {
    const collectionId = changes.collection.id
    // A pass that arrived meanwhile is being approved. The edit stops that approval, and the sweep validates it then.
    const stage = await CollectionEvent.findLatestByCollectionIdAndTypes(
      collectionId,
      REVIEW_STAGE_EVENT_TYPES
    )
    if (stage?.type === CollectionEventType.REVIEW_APPROVAL_REQUESTED) {
      return true
    }
    const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
      collectionId,
      CollectionEventType.REVIEW_AUTOMATED_STARTED
    )
    return (
      !!latestStart &&
      latestStart.id !== changes.latestStartId &&
      !UNCOUNTED_TRIGGERS.includes(
        latestStart.payload.trigger as ValidationTrigger
      )
    )
  }

  private async reopenValidatorRejection(collectionId: string): Promise<void> {
    const latestCuration = await CollectionCuration.findLatestByCollectionId(
      collectionId
    )
    if (
      latestCuration?.status === CurationStatus.REJECTED &&
      latestCuration.reviewed_by === VALIDATOR_REVIEWER
    ) {
      await this.createPendingCuration(collectionId)
    }
  }

  /**
   * The validator's rejection lands on the pending request. A collection with no request (published from the
   * legacy Builder, or the client never opened one) gets a rejected one; a request a curator already decided is
   * left alone, the event keeps the verdict.
   */
  private async rejectByValidator(collectionId: string): Promise<void> {
    const latestCuration = await CollectionCuration.findLatestByCollectionId(
      collectionId
    )
    if (!latestCuration) {
      await this.createCuration(collectionId, CurationStatus.REJECTED)
      return
    }
    if (latestCuration.status === CurationStatus.PENDING) {
      await CollectionCuration.update<CollectionCurationAttributes>(
        {
          status: CurationStatus.REJECTED,
          reviewed_by: VALIDATOR_REVIEWER,
          updated_at: new Date(),
        },
        { id: latestCuration.id, status: CurationStatus.PENDING }
      )
    }
  }

  /**
   * Whether the last curator decision is a rejection: the next one is a curator's too, and a run only informs it. An
   * appeal or a resubmission doesn't change it. Requests decided before the timeline existed only have their row.
   */
  private async wasRejectedByCurator(collectionId: string): Promise<boolean> {
    const [event, curation] = await Promise.all([
      CollectionEvent.findLatestByCollectionIdAndTypes(
        collectionId,
        HUMAN_DECISION_EVENT_TYPES
      ),
      CollectionCuration.findLatestDecidedByCurator(collectionId),
    ])
    return (
      event?.type === CollectionEventType.REVIEW_REJECTED ||
      curation?.status === CurationStatus.REJECTED
    )
  }

  /** Runs under the collection lock, so the rule a run starts with is the one its verdict is applied by. */
  private async recordStart(
    collection: CollectionAttributes,
    items: ItemAttributes[],
    trigger: ValidationTrigger,
    ethAddress: string | null = null
  ): Promise<StartedValidation> {
    const validationId = uuid()
    const informational = (await this.wasRejectedByCurator(collection.id))
      ? { informational: true }
      : {}
    // Hashing and building every item only to refuse the request for its size would slow the publish down.
    if (items.length > MAX_VALIDATION_ITEMS) {
      const event = await CollectionEvent.record({
        collection_id: collection.id,
        type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
        actor: CollectionEventActor.VALIDATOR,
        actor_address: ethAddress ? ethAddress.toLowerCase() : null,
        payload: {
          validationId,
          trigger,
          itemIds: items.map((item) => item.id),
          contentHashes: {},
          ...informational,
        },
      })
      return {
        event,
        collection,
        manifest: {
          validationId,
          collectionId: collection.id,
          collectionName: collection.name,
          items: [],
        },
        tooManyItems: items.length,
      }
    }
    const manifest = await this.buildManifest(validationId, collection, items)
    const contentHashes: Record<string, string> = {}
    for (const item of manifest.items) {
      contentHashes[item.itemId] = item.contentHash
    }
    const event = await CollectionEvent.record({
      collection_id: collection.id,
      type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
      actor: CollectionEventActor.VALIDATOR,
      actor_address: ethAddress ? ethAddress.toLowerCase() : null,
      payload: {
        validationId,
        trigger,
        itemIds: items.map((item) => item.id),
        contentHashes,
        ...informational,
      },
    })
    return { event, collection, manifest }
  }

  /**
   * The validator's run while the review flow is off: every item of a publication, or the ones that differ from
   * the chain on submitted changes. Nothing is recorded, so its result is ignored here and only reaches the
   * curators' channel; a request that cannot be sent is handed to them. Not awaited by its callers.
   */
  private validateInBackground(
    collection: CollectionAttributes,
    trigger: 'publish' | 'changes'
  ): void {
    const run = async () => {
      const validationId = uuid()
      try {
        const items =
          trigger === 'publish'
            ? await Item.findOrderedByCollectionId(collection.id)
            : await this.findChangedItems(
                collection,
                await this.findOnChainHashes(collection)
              )
        if (items.length === 0) {
          logger.info(
            `No changed items to validate in collection ${collection.id}`
          )
          return
        }
        await publishValidationRequest(
          await withSlackThread(
            await this.buildManifest(validationId, collection, items)
          )
        )
      } catch (error) {
        logger.error(
          `The validation ${validationId} (${trigger}) of collection ${
            collection.id
          } was not sent: ${(error as Error).message}`
        )
        await curationNotifications.validationNotRequested(
          collection.id,
          error instanceof ValidationTooLargeError
            ? `it is too large for the automated review (${error.itemCount} items, ${error.bytes} bytes)`
            : 'the automated review could not be requested'
        )
      }
    }
    run().catch((error) =>
      logger.error(
        `Error telling the curators about collection ${collection.id}: ${
          (error as Error).message
        }`
      )
    )
  }

  /** The start is recorded before the answer; the creator does not wait for the validator's queue. */
  private sendInBackground(started?: StartedValidation): void {
    this.sendValidation(started).catch((error) =>
      logger.error(`Error sending a validation: ${(error as Error).message}`)
    )
  }

  /** Runs outside the collection lock: the start is recorded, so a failure here is left to the sweep. */
  private async sendValidation(started?: StartedValidation): Promise<void> {
    if (!started) {
      return
    }
    try {
      await this.doSendValidation(started)
    } finally {
      // Not awaited: Slack must not slow the creator's request down.
      void syncCurationThread(started.collection.id)
    }
  }

  private async doSendValidation({
    collection,
    manifest,
    tooManyItems,
  }: StartedValidation): Promise<void> {
    if (tooManyItems !== undefined) {
      await this.handOffTooLarge(collection, manifest.validationId, {
        itemCount: tooManyItems,
      })
      return
    }
    try {
      await publishValidationRequest(await withSlackThread(manifest))
    } catch (error) {
      if (error instanceof ValidationTooLargeError) {
        await this.handOffTooLarge(collection, manifest.validationId, error)
        return
      }
      // A retryable error lets the next sweep re-send it and a creator retry it right away.
      logger.error(
        `Error sending the validation ${manifest.validationId} of collection ${
          collection.id
        }: ${(error as Error).message}`
      )
      // The send may have timed out after the message went out: a verdict that already arrived wins. Busy, the
      // failure is left unrecorded and the sweep re-sends the run that never got a verdict.
      try {
        await withCollectionLock(collection.id, async () => {
          if (
            await CollectionEvent.findVerdictByValidationId(
              collection.id,
              manifest.validationId
            )
          ) {
            return
          }
          await CollectionEvent.recordOnce({
            collection_id: collection.id,
            type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
            actor: CollectionEventActor.SYSTEM,
            actor_address: null,
            payload: {
              reason: PUBLISH_FAILED_REASON,
              validationId: manifest.validationId,
            },
          })
        })
      } catch (lockError) {
        logger.error(
          `Could not record the failed send of validation ${
            manifest.validationId
          } of collection ${collection.id}: ${(lockError as Error).message}`
        )
      }
    }
  }

  /** Records a request too large to publish as a final error; splitting it is left to a curator. */
  private async handOffTooLarge(
    collection: CollectionAttributes,
    validationId: string,
    { bytes, itemCount }: { bytes?: number; itemCount: number }
  ): Promise<void> {
    const size =
      bytes === undefined
        ? `${itemCount} items`
        : `${itemCount} items, ${bytes} bytes`
    logger.error(
      `The validation ${validationId} of collection ${collection.id} has ${size} and was not sent`
    )
    const recorded = await CollectionEvent.recordOnce({
      collection_id: collection.id,
      type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
      actor: CollectionEventActor.SYSTEM,
      actor_address: null,
      payload: { reason: TOO_LARGE_REASON, validationId, bytes, itemCount },
    })
    if (!recorded) {
      return
    }
    await curationNotifications.validationNotRequested(
      collection.id,
      `it is too large for the automated review (${size})`
    )
  }

  /** Stops the sweep for a collection: the error event keeps it out of the stale query until someone acts on it. */
  private async giveUpValidation(
    collection: CollectionAttributes,
    staleStart: CollectionEventAttributes
  ): Promise<string | undefined> {
    const validationId = staleStart.payload.validationId
    const recorded = await CollectionEvent.recordOnce({
      collection_id: collection.id,
      type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
      actor: CollectionEventActor.VALIDATOR,
      actor_address: null,
      payload: { reason: SWEEP_EXHAUSTED_REASON, validationId },
    })
    if (!recorded) {
      return undefined
    }
    return `Automated review of collection ${describeCollection(
      collection
    )} got no verdict after ${MAX_SWEEP_RESENDS} re-sends (validation ${validationId}). It needs a curator or a creator retry.`
  }

  /**
   * A validation is in progress while its latest start has no verdict, unless a curator decided the collection
   * after it: their decision ends the review, whatever the validator answers later.
   */
  private async isValidationInProgress(collectionId: string): Promise<boolean> {
    const stage = await CollectionEvent.findLatestByCollectionIdAndTypes(
      collectionId,
      REVIEW_STAGE_EVENT_TYPES
    )
    // The pass is being approved on-chain: what it approves must not change under it.
    if (stage?.type === CollectionEventType.REVIEW_APPROVAL_REQUESTED) {
      return true
    }
    const latestStart = await CollectionEvent.findLatestByCollectionIdAndType(
      collectionId,
      CollectionEventType.REVIEW_AUTOMATED_STARTED
    )
    // The sweep gives up on older runs, so they block the creator no longer than they hide from curators. A run the
    // server started on its own (an edit run or a re-send of one) is superseded by the creator's request.
    if (
      !latestStart ||
      UNCOUNTED_TRIGGERS.includes(
        latestStart.payload.trigger as ValidationTrigger
      ) ||
      new Date(latestStart.created_at).getTime() <
        Date.now() - SWEEP_LOOKBACK_MS
    ) {
      return false
    }
    const verdict = await CollectionEvent.findVerdictByValidationId(
      collectionId,
      latestStart.payload.validationId as string
    )
    if (verdict) {
      return false
    }
    return !(await this.hasHumanDecisionSince(
      collectionId,
      new Date(latestStart.created_at)
    ))
  }

  private async hasHumanDecisionSince(
    collectionId: string,
    since: Date
  ): Promise<boolean> {
    for (const type of HUMAN_DECISION_EVENT_TYPES) {
      const decision = await CollectionEvent.findLatestByCollectionIdAndType(
        collectionId,
        type
      )
      if (
        decision &&
        new Date(decision.created_at).getTime() > since.getTime()
      ) {
        return true
      }
    }
    return false
  }

  /** The automated reviews used today across every collection of the owner. */
  async countReviewsUsedToday(owner: string): Promise<number> {
    return countValidationAttempts(
      await CollectionEvent.findAttemptEventsByOwnerSince(
        owner,
        getStartOfTodayUTC()
      )
    )
  }

  /** Returns when the owner's collections may be validated again if the daily limit was reached, null otherwise. */
  private async getDailyLimitRetryAt(owner: string): Promise<Date | null> {
    return (await this.countReviewsUsedToday(owner)) >=
      MAX_VALIDATION_ATTEMPTS_PER_DAY
      ? new Date(getStartOfTodayUTC().getTime() + DAY_MS)
      : null
  }

  /** A re-run validates the items of the previous run and any other that would go live, or everything without one. */
  private async findItemsToRevalidate(
    collection: CollectionAttributes,
    onChainHashes: OnChainHashes | undefined,
    previousStart: CollectionEventAttributes
  ): Promise<ItemAttributes[]> {
    const itemIds = previousStart.payload.itemIds
    if (Array.isArray(itemIds) && itemIds.length > 0) {
      return this.withChangedItems(
        collection,
        await Item.findByIds(itemIds),
        onChainHashes
      )
    }
    return Item.findOrderedByCollectionId(collection.id)
  }

  /**
   * The items a creator retry validates, or null when it would repeat the last verdict: the same content always
   * gets the same result, so a retry needs a run without a verdict, or an item whose content changed since.
   */
  private async findItemsToRetry(
    collection: CollectionAttributes,
    onChainHashes: OnChainHashes | undefined,
    latestStart?: CollectionEventAttributes
  ): Promise<ItemAttributes[] | null> {
    if (!latestStart) {
      return Item.findOrderedByCollectionId(collection.id)
    }

    const verdict = await CollectionEvent.findVerdictByValidationId(
      collection.id,
      latestStart.payload.validationId as string
    )
    if (isRetryableVerdict(verdict)) {
      return this.findItemsToRevalidate(collection, onChainHashes, latestStart)
    }
    // The run was handed to a curator; retrying the same request would be refused for its size again.
    if (
      verdict?.type === CollectionEventType.REVIEW_AUTOMATED_ERROR &&
      verdict.payload.reason === TOO_LARGE_REASON
    ) {
      throw new TooLargeToValidateError(collection.id)
    }

    const previousHashes = await CollectionEvent.findJudgedHashesByCollectionId(
      collection.id
    )
    const changedItems: ItemAttributes[] = []
    for (const item of await Item.findOrderedByCollectionId(collection.id)) {
      const hash = await this.getContentHash(item, collection)
      if (previousHashes[item.id] !== hash) {
        changedItems.push({ ...item, local_content_hash: hash })
      }
    }
    if (changedItems.length === 0) {
      return null
    }

    const previousItems = await this.findItemsToRevalidate(
      collection,
      onChainHashes,
      latestStart
    )
    const changedIds = new Set(changedItems.map((item) => item.id))
    return [
      ...changedItems,
      ...previousItems.filter((item) => !changedIds.has(item.id)),
    ]
  }

  /**
   * Every item that differs from the chain, so a pass covers all that would go live, or none when each was already
   * judged as it is: they would get the same verdict.
   */
  private async findItemsToSubmit(
    collection: CollectionAttributes
  ): Promise<Pick<SubmittedChanges, 'items' | 'editedItemIds'>> {
    const items = await this.findChangedItems(
      collection,
      await this.findOnChainHashes(collection)
    )
    const judgedHashes = await CollectionEvent.findJudgedHashesByCollectionId(
      collection.id
    )
    const editedItemIds = items
      .filter((item) => judgedHashes[item.id] !== item.local_content_hash)
      .map((item) => item.id)
    return { items: editedItemIds.length > 0 ? items : [], editedItemIds }
  }

  /** Adds the items that differ from the chain to the given ones, so a pass covers all that would go live. */
  private async withChangedItems(
    collection: CollectionAttributes,
    items: ItemAttributes[],
    onChainHashes: OnChainHashes | undefined
  ): Promise<ItemAttributes[]> {
    const ids = new Set(items.map((item) => item.id))
    const changedItems = await this.findChangedItems(collection, onChainHashes)
    return [...items, ...changedItems.filter((item) => !ids.has(item.id))]
  }

  /**
   * The items whose content differs from the chain, with the hash the manifest will carry. Without the chain's
   * hashes, every item on chain.
   */
  private async findChangedItems(
    collection: CollectionAttributes,
    onChainHashes: OnChainHashes | undefined
  ): Promise<ItemAttributes[]> {
    const changedItems: ItemAttributes[] = []
    for (const item of await Item.findOrderedByCollectionId(collection.id)) {
      if (item.blockchain_item_id === null) {
        continue
      }
      const localHash = await this.getContentHash(item, collection)
      if (onChainHashes?.get(item.blockchain_item_id) !== localHash) {
        changedItems.push({ ...item, local_content_hash: localHash })
      }
    }
    return changedItems
  }

  private async fetchOnChainHashes(
    collection: CollectionAttributes
  ): Promise<OnChainHashes> {
    const remoteItems = await collectionAPI.fetchItemsByContractAddress(
      collection.contract_address!
    )
    // The graph client answers most failures with no items, and a published collection always has some.
    if (remoteItems.length === 0) {
      throw new Error('the graph returned no items')
    }
    return new Map(
      remoteItems.map((remoteItem) => [
        remoteItem.blockchainId,
        remoteItem.contentHash,
      ])
    )
  }

  /**
   * Undefined when the graph can't be read: a creator's request must not fail on it. Read before taking the collection lock,
   * which other requests wait for less than a graph query may take.
   */
  private async findOnChainHashes(
    collection: CollectionAttributes
  ): Promise<OnChainHashes | undefined> {
    try {
      return await this.fetchOnChainHashes(collection)
    } catch (error) {
      logger.warn(
        `Could not read the on-chain items of collection ${collection.id}: ${
          (error as Error).message
        }`
      )
      return undefined
    }
  }

  /** The items whose content changed between the request and the verdict: the validator judged something else. */
  private async findStaleItemIds(
    collection: CollectionAttributes,
    result: ValidationResult
  ): Promise<string[]> {
    if (result.verdict === 'error') {
      return []
    }
    const items = await Item.findByIds(result.items.map((item) => item.itemId))
    const currentHashes = new Map<string, string>()
    for (const item of items) {
      currentHashes.set(item.id, await this.getContentHash(item, collection))
    }
    return result.items
      .filter((item) => {
        const current = currentHashes.get(item.itemId)
        return current !== undefined && current !== item.contentHash
      })
      .map((item) => item.itemId)
  }

  /** The stored hash is only computed when an item is saved after its publication; otherwise it is hashed here. */
  private getContentHash(
    item: ItemAttributes,
    collection: CollectionAttributes
  ): Promise<string> {
    return item.local_content_hash
      ? Promise.resolve(item.local_content_hash)
      : calculateItemContentHash(item, collection)
  }

  private async getStandardCollection(
    collectionId: string
  ): Promise<CollectionAttributes> {
    const collection = await Collection.findOne<CollectionAttributes>(
      collectionId
    )
    if (!collection || isTPCollection(collection)) {
      throw new NotStandardCollectionError(collectionId)
    }
    return collection
  }

  private createPendingCuration(
    collectionId: string
  ): Promise<CollectionCurationAttributes> {
    return this.createCuration(collectionId, CurationStatus.PENDING)
  }

  private createCuration(
    collectionId: string,
    status: CurationStatus
  ): Promise<CollectionCurationAttributes> {
    const now = new Date()
    return CollectionCuration.create<CollectionCurationAttributes>({
      id: uuid(),
      collection_id: collectionId,
      status,
      assignee: null,
      reviewed_by:
        status === CurationStatus.REJECTED ? VALIDATOR_REVIEWER : null,
      rejection_reasons: null,
      rejection_message: null,
      created_at: now,
      updated_at: now,
    })
  }
}

async function sendNotices(notices: CurationNotice[]): Promise<void> {
  for (const { collectionId, text } of notices) {
    await notifyCurationSlack(collectionId, text)
  }
}

/** The validator job posts its run in the collection's review thread, when there is one. */
async function withSlackThread(
  manifest: ValidationManifest
): Promise<ValidationManifest> {
  const slack = await getValidationThread(manifest.collectionId)
  return slack ? { ...manifest, slack } : manifest
}

/** The first item the validator left to a curator, and why. */
async function describeNeedsCurator(
  result: ValidationResult
): Promise<string | undefined> {
  const flagged = result.items.find((item) => item.needsCurator)
  if (!flagged?.needsCurator) {
    return undefined
  }
  const item = await Item.findOne<ItemAttributes>(flagged.itemId).catch(
    () => undefined
  )
  // Both come from outside the server and could forge lines of their own in the channel.
  const name = escapeSlackText(toOneLine(item?.name ?? flagged.itemId))
  const reason = escapeSlackText(toOneLine(flagged.needsCurator.reason))
  return `${name}: ${reason}`
}

function describeCollection(
  collection: CollectionAttributes | undefined,
  collectionId = collection?.id ?? ''
): string {
  const creatorsUrl = env.get('CREATORS_URL', '')
  // Names may hold newlines, which would let a creator forge lines of their own in the channel.
  const name = collection
    ? `"${escapeSlackText(toOneLine(collection.name))}" `
    : ''
  return `${name}(${collectionId}) ${creatorsUrl}/collections/${collectionId}`
}

/** A run that ended without judging the content (a failure the sweep gave up on) is worth repeating as is. */
function isRetryableVerdict(verdict?: CollectionEventAttributes): boolean {
  return (
    verdict?.type === CollectionEventType.REVIEW_AUTOMATED_ERROR &&
    verdict.payload.reason !== TOO_LARGE_REASON
  )
}
