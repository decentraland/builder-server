import { ApprovalMessage, ApprovalPlan } from '../Curation/AutoApproval.types'
import { BuilderClient } from './builder'
import { CatalystDeployer } from './catalyst'
import { CommitteeChain, OnChainCollection } from './chain'
import { ApprovalRefusedError } from './errors'
import { getOnChainMetadata } from './itemMetadata'
import { verifyPlan } from './verdict'

const POLL_MS = 10 * 1000
const INDEXER_TIMEOUT_MS = 10 * 60 * 1000

export type ApprovalDeps = {
  builder: Pick<BuilderClient, 'getPlan' | 'sendResult'>
  chain: Pick<CommitteeChain, 'readCollection' | 'rescueItems' | 'approve'>
  catalyst: Pick<CatalystDeployer, 'findItemsToDeploy' | 'deploy'>
  verdictSecret: string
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
  const getVerifiedPlan = async () => {
    const plan = await builder.getPlan(message)
    if (
      plan.approvalId !== message.approvalId ||
      plan.collectionId !== message.collectionId
    ) {
      throw new ApprovalRefusedError('the plan is of another approval')
    }
    await verifyPlan(plan, deps.verdictSecret)
    return plan
  }
  const waitForPlan = async (
    isReady: (plan: ApprovalPlan) => boolean,
    description: string
  ) => {
    for (let waited = 0; waited <= INDEXER_TIMEOUT_MS; waited += POLL_MS) {
      const plan = await getVerifiedPlan()
      if (isReady(plan)) {
        return plan
      }
      await sleep(POLL_MS)
    }
    throw new Error(`${description} was not indexed in time`)
  }

  let plan = await getVerifiedPlan()
  const address = plan.contractAddress
  const onChain = await chain.readCollection(address)
  checkCoverage(plan, onChain)

  const toRescue = plan.items.filter(
    (item) => onChain.contentHashes.get(item.tokenId) !== item.contentHash
  )
  if (toRescue.length > 0) {
    log(`Writing the content hash of ${toRescue.length} item(s)`)
    await chain.rescueItems(
      address,
      toRescue.map((item) => ({
        tokenId: item.tokenId,
        contentHash: item.contentHash,
        metadata: getOnChainMetadata(item),
      }))
    )
  }
  plan = await waitForPlan(
    ({ items }) =>
      items.every((item) => item.indexedContentHash === item.contentHash),
    'the new content hashes'
  )

  const toDeploy = await catalyst.findItemsToDeploy(plan.items)
  for (const item of toDeploy) {
    log(`Deploying item ${item.itemId}`)
    await catalyst.deploy(item)
  }

  if (!onChain.isApproved) {
    // The last look before anyone can mint: the review may have moved on, and the chain is read again for the same.
    plan = await getVerifiedPlan()
    const latest = await chain.readCollection(address)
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
      await chain.approve(address)
    }
    await waitForPlan(({ isApproved }) => isApproved, 'the approval')
  }
  await builder.sendResult(message, { status: 'approved' })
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
