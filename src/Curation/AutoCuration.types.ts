import { buildEntityMetadata } from '../Item/hashes'

// Resolved by isFeatureFlagEnabled as `builder-auto-curation`: the validator judges collections.
export const AUTO_CURATION_FEATURE_FLAG = 'auto-curation'
// Resolved as `builder-auto-curation-review-flow`: its verdicts are stored and act, and creators see them.
export const AUTO_CURATION_REVIEW_FLOW_FEATURE_FLAG =
  'auto-curation-review-flow'

export const MAX_VALIDATION_ATTEMPTS_PER_DAY = 5
// The reviewed_by of a curation the validator decided.
export const VALIDATOR_REVIEWER = 'validator'
export const SWEEP_INTERVAL_MS = 10 * 60 * 1000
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
  /** An approval puts it on sale too: the marketplace shows it on every item. */
  collectionName: string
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

/** Why a passed item keeps its collection from being approved automatically: no check covers it, the AI doubted it, or its check did not finish. */
export type NeedsCuratorKind = 'unjudged' | 'doubted' | 'incomplete'

export type NeedsCurator = { kind: NeedsCuratorKind; reason: string }

/** What the creator may read of why a curator approves an item: a fixed code, and the file it is about. */
export type CuratorReason = { code: string; file?: string }

export type ValidationResultItem = {
  itemId: string
  contentHash: string
  passed: boolean | null
  findings: ValidationFinding[]
  visualSummary?: string
  unsupported?: boolean
  error?: string
  // Only on a passed item of an unsigned pass. Curators read it; creators never do.
  needsCurator?: NeedsCurator
  // On the same items. Creators read it, so the validator sends none for `doubted` or `incomplete` ones or its own failures.
  curatorReasons?: CuratorReason[]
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
  // Sent by older validator builds instead of an item's `needsCurator` of kind `doubted`; stored events still carry it.
  doubtedContentHash?: string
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
const MAX_NEEDS_CURATOR_REASON_LENGTH = 1000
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
    doubtedContentHash: token,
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
          needsCurator: {
            type: 'object',
            properties: {
              kind: {
                type: 'string',
                enum: ['unjudged', 'doubted', 'incomplete'],
              },
              reason: {
                type: 'string',
                minLength: 1,
                maxLength: MAX_NEEDS_CURATOR_REASON_LENGTH,
              },
            },
            required: ['kind', 'reason'],
            additionalProperties: false,
          },
          curatorReasons: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                // Not an enum: a code added by a newer validator must not get the whole result refused.
                code: token,
                file: { type: 'string', maxLength: 1024 },
              },
              required: ['code'],
              additionalProperties: false,
            },
          },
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
