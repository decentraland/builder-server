import { createHmac, timingSafeEqual } from 'crypto'
import { calculateMultipleHashesADR32 } from '@dcl/hashing'
import { ApprovalPlan, ApprovalPlanItem } from '../Curation/AutoApproval.types'
import { getCurrentNetworkURNProtocol } from '../ethereum/utils'
import { ApprovalRefusedError } from './errors'

const ATTESTATION_VERSION = 1
// The validator's 6 hours, as long as an approval may take, and some for its clock.
const MAX_ATTESTATION_TTL_MS = (6 * 60 + 10) * 60 * 1000

export type AttestationPayload = {
  version: number
  verdict: string
  validationId: string
  collectionId: string
  collectionName: string
  items: { itemId: string; contentHash: string }[]
  expiresAt: number
}

/**
 * Proves, without trusting the Builder that sent the plan, that the validator passed exactly what it would put live:
 * the verdict carries the validator's signature, and the hash it signed covers each item's files, texts, collection
 * and token.
 */
export async function verifyPlan(
  plan: ApprovalPlan,
  secret: string,
  now = Date.now()
): Promise<AttestationPayload> {
  const verdict = readAttestation(plan, secret)
  if (verdict.version !== ATTESTATION_VERSION) {
    throw new ApprovalRefusedError('the verdict has an unknown format')
  }
  if (!Array.isArray(verdict.items)) {
    throw new ApprovalRefusedError('the verdict lists no items')
  }
  if (verdict.verdict !== 'passed') {
    throw new ApprovalRefusedError('the signed verdict is not a pass')
  }
  if (!verdict.collectionName) {
    throw new ApprovalRefusedError(
      "the verdict does not have the collection's name"
    )
  }
  if (verdict.expiresAt > now + MAX_ATTESTATION_TTL_MS) {
    throw new ApprovalRefusedError('the verdict lasts too long')
  }
  if (!(verdict.expiresAt > now)) {
    throw new ApprovalRefusedError('the verdict expired')
  }
  if (
    verdict.validationId !== plan.validationId ||
    verdict.collectionId !== plan.collectionId
  ) {
    throw new ApprovalRefusedError('the verdict is of another review')
  }
  if (plan.items.length === 0) {
    throw new ApprovalRefusedError('there is nothing to approve')
  }
  const tokenIds = new Set(plan.items.map((item) => item.tokenId))
  if (tokenIds.size !== plan.items.length) {
    throw new ApprovalRefusedError('two items have the same token')
  }
  const attestedHashes = new Map(
    verdict.items.map(({ itemId, contentHash }) => [itemId, contentHash])
  )
  for (const item of plan.items) {
    await verifyItem(item, plan.contractAddress, attestedHashes)
  }
  return verdict
}

function readAttestation(
  { attestation }: ApprovalPlan,
  secret: string
): AttestationPayload {
  const expected = Buffer.from(
    `sha256=${createHmac('sha256', secret)
      .update(attestation.payload)
      .digest('hex')}`
  )
  const received = Buffer.from(attestation.signature)
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  ) {
    throw new ApprovalRefusedError("the verdict's signature is not valid")
  }
  return JSON.parse(attestation.payload)
}

async function verifyItem(
  item: ApprovalPlanItem,
  contractAddress: string,
  attestedHashes: Map<string, string>
): Promise<void> {
  const hash = await hashEntity(item.metadata, item.contents)
  if (hash !== item.contentHash || hash !== attestedHashes.get(item.itemId)) {
    throw new ApprovalRefusedError(
      `item ${item.itemId} is not the one that was validated`
    )
  }
  const { id, collectionAddress } = item.metadata as {
    id: string
    collectionAddress?: string
  }
  const contract = contractAddress.toLowerCase()
  if (
    collectionAddress?.toLowerCase() !== contract ||
    id.toLowerCase() !==
      `urn:decentraland:${getCurrentNetworkURNProtocol()}:collections-v2:${contract}:${
        item.tokenId
      }`
  ) {
    throw new ApprovalRefusedError(
      `item ${item.itemId} belongs to another network, collection or token`
    )
  }
  if (
    Object.keys(item.contents).some((path) =>
      path.toLowerCase().endsWith('.js')
    )
  ) {
    throw new ApprovalRefusedError(`item ${item.itemId} is a smart wearable`)
  }
  const isEmote = 'emoteDataADR74' in item.metadata
  if (isEmote !== (item.type === 'emote')) {
    throw new ApprovalRefusedError(`item ${item.itemId} has another type`)
  }
}

/** The hash the collection contract stores for an item. */
export async function hashEntity(
  metadata: unknown,
  contents: Record<string, string>
): Promise<string> {
  const files = Object.entries(contents).map(([file, hash]) => ({ file, hash }))
  return (await calculateMultipleHashesADR32(files, metadata)).hash
}
