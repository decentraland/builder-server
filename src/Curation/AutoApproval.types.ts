import { createHash } from 'crypto'
import { EntityMetadata, VerdictAttestation } from './AutoCuration.types'

/** What the job's signature covers of a body: the signature itself is only of the method, the path and the date. */
export function hashBody(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Wakes the approval job for one request. It carries no decision: the job asks this server what to approve. */
export type ApprovalMessage = {
  version: 1
  approvalId: string
  collectionId: string
}

export type ApprovalPlanItem = {
  itemId: string
  tokenId: string
  type: 'wearable' | 'emote'
  /** The item as it is now. */
  contentHash: string
  /** The hash the graph has for it, which is what the Catalyst checks a deployment against. */
  indexedContentHash: string
  metadata: EntityMetadata
  contents: Record<string, string>
  /** Only the Builder knows whether an emote has props, and the on-chain metadata says it. */
  hasProps: boolean
}

export type ApprovalPlan = {
  approvalId: string
  validationId: string
  collectionId: string
  contractAddress: string
  /** It was already open when the approval was requested: if it no longer is, a curator disabled it. */
  wasApproved: boolean
  attestation: VerdictAttestation
  items: ApprovalPlanItem[]
}

export type ApprovalResult = {
  status: 'approved' | 'failed'
  /** Why it failed, for the curators. */
  detail?: string
}

export const MAX_APPROVAL_DETAIL_LENGTH = 1000

export const approvalResultSchema = Object.freeze({
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['approved', 'failed'] },
    detail: { type: 'string', maxLength: MAX_APPROVAL_DETAIL_LENGTH },
  },
  required: ['status'],
  additionalProperties: false,
})
