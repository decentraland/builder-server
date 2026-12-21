import { v4 as uuid } from 'uuid'
import { createConsoleLogComponent } from '@well-known-components/logger'
import { env } from 'decentraland-commons'
import { Collection } from '../Collection/Collection.model'
import { CollectionAttributes } from '../Collection/Collection.types'
import { Item } from '../Item/Item.model'
import { ItemAttributes, ItemType } from '../Item/Item.types'
import {
  buildEntityMetadata,
  calculateItemContentHash,
  getHashedContents,
} from '../Item/hashes'
import { sanitizeItemContents } from '../Item/sanitize'
import { isSmartWearable, VIDEO_PATH } from '../Item/utils'
import { collectionAPI } from '../ethereum/api/collection'
import { CollectionFragment, ItemFragment } from '../ethereum/api/fragments'
import { isFeatureFlagEnabled } from '../utils/features'
import { isTPCollection } from '../utils/urn'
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
  REVIEW_STAGE_EVENT_TYPES,
} from './CollectionEvent'
import { CurationStatus } from './Curation.types'
import {
  AUTO_CURATION_FEATURE_FLAG,
  AUTO_CURATION_REVIEW_FLOW_FEATURE_FLAG,
  MAX_VALIDATION_ITEMS,
  SWEEP_INTERVAL_MS,
  VALIDATOR_REVIEWER,
  VerdictAttestation,
} from './AutoCuration.types'
import {
  ApprovalNotConfirmedError,
  ApprovalNotFoundError,
  ApprovalStoppedError,
} from './AutoCuration.errors'
import {
  APPROVAL_LIMIT_WINDOW_MS,
  ApprovalPlan,
  ApprovalPlanItem,
  ApprovalResult,
  AUTOMATIC_APPROVAL_FEATURE_FLAG,
  MAX_APPROVAL_DETAIL_LENGTH,
  MAX_DAILY_APPROVALS,
  getMaxDailyApprovals,
} from './AutoApproval.types'
import {
  enqueueApproval,
  isApprovalQueueConfigured,
  wakeApprovalJob,
} from './approvalQueue'
import { withCollectionLock } from './collectionLock'
import { curationNotifications } from './notifications'
import { countWarnings } from './warnings'

// Approvals run one at a time, so the last of a full day's queue waits for hours.
export const APPROVAL_TIMEOUT_MS = 6 * 60 * 60 * 1000
// A job that died leaves its request in the queue, and nothing else would start another.
export const APPROVAL_WAKE_AFTER_MS = 20 * 60 * 1000
export { AUTOMATIC_APPROVAL_FEATURE_FLAG, MAX_DAILY_APPROVALS }
const APPROVAL_REQUEUE_EVERY_MS = 60 * 60 * 1000
const LATE_APPROVAL_WINDOW_MS = 24 * 60 * 60 * 1000

const IMAGE_PATH = 'image.png'
export const UNSIGNED_PASS_REASON = 'the validator did not sign its verdict'

const logger = createConsoleLogComponent().getLogger('AutoApproval')

type ChainState = { collection: CollectionFragment; items: ItemFragment[] }

type AttestedHashes = Map<string, string>

/** The items an approval would put live, or why a curator has to decide. */
type Evaluation =
  | { items: ItemAttributes[]; blocker?: undefined }
  | { items?: undefined; blocker: string }

export type ApprovalRequest =
  | { requested: true }
  | { requested: false; reason: string }

export function getApproverAddress(): string {
  return env.get('CURATION_APPROVER_ADDRESS', '').toLowerCase()
}

/** The job checks the signature; here the hashes only tell early what it would refuse. */
function readAttestedHashes(attestation: VerdictAttestation): AttestedHashes {
  const hashes: AttestedHashes = new Map()
  try {
    const { items } = JSON.parse(attestation.payload) as {
      items: { itemId: string; contentHash: string }[]
    }
    for (const { itemId, contentHash } of items) {
      hashes.set(itemId, contentHash)
    }
  } catch (error) {
    logger.warn(`Unreadable attestation: ${(error as Error).message}`)
  }
  return hashes
}

/** A smart wearable's video is not part of its hash, and an approval publishes the pending one. */
function hasPendingVideo(item: ItemAttributes): boolean {
  return (
    isSmartWearable(item) &&
    (item.video ?? null) !== (item.contents[VIDEO_PATH] ?? null)
  )
}

/** Approves on-chain the collections the validator passed, through a job that holds a Curators Committee wallet. */
export class AutoApprovalService {
  private wasOffLastSweep = false

  /** With the review flow off nothing is decided in the validator's name, so nothing is approved either. */
  async isEnabled(): Promise<boolean> {
    return (
      isApprovalQueueConfigured() &&
      !!getApproverAddress() &&
      (await isFeatureFlagEnabled(AUTO_CURATION_FEATURE_FLAG)) &&
      (await isFeatureFlagEnabled(AUTO_CURATION_REVIEW_FLOW_FEATURE_FLAG)) &&
      isFeatureFlagEnabled(AUTOMATIC_APPROVAL_FEATURE_FLAG)
    )
  }

  /**
   * Asks the job to approve a collection whose review stands at the given pass. Undefined when there is nothing to
   * decide: the feature is off, or the pass only informs, is outdated or no longer where the review stands.
   * Never throws: the verdict is recorded, and without an approval a curator decides.
   */
  async request(
    collectionId: string,
    validationId: string
  ): Promise<ApprovalRequest | undefined> {
    try {
      if (!(await this.isEnabled())) {
        return undefined
      }
      const stage = await this.findStage(collectionId)
      if (!isActionablePass(stage, validationId)) {
        return undefined
      }
      const collection = await Collection.findOne<CollectionAttributes>(
        collectionId
      )
      if (!collection || isTPCollection(collection)) {
        return undefined
      }
      const chain = await this.fetchChainState(collection)
      const outcome = await withCollectionLock(collectionId, () =>
        this.doRequest(collection, validationId, chain)
      )
      if (!outcome || 'reason' in outcome) {
        return outcome
      }
      if (!(await this.enqueue(outcome.event))) {
        const reason = 'it could not be queued'
        await this.fail(outcome.event, reason)
        return { requested: false, reason }
      }
      await this.wakeJob()
      return { requested: true }
    } catch (error) {
      logger.error(
        `Error requesting the approval of collection ${collectionId}: ${
          (error as Error).message
        }`
      )
      return { requested: false, reason: 'the approval could not be requested' }
    }
  }

  /** What the job has to approve right now. It throws once the approval must not go on. */
  async getPlan(
    collectionId: string,
    approvalId: string
  ): Promise<ApprovalPlan> {
    const { request, collection } = await this.findRequest(
      collectionId,
      approvalId
    )
    if (!(await this.isEnabled())) {
      throw new ApprovalStoppedError(
        collectionId,
        'automatic approvals are turned off'
      )
    }
    const stage = await this.findStage(collectionId)
    if (stage?.id !== request.id) {
      throw new ApprovalStoppedError(
        collectionId,
        'the review moved on since the approval was requested'
      )
    }
    const validationId = request.payload.validationId as string
    const pass = await CollectionEvent.findVerdictByValidationId(
      collectionId,
      validationId
    )
    const attestation = pass?.payload.attestation as
      | VerdictAttestation
      | undefined
    if (!attestation) {
      throw new ApprovalStoppedError(collectionId, 'the verdict is not signed')
    }

    const chain = await this.fetchChainState(collection)
    const wasApproved = request.payload.wasApproved === true
    if (wasApproved && !chain.collection.isApproved) {
      throw new ApprovalStoppedError(collectionId, 'a curator disabled it')
    }
    const attested = readAttestedHashes(attestation)
    const evaluation = await this.evaluate(collection, attested, chain)
    if (evaluation.blocker !== undefined) {
      throw new ApprovalStoppedError(collectionId, evaluation.blocker)
    }
    const itemIds = request.payload.itemIds as string[]
    if (evaluation.items.some((item) => !itemIds.includes(item.id))) {
      throw new ApprovalStoppedError(
        collectionId,
        'the items to approve changed since the approval was requested'
      )
    }

    const items = await Item.findByIds(itemIds)
    const planItems: ApprovalPlanItem[] = []
    for (const itemId of itemIds) {
      const item = items.find(({ id }) => id === itemId)
      const indexed = chain.items.find(
        ({ blockchainId }) => blockchainId === item?.blockchain_item_id
      )
      // An item already rescued no longer differs from the chain, so the evaluation above doesn't cover it.
      const contentHash =
        item && (await calculateItemContentHash(item, collection))
      if (!item || !indexed || contentHash !== attested.get(itemId)) {
        throw new ApprovalStoppedError(
          collectionId,
          `item ${itemId} changed since it was validated`
        )
      }
      planItems.push(buildPlanItem(item, collection, contentHash!, indexed))
    }

    return {
      approvalId,
      validationId,
      collectionId,
      contractAddress: collection.contract_address!,
      wasApproved,
      attestation,
      items: planItems,
    }
  }

  async handleResult(
    collectionId: string,
    approvalId: string,
    result: ApprovalResult
  ): Promise<void> {
    const { request, collection } = await this.findRequest(
      collectionId,
      approvalId
    )
    if (result.status === 'failed') {
      await this.close(request, collection, result.detail ?? 'unknown error')
      return
    }

    // The job says it is done; the chain is what is recorded.
    if (!(await this.isLive(request, collection))) {
      throw new ApprovalNotConfirmedError(collectionId)
    }
    await this.finish(request)
  }

  /** Closes the approvals nobody finished, and queues the others again in case their message was lost. */
  async sweep(): Promise<void> {
    await this.recordLateApprovals()
    const open = await CollectionEvent.findOpenApprovalRequests()
    if (open.length === 0) {
      return
    }
    const isEnabled = await this.isEnabled()
    // A server that just started and can't read the flags takes them as off: only a second sweep makes sure.
    const isTurnedOff = !isEnabled && this.wasOffLastSweep
    this.wasOffLastSweep = !isEnabled
    const now = Date.now()
    let isSomeoneWaiting = false
    for (const request of open) {
      const age = now - new Date(request.created_at).getTime()
      if (age < APPROVAL_WAKE_AFTER_MS) {
        continue
      }
      if (!isTurnedOff && age < APPROVAL_TIMEOUT_MS) {
        if (!isEnabled) {
          continue
        }
        isSomeoneWaiting = true
        // In case its message was lost. A repeated one is harmless: the job resumes the approval, or learns it is over.
        if (
          (age - APPROVAL_WAKE_AFTER_MS) % APPROVAL_REQUEUE_EVERY_MS <
          SWEEP_INTERVAL_MS
        ) {
          await this.enqueue(request)
        }
        continue
      }
      try {
        const { collection } = await this.findRequest(
          request.collection_id,
          request.payload.approvalId as string
        )
        await this.close(
          request,
          collection,
          isTurnedOff
            ? 'automatic approvals are off'
            : 'it did not finish in time'
        )
      } catch (error) {
        logger.error(
          `Error closing the approval of collection ${request.collection_id}: ${
            (error as Error).message
          }`
        )
      }
    }
    if (isSomeoneWaiting) {
      await this.wakeJob()
    }
  }

  /** An approval can go through on chain and be taken as failed because the graph was behind. */
  private async recordLateApprovals(): Promise<void> {
    const failed = await CollectionEvent.findFailedApprovalRequests(
      new Date(Date.now() - LATE_APPROVAL_WINDOW_MS)
    )
    for (const { collection_id, payload, failed_at } of failed) {
      try {
        const { request, collection } = await this.findRequest(
          collection_id,
          payload.approvalId as string
        )
        const { reviewedAt } = (
          await this.fetchChainState(collection)
        ).collection
        // One made after the failure is a curator's, who is about to be recorded.
        if (
          Number(reviewedAt) * 1000 < new Date(failed_at).getTime() &&
          (await this.isLive(request, collection))
        ) {
          await this.finish(request)
        }
      } catch (error) {
        logger.error(
          `Error checking the failed approval of collection ${collection_id}: ${
            (error as Error).message
          }`
        )
      }
    }
  }

  private async doRequest(
    collection: CollectionAttributes,
    validationId: string,
    chain: ChainState
  ): Promise<
    | { event: CollectionEventAttributes }
    | { requested: false; reason: string }
    | undefined
  > {
    const stage = await this.findStage(collection.id)
    if (!isActionablePass(stage, validationId)) {
      return undefined
    }
    const refuse = async (reason: string) => {
      await this.recordDecline(collection.id, validationId, reason)
      return { requested: false as const, reason }
    }

    const attestation = stage.payload.attestation as
      | VerdictAttestation
      | undefined
    // No decline is recorded: the validator says why on the items it left to a curator.
    if (!attestation) {
      return { requested: false, reason: UNSIGNED_PASS_REASON }
    }
    const curation = await CollectionCuration.findLatestByCollectionId(
      collection.id
    )
    if (curation && curation.status !== CurationStatus.PENDING) {
      return refuse('it has no open review request')
    }
    // Enabling a collection that a curator disabled is not the validator's call. The graph moves reviewedAt on every
    // approval, and also when a curator left one halfway.
    if (
      !chain.collection.isApproved &&
      chain.collection.reviewedAt !== chain.collection.createdAt
    ) {
      return refuse('a curator disabled it or left its approval halfway')
    }
    const evaluation = await this.evaluate(
      collection,
      readAttestedHashes(attestation),
      chain
    )
    if (evaluation.blocker !== undefined) {
      return refuse(evaluation.blocker)
    }
    if (evaluation.items.length === 0) {
      return refuse('nothing in it differs from the chain')
    }
    const payload = {
      approvalId: uuid(),
      validationId,
      itemIds: evaluation.items.map((item) => item.id),
      // Tells a collection to open from one that a curator disables meanwhile.
      ...(chain.collection.isApproved ? { wasApproved: true } : {}),
    }
    const limit = getMaxDailyApprovals()
    // The daily count is everyone's, so it is taken under a lock of its own, held only for this.
    const requested = await withCollectionLock('approval-limit', async () => {
      const recent = await CollectionEvent.countByTypeSince(
        CollectionEventType.REVIEW_APPROVAL_REQUESTED,
        new Date(Date.now() - APPROVAL_LIMIT_WINDOW_MS)
      )
      if (recent >= limit) {
        return undefined
      }
      const event = await CollectionEvent.record({
        collection_id: collection.id,
        type: CollectionEventType.REVIEW_APPROVAL_REQUESTED,
        actor: CollectionEventActor.SYSTEM,
        actor_address: null,
        payload,
      })
      return { event }
    })
    return (
      requested ??
      refuse(
        `the limit of ${limit} automatic approvals in 24 hours was reached`
      )
    )
  }

  /**
   * Everything an approval would put live must have been validated exactly as it is now: the items that differ from
   * the chain or, on a collection nobody can mint from yet, all of them.
   */
  private async evaluate(
    collection: CollectionAttributes,
    attested: AttestedHashes,
    chain: ChainState
  ): Promise<Evaluation> {
    const itemsByTokenId = new Map<string, ItemAttributes>()
    for (const item of await Item.findOrderedByCollectionId(collection.id)) {
      if (item.blockchain_item_id !== null) {
        itemsByTokenId.set(item.blockchain_item_id, item)
      }
    }
    if (itemsByTokenId.size !== chain.items.length) {
      return { blocker: 'its items are not the ones on chain' }
    }

    const doubted = await CollectionEvent.findDoubtedContentHashes(
      collection.id
    )
    const items: ItemAttributes[] = []
    for (const remoteItem of chain.items) {
      const item = itemsByTokenId.get(remoteItem.blockchainId)
      if (!item) {
        return { blocker: 'its items are not the ones on chain' }
      }
      if (hasPendingVideo(item)) {
        return { blocker: 'it changes a smart wearable' }
      }
      const contentHash = await calculateItemContentHash(item, collection)
      if (
        chain.collection.isApproved &&
        contentHash === remoteItem.contentHash
      ) {
        continue
      }
      if (hasSceneCode(item)) {
        return { blocker: 'it changes a smart wearable' }
      }
      if (attested.get(item.id) !== contentHash) {
        return { blocker: `item ${item.id} was not validated as it is now` }
      }
      // Another try may clear the same content by chance. Changed content has another hash, so it gets a new review.
      if (doubted.has(contentHash)) {
        return {
          blocker: `the validator left item ${item.id} to a curator before and it has not changed`,
        }
      }
      if (!item.contents[IMAGE_PATH]) {
        return { blocker: `item ${item.id} has no ${IMAGE_PATH}` }
      }
      items.push(item)
    }
    return items.length > MAX_VALIDATION_ITEMS
      ? { blocker: `it has more than ${MAX_VALIDATION_ITEMS} items to approve` }
      : { items }
  }

  private async isLive(
    request: CollectionEventAttributes,
    collection: CollectionAttributes
  ): Promise<boolean> {
    const chain = await this.fetchChainState(collection)
    if (!chain.collection.isApproved) {
      return false
    }
    const pass = await CollectionEvent.findVerdictByValidationId(
      request.collection_id,
      request.payload.validationId as string
    )
    const attested = pass?.payload.attestation
      ? readAttestedHashes(pass.payload.attestation as VerdictAttestation)
      : new Map<string, string>()
    const itemIds = request.payload.itemIds as string[]
    const items = await Item.findByIds(itemIds)
    return (
      items.length === itemIds.length &&
      items.every((item) =>
        chain.items.some(
          (remoteItem) =>
            remoteItem.blockchainId === item.blockchain_item_id &&
            remoteItem.contentHash === attested.get(item.id)
        )
      )
    )
  }

  /** Records an approval that the chain confirms. */
  private async finish(request: CollectionEventAttributes): Promise<void> {
    const collectionId = request.collection_id
    const outcome = await withCollectionLock(collectionId, () =>
      this.recordApproval(request)
    )
    if (outcome === 'recorded') {
      await this.logApproval(request)
      void curationNotifications.approvedAutomatically(collectionId)
    } else if (outcome === 'rejected') {
      void curationNotifications.approvedDespiteRejection(collectionId)
    }
  }

  /** One line per approval, so that approvals with and without warnings can be counted from the logs. */
  private async logApproval(request: CollectionEventAttributes): Promise<void> {
    const { approvalId, validationId } = request.payload
    let warnings = 'warnings unknown'
    try {
      const pass = await CollectionEvent.findVerdictByValidationId(
        request.collection_id,
        validationId as string
      )
      if (pass) {
        const count = countWarnings(pass.payload)
        warnings = `${count.warnings} warnings in ${count.itemsWithWarnings} of ${count.items} items`
      }
    } catch (error) {
      logger.warn(`Error counting warnings: ${(error as Error).message}`)
    }
    logger.info(
      `Collection ${request.collection_id} approved automatically (validation ${validationId}, approval ${approvalId}): ${warnings}`
    )
  }

  /**
   * Ends an approval that the job gave up on. One that opened its collection succeeded all the same: opening it is the
   * last step. On a collection that was already open the chain can't tell whether the items were deployed.
   */
  private async close(
    request: CollectionEventAttributes,
    collection: CollectionAttributes,
    detail: string
  ): Promise<void> {
    if ((await this.findStage(collection.id))?.id !== request.id) {
      return
    }
    // While the graph is down a curator takes it: recordLateApprovals finds an approval that went through after all.
    if (
      request.payload.wasApproved !== true &&
      (await this.isLive(request, collection).catch(() => false))
    ) {
      await this.finish(request)
      return
    }
    if (await this.fail(request, detail)) {
      void curationNotifications.approvalFailed(collection.id, detail)
    }
  }

  /** The curation goes first and the event last: the event is what marks a repeated result as done. */
  private async recordApproval(
    request: CollectionEventAttributes
  ): Promise<'recorded' | 'rejected' | 'ignored'> {
    const collectionId = request.collection_id
    const { approvalId } = request.payload
    const stage = await this.findStage(collectionId)
    // The job may finish after the sweep gave up on it: the collection is live all the same.
    const gaveUp =
      stage?.type === CollectionEventType.REVIEW_HUMAN_REQUIRED &&
      stage.payload.reason === APPROVAL_FAILED_REASON &&
      stage.payload.approvalId === approvalId
    if (stage?.id !== request.id && !gaveUp) {
      logger.warn(
        `Ignoring the approval ${approvalId} of collection ${collectionId}: its review moved on`
      )
      return stage?.type === CollectionEventType.REVIEW_REJECTED
        ? 'rejected'
        : 'ignored'
    }

    const now = new Date()
    const decision = {
      status: CurationStatus.APPROVED,
      reviewed_by: VALIDATOR_REVIEWER,
      rejection_reasons: null,
      rejection_message: null,
      updated_at: now,
    }
    const curation = await CollectionCuration.findLatestByCollectionId(
      collectionId
    )
    if (curation?.status === CurationStatus.PENDING) {
      await CollectionCuration.update<CollectionCurationAttributes>(decision, {
        id: curation.id,
        status: CurationStatus.PENDING,
      })
    } else if (!curation) {
      await CollectionCuration.create<CollectionCurationAttributes>({
        id: uuid(),
        collection_id: collectionId,
        assignee: null,
        created_at: now,
        ...decision,
      })
    }
    await CollectionEvent.record({
      collection_id: collectionId,
      type: CollectionEventType.REVIEW_APPROVED,
      actor: CollectionEventActor.VALIDATOR,
      actor_address: null,
      payload: { approvalId },
    })
    return 'recorded'
  }

  /** Whether the request reached the queue. */
  private async enqueue(request: CollectionEventAttributes): Promise<boolean> {
    try {
      await enqueueApproval({
        version: 1,
        approvalId: request.payload.approvalId as string,
        collectionId: request.collection_id,
      })
      return true
    } catch (error) {
      logger.error(
        `Error queueing the approval of collection ${request.collection_id}: ${
          (error as Error).message
        }`
      )
      return false
    }
  }

  /**
   * Tells curators why a pass is theirs to approve. It moves nothing: the review still stands at the pass, so a
   * redelivered result is declined again and only the first is kept.
   */
  private async recordDecline(
    collectionId: string,
    validationId: string,
    reason: string
  ): Promise<void> {
    try {
      const latest = await CollectionEvent.findLatestByCollectionIdAndType(
        collectionId,
        CollectionEventType.REVIEW_APPROVAL_DECLINED
      )
      if (
        latest?.payload.validationId === validationId &&
        latest.payload.reason === reason
      ) {
        return
      }
      await CollectionEvent.record({
        collection_id: collectionId,
        type: CollectionEventType.REVIEW_APPROVAL_DECLINED,
        actor: CollectionEventActor.SYSTEM,
        actor_address: null,
        payload: { validationId, reason },
      })
    } catch (error) {
      logger.error(
        `Error recording why collection ${collectionId} is not approved automatically: ${
          (error as Error).message
        }`
      )
    }
  }

  /** If it fails, the next sweep does it. */
  private async wakeJob(): Promise<void> {
    await wakeApprovalJob().catch((error) =>
      logger.error(`Error waking the approval job: ${(error as Error).message}`)
    )
  }

  /** Leaves an approval in a curator's hands. False when the review had moved on. */
  private async fail(
    request: CollectionEventAttributes,
    detail: string
  ): Promise<boolean> {
    const collectionId = request.collection_id
    const failed = await withCollectionLock(collectionId, async () => {
      if ((await this.findStage(collectionId))?.id !== request.id) {
        return false
      }
      await CollectionEvent.record({
        collection_id: collectionId,
        type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
        actor: CollectionEventActor.SYSTEM,
        actor_address: null,
        payload: {
          reason: APPROVAL_FAILED_REASON,
          approvalId: request.payload.approvalId,
          detail: detail.slice(0, MAX_APPROVAL_DETAIL_LENGTH),
        },
      })
      return true
    })
    if (failed) {
      logger.error(
        `The approval ${request.payload.approvalId} of collection ${collectionId} failed: ${detail}`
      )
    }
    return failed
  }

  private async findRequest(
    collectionId: string,
    approvalId: string
  ): Promise<{
    request: CollectionEventAttributes
    collection: CollectionAttributes
  }> {
    const [request, collection] = await Promise.all([
      CollectionEvent.findApprovalRequest(collectionId, approvalId),
      Collection.findOne<CollectionAttributes>(collectionId),
    ])
    if (!request || !collection) {
      throw new ApprovalNotFoundError(collectionId)
    }
    return { request, collection }
  }

  private findStage(
    collectionId: string
  ): Promise<CollectionEventAttributes | undefined> {
    return CollectionEvent.findLatestByCollectionIdAndTypes(
      collectionId,
      REVIEW_STAGE_EVENT_TYPES
    )
  }

  private async fetchChainState(
    collection: CollectionAttributes
  ): Promise<ChainState> {
    const address = collection.contract_address!
    const [remoteCollection, items] = await Promise.all([
      collectionAPI.fetchCollection(address),
      collectionAPI.fetchItemsByContractAddress(address),
    ])
    // The graph client answers most failures with nothing, and a published collection always has items.
    if (!remoteCollection || items.length === 0) {
      throw new Error('the graph returned no collection')
    }
    return { collection: remoteCollection, items }
  }
}

function isActionablePass(
  stage: CollectionEventAttributes | undefined,
  validationId: string
): stage is CollectionEventAttributes {
  return (
    stage?.type === CollectionEventType.REVIEW_AUTOMATED_PASSED &&
    stage.payload.validationId === validationId &&
    stage.payload.informational !== true &&
    stage.payload.staleItemIds === undefined
  )
}

/** Wider than isSmartWearable on purpose: whatever its type or casing, code is a curator's to approve. */
function hasSceneCode(item: ItemAttributes): boolean {
  return Object.keys(item.contents).some((path) =>
    path.toLowerCase().endsWith('.js')
  )
}

function buildPlanItem(
  item: ItemAttributes,
  collection: CollectionAttributes,
  contentHash: string,
  indexed: ItemFragment
): ApprovalPlanItem {
  const cleanItem = sanitizeItemContents(item)
  return {
    itemId: item.id,
    tokenId: item.blockchain_item_id!,
    type: item.type === ItemType.EMOTE ? 'emote' : 'wearable',
    contentHash,
    indexedContentHash: indexed.contentHash,
    metadata: buildEntityMetadata(cleanItem, collection),
    contents: getHashedContents(cleanItem),
  }
}
