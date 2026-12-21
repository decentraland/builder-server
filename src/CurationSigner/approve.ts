import {
  APPROVAL_LIMIT_WINDOW_MS,
  ApprovalMessage,
  ApprovalPlan,
  ApprovalPlanItem,
  getMaxDailyApprovals,
} from '../Curation/AutoApproval.types'
import { BuilderClient } from './builder'
import { CatalystDeployer } from './catalyst'
import { CommitteeChain, OnChainCollection, RescueEntry } from './chain'
import { ApprovalGoneError, ApprovalRefusedError } from './errors'
import { getOnChainMetadata } from './itemMetadata'
import { AttestationPayload, verifyPlan } from './verdict'

const POLL_MS = 10 * 1000
const INDEXER_TIMEOUT_MS = 10 * 60 * 1000
const CATALYST_TIMEOUT_MS = 5 * 60 * 1000
// The Catalyst accepts a deployment its signer could have made 5 minutes before the deployment's timestamp, and the
// creator could deploy until the hashes were written: any deployment of theirs is timestamped before this much after
// the rescue. The rest covers the Catalyst's rounding to seconds.
export const CREATOR_DEPLOY_WINDOW_MS = (5 * 60 + 15) * 1000
const RESCUE_LOOKBACK_MS = 30 * 60 * 1000

export type ApprovalDeps = {
  builder: Pick<BuilderClient, 'getPlan' | 'sendResult'>
  chain: Pick<
    CommitteeChain,
    | 'readCollection'
    | 'rescueItems'
    | 'approve'
    | 'collectionsManagedSince'
    | 'lastRescuedAt'
  >
  catalyst: Pick<CatalystDeployer, 'findItemsToDeploy' | 'deploy' | 'hasProps'>
  verdictSecret: string
  /** Where the tokens' metadata is served, which the creator writes when publishing. */
  collectionBaseURI: string
  /** The kill switch, read here too: the job does not take the Builder's word that it is on. */
  isEnabled: () => Promise<boolean>
  log: (message: string) => void
  sleep: (ms: number) => Promise<void>
}

/**
 * Puts a validated collection live, in the order a curator's approval follows: the items' hashes on-chain, their
 * entities on the Catalyst (which checks them against the chain) and only then the collection open for minting. Each
 * step first looks at what is already done, so running it again resumes it.
 */
export async function approveCollection(
  message: ApprovalMessage,
  deps: ApprovalDeps
): Promise<void> {
  const { builder, chain, catalyst, log, sleep } = deps
  let verdict: AttestationPayload
  const getVerifiedPlan = async () => {
    const plan = await builder.getPlan(message)
    if (
      plan.approvalId !== message.approvalId ||
      plan.collectionId !== message.collectionId
    ) {
      throw new ApprovalRefusedError('the plan is of another approval')
    }
    verdict = await verifyPlan(plan, deps.verdictSecret)
    return plan
  }
  const waitForPlan = async (
    isReady: (plan: ApprovalPlan) => boolean,
    description: string
  ) => {
    const deadline = Date.now() + INDEXER_TIMEOUT_MS
    for (
      let waited = 0;
      waited <= INDEXER_TIMEOUT_MS && Date.now() <= deadline;
      waited += POLL_MS
    ) {
      const plan = await getVerifiedPlan()
      if (isReady(plan)) {
        return plan
      }
      await sleep(POLL_MS)
    }
    throw new Error(`${description} was not indexed in time`)
  }

  const checkEnabled = async () => {
    if (!(await deps.isEnabled())) {
      throw new ApprovalRefusedError('automatic approvals are turned off')
    }
  }

  await checkEnabled()
  let plan = await getVerifiedPlan()
  const address = plan.contractAddress
  const props = new Map<string, boolean>()
  const toRescueEntries = async (items: ApprovalPlanItem[]) => {
    const entries: RescueEntry[] = []
    for (const item of items) {
      if (!props.has(item.contentHash)) {
        props.set(item.contentHash, await withTimeout(catalyst.hasProps(item)))
      }
      entries.push(toRescueEntry(item, props.get(item.contentHash)!))
    }
    return entries
  }
  const onChain = await chain.readCollection(address)
  checkCoverage(plan, onChain)
  if (plan.wasApproved && !onChain.isApproved) {
    throw new ApprovalRefusedError('a curator disabled it')
  }
  if (!onChain.isApproved) {
    checkCollectionTexts(onChain, verdict!, deps.collectionBaseURI)
  }
  const recent = await chain.collectionsManagedSince(
    Date.now() - APPROVAL_LIMIT_WINDOW_MS
  )
  // Resuming an approval this wallet started doesn't count twice.
  recent.delete(address.toLowerCase())
  const limit = getMaxDailyApprovals()
  if (recent.size >= limit) {
    throw new ApprovalRefusedError(
      `the wallet already changed ${recent.size} collections in 24 hours, the limit is ${limit}`
    )
  }

  const toRescue = plan.items.filter(
    (item) => onChain.contentHashes.get(item.tokenId) !== item.contentHash
  )
  let rescuedAt: number | undefined
  if (toRescue.length > 0) {
    log(`Writing the content hash of ${toRescue.length} item(s)`)
    rescuedAt = await chain.rescueItems(
      address,
      await toRescueEntries(toRescue)
    )
  }
  plan = await waitForPlan(
    ({ items }) =>
      items.every((item) => item.indexedContentHash === item.contentHash),
    'the new content hashes'
  )

  // Timestamped after anything the creator could still deploy, so the Catalyst keeps ours as the item's content.
  let notBefore = 0
  if (!onChain.isApproved) {
    // The receipt's block when this run wrote them: a lagging node may not list that log yet.
    if (rescuedAt === undefined) {
      rescuedAt = await chain.lastRescuedAt(
        address,
        Date.now() - RESCUE_LOOKBACK_MS
      )
    }
    notBefore =
      rescuedAt === undefined ? 0 : rescuedAt + CREATOR_DEPLOY_WINDOW_MS
  }
  const timestamp = Math.max(Date.now(), notBefore)
  const toDeploy = await withTimeout(
    catalyst.findItemsToDeploy(plan.items, notBefore)
  )
  for (const item of toDeploy) {
    log(`Deploying item ${item.itemId}`)
    await withTimeout(catalyst.deploy(item, timestamp))
  }

  if (!onChain.isApproved) {
    // The last look before anyone can mint. The plan goes last, so that a curator's rejection still counts.
    await checkEnabled()
    const latest = await chain.readCollection(address)
    plan = await getVerifiedPlan()
    checkCoverage(plan, latest)
    if (
      plan.items.some(
        (item) => latest.contentHashes.get(item.tokenId) !== item.contentHash
      )
    ) {
      throw new Error('the chain does not show the new content hashes yet')
    }
    if (!latest.isApproved) {
      log('Approving the collection')
      await chain.approve(address, await toRescueEntries(plan.items))
    }
  }
  await confirm(message, deps)
}

/** Its client has no timeout, and a job that hangs holds every approval behind it. */
function withTimeout<T>(task: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([
    task,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error('the Catalyst or the storage did not answer in time')
          ),
        CATALYST_TIMEOUT_MS
      )
    }),
  ]).finally(() => clearTimeout(timer))
}

function toRescueEntry(item: ApprovalPlanItem, hasProps: boolean): RescueEntry {
  return {
    tokenId: item.tokenId,
    contentHash: item.contentHash,
    metadata: getOnChainMetadata(item, hasProps),
  }
}

/**
 * The Builder takes the result once the graph shows it. The plan no longer matters, as an edit or a decision from now
 * on doesn't undo the approval. Nor is it tried again, as that could reopen what a curator just disabled: the Builder's
 * sweep records it when the graph catches up.
 */
async function confirm(
  message: ApprovalMessage,
  { builder, sleep }: ApprovalDeps
): Promise<void> {
  let reason = ''
  const deadline = Date.now() + INDEXER_TIMEOUT_MS
  for (
    let waited = 0;
    waited <= INDEXER_TIMEOUT_MS && Date.now() <= deadline;
    waited += POLL_MS
  ) {
    try {
      await builder.sendResult(message, { status: 'approved' })
      return
    } catch (error) {
      if (error instanceof ApprovalGoneError) {
        throw error
      }
      reason = (error as Error).message
    }
    await sleep(POLL_MS)
  }
  throw new ApprovalRefusedError(`it could not be confirmed: ${reason}`)
}

/** Anyone can publish through the contract with other texts than the ones the Builder has, and they never change. */
function checkCollectionTexts(
  { name, symbol, baseURI }: OnChainCollection,
  verdict: AttestationPayload,
  expectedBaseURI: string
): void {
  if (name !== verdict.collectionName) {
    throw new ApprovalRefusedError("the collection's name was not validated")
  }
  // As the creators' site builds it.
  if (symbol !== `DCL-${name.replace(/[aeiou\s]/g, '').toUpperCase()}`) {
    throw new ApprovalRefusedError("the collection's symbol is not its name's")
  }
  if (baseURI !== expectedBaseURI) {
    throw new ApprovalRefusedError(
      "the collection's metadata is not served by Decentraland"
    )
  }
}

/** Opening a collection for minting puts all of its items live, so every one has to be in the verified plan. */
function checkCoverage(plan: ApprovalPlan, onChain: OnChainCollection): void {
  const planned = new Set(plan.items.map((item) => item.tokenId))
  for (const tokenId of Array.from(planned)) {
    if (!onChain.contentHashes.has(tokenId)) {
      throw new ApprovalRefusedError(`token ${tokenId} is not on chain`)
    }
  }
  if (onChain.isApproved) {
    return
  }
  for (const tokenId of Array.from(onChain.contentHashes.keys())) {
    if (!planned.has(tokenId)) {
      throw new ApprovalRefusedError(`token ${tokenId} was not validated`)
    }
  }
}
