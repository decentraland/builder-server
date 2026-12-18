import { buildEntityMetadata } from '../Item/hashes'

export const MAX_VALIDATION_ATTEMPTS_PER_DAY = 5
// The reviewed_by of a curation the validator decided.
export const VALIDATOR_REVIEWER = 'validator'
// The validator job drops a request with more items without answering.
export const MAX_VALIDATION_ITEMS = 50

export type ValidationTrigger =
  | 'publish'
  | 'retry'
  | 'changes'
  | 'sweep'
  | 'edit'

export type ValidationVerdict = 'passed' | 'rejected' | 'error'

export type EntityMetadata = ReturnType<typeof buildEntityMetadata>

export type ValidationManifestItem = {
  itemId: string
  contentHash: string
  metadata: EntityMetadata
  contents: Record<string, string>
}

/** Where the validator job posts its run: the review thread's channel id (C…) and root ts. */
export type ValidationSlackThread = { channel: string; threadTs: string }

export type ValidationManifest = {
  validationId: string
  collectionId: string
  items: ValidationManifestItem[]
  slack?: ValidationSlackThread
}

export type ValidationFinding = {
  rule: string
  check: string
  severity: 'error' | 'warning'
  message: string
  where?: string
  bodyShape?: 'male' | 'female'
  measured?: number
  limit?: number
  fix?: string
  docs?: string
}

export type ValidationResultItem = {
  itemId: string
  contentHash: string
  passed: boolean | null
  findings: ValidationFinding[]
  visualSummary?: string
  unsupported?: boolean
  error?: string
}

/** The verdict as the validator signed it, for the holder of its secret: this server only stores it. */
export type VerdictAttestation = { payload: string; signature: string }

export type ValidationResult = {
  validationId: string
  collectionId: string
  verdict: ValidationVerdict
  rulesVersion: string
  items: ValidationResultItem[]
  // Only with verdict "error": "unsupported" means every undecided item is one the validator cannot judge.
  reason?: string
  // Only with verdict "error": whether sending the collection again may decide it.
  retryable?: boolean
  attestation?: VerdictAttestation
}

export const UNSUPPORTED_VALIDATION_REASON = 'unsupported'

export type CollectionEventsPage<T> = {
  results: T[]
  total: number
  pages: number
  page: number
  limit: number
  // Across every collection of the owner: the daily limit is the creator's, not the collection's.
  reviewsUsedToday: number
}

// Generous bounds: the body is signed by the validator, and a 400 makes SQS re-run the whole collection.
const shortText = { type: 'string', maxLength: 256 }
const longText = { type: 'string', maxLength: 10000 }
// Ids and versions reach the logs, so no whitespace or control characters. The version is the rules manifest's
// semver, which may carry a build suffix.
const token = {
  type: 'string',
  minLength: 1,
  maxLength: 64,
  pattern: '^[A-Za-z0-9._:+-]+$',
}

export const validationResultSchema = Object.freeze({
  type: 'object',
  properties: {
    validationId: token,
    collectionId: token,
    verdict: { type: 'string', enum: ['passed', 'rejected', 'error'] },
    reason: shortText,
    retryable: { type: 'boolean' },
    rulesVersion: token,
    attestation: {
      type: 'object',
      properties: {
        // Sized for a pair of ids and hashes per item.
        payload: { type: 'string', maxLength: 50000 },
        signature: shortText,
      },
      required: ['payload', 'signature'],
      additionalProperties: false,
    },
    items: {
      type: 'array',
      maxItems: MAX_VALIDATION_ITEMS,
      items: {
        type: 'object',
        properties: {
          itemId: token,
          contentHash: shortText,
          passed: { type: ['boolean', 'null'] },
          findings: {
            type: 'array',
            maxItems: 1000,
            items: {
              type: 'object',
              properties: {
                rule: shortText,
                check: shortText,
                severity: { type: 'string', enum: ['error', 'warning'] },
                message: longText,
                where: { type: 'string', maxLength: 1024 },
                bodyShape: { type: 'string', enum: ['male', 'female'] },
                measured: { type: 'number' },
                limit: { type: 'number' },
                fix: longText,
                docs: { type: 'string', maxLength: 2048 },
              },
              required: ['rule', 'check', 'severity', 'message'],
            },
          },
          visualSummary: { type: 'string', maxLength: 50000 },
          unsupported: { type: 'boolean' },
          error: longText,
        },
        required: ['itemId', 'contentHash', 'passed', 'findings'],
      },
    },
  },
  required: [
    'validationId',
    'collectionId',
    'verdict',
    'rulesVersion',
    'items',
  ],
  additionalProperties: false,
})

export const appealSchema = Object.freeze({
  type: 'object',
  properties: {
    note: { type: 'string', maxLength: 2000 },
  },
  additionalProperties: false,
})

export const MAX_COMMENT_LENGTH = 2000

// The length is checked on the trimmed message, which a schema cannot express.
export const commentSchema = Object.freeze({
  type: 'object',
  properties: {
    message: { type: 'string' },
    itemId: { type: 'string', format: 'uuid' },
  },
  required: ['message'],
  additionalProperties: false,
})
