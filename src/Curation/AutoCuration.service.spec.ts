import { v4 as uuidv4 } from 'uuid'
import {
  dbCollectionMock,
  dbTPCollectionMock,
} from '../../spec/mocks/collections'
import { dbItemMock, itemFragmentMock } from '../../spec/mocks/items'
import { Collection } from '../Collection/Collection.model'
import { Item } from '../Item/Item.model'
import { ItemAttributes } from '../Item/Item.types'
import { collectionAPI } from '../ethereum/api/collection'
import { isFeatureFlagEnabled } from '../utils/features'
import {
  AutoApprovalService,
  UNSIGNED_PASS_REASON,
} from './AutoApproval.service'
import { CollectionCuration } from './CollectionCuration'
import {
  CollectionEvent,
  CollectionEventActor,
  CollectionEventAttributes,
  CollectionEventType,
} from './CollectionEvent'
import { CurationStatus } from './Curation.types'
import { curationNotifications } from './notifications'
import { calculateItemContentHash } from '../Item/hashes'
import {
  requestValidation as sendValidation,
  ValidationTooLargeError,
} from './validationQueue'
import {
  getValidationThread,
  notifyCurationSlack,
  syncCurationThread,
} from './slackThreads'
import {
  MAX_VALIDATION_ATTEMPTS_PER_DAY,
  MAX_VALIDATION_ITEMS,
  ValidationResult,
  VALIDATOR_REVIEWER,
} from './AutoCuration.types'
import {
  AppealAlreadyOpenError,
  CurationNotRejectedError,
  CurationRejectedByCuratorError,
  NothingToRevalidateError,
  NothingToValidateError,
  ReviewClosedError,
  TooLargeToValidateError,
  ValidationInProgressError,
  ValidationLimitReachedError,
} from './AutoCuration.errors'
import {
  AUTO_CURATION_FEATURE_FLAG,
  AutoCurationService,
  countValidationAttempts,
  MAX_SWEEP_RESENDS,
  redactCollectionEvent,
  STALE_VALIDATION_MS,
  SubmittedChanges,
  SWEEP_LOOKBACK_MS,
} from './AutoCuration.service'
import { getStartOfTodayUTC } from '../utils/dates'

jest.mock('../utils/features')
jest.mock('../Collection/Collection.model')
jest.mock('../Item/Item.model')
jest.mock('../ethereum/api/collection')
jest.mock('./CollectionEvent/CollectionEvent.model')
jest.mock('./CollectionCuration/CollectionCuration.model')
jest.mock('./notifications')
jest.mock('./AutoApproval.service')
jest.mock('../Item/hashes', () => ({
  ...jest.requireActual('../Item/hashes'),
  calculateItemContentHash: jest.fn(),
}))
jest.mock('./collectionLock', () => ({
  withCollectionLock: (_: string, task: () => Promise<unknown>) => task(),
}))
jest.mock('./validationQueue', () => ({
  ...jest.requireActual('./validationQueue'),
  requestValidation: jest.fn(),
}))
jest.mock('./slackThreads')

const mockIsFeatureFlagEnabled = isFeatureFlagEnabled as jest.Mock
const mockSendValidation = sendValidation as jest.Mock
const mockNotifySlack = notifyCurationSlack as jest.Mock
const mockGetValidationThread = getValidationThread as jest.Mock
const mockSyncThread = syncCurationThread as jest.Mock
const mockNotifyNotRequested = curationNotifications.validationNotRequested as jest.Mock
const mockCalculateHash = calculateItemContentHash as jest.Mock
const mockRecordEvent = CollectionEvent.record as jest.Mock
const mockRecordEventOnce = CollectionEvent.recordOnce as jest.Mock
const mockFindLatestEvent = CollectionEvent.findLatestByCollectionId as jest.Mock
const mockFindLatestEventByType = CollectionEvent.findLatestByCollectionIdAndType as jest.Mock
const mockFindLatestEventByTypes = CollectionEvent.findLatestByCollectionIdAndTypes as jest.Mock
const mockFindEventsSince = CollectionEvent.findByCollectionIdSince as jest.Mock
const mockFindAttemptEvents = CollectionEvent.findAttemptEventsByOwnerSince as jest.Mock
const mockFindEventsPage = CollectionEvent.findPageByCollectionId as jest.Mock
const mockFindStaleAutomatedStarted = CollectionEvent.findStaleAutomatedStarted as jest.Mock
const mockFindJudgedHashes = CollectionEvent.findJudgedHashesByCollectionId as jest.Mock
const mockFindVerdict = CollectionEvent.findVerdictByValidationId as jest.Mock
const mockCountSweepStarts = CollectionEvent.countSweepStartsSinceManualStart as jest.Mock
const mockFindLatestDecidedByCurator = CollectionCuration.findLatestDecidedByCurator as jest.Mock
const mockFindLatestCuration = CollectionCuration.findLatestByCollectionId as jest.Mock
const mockCreateCuration = CollectionCuration.create as jest.Mock
const mockUpdateCuration = CollectionCuration.update as jest.Mock
const mockFindCollection = Collection.findOne as jest.Mock
const mockFindPendingWithAutomatedReview = Collection.findPendingWithEditedItems as jest.Mock
const mockFindItemsByCollection = Item.findOrderedByCollectionId as jest.Mock
const mockFindItemsByIds = Item.findByIds as jest.Mock
const mockFetchRemoteItems = collectionAPI.fetchItemsByContractAddress as jest.Mock

const ethAddress = '0xAbC0000000000000000000000000000000000001'

function buildEvent(
  type: CollectionEventType,
  payload: Record<string, unknown> = {}
): CollectionEventAttributes {
  return {
    id: uuidv4(),
    collection_id: dbCollectionMock.id,
    type,
    actor: CollectionEventActor.VALIDATOR,
    actor_address: null,
    payload,
    created_at: new Date(),
  }
}

describe('AutoCurationService', () => {
  let service: AutoCurationService
  let item: ItemAttributes

  beforeAll(() => {
    process.env.CHAIN_NAME = 'Sepolia'
    process.env.AWS_SNS_ARN = 'arn:aws:sns:us-east-1:000000000000:events'
  })

  afterAll(() => {
    delete process.env.CHAIN_NAME
    delete process.env.AWS_SNS_ARN
  })

  beforeEach(() => {
    service = new AutoCurationService()
    item = { ...dbItemMock, local_content_hash: 'localHash' }
    mockIsFeatureFlagEnabled.mockResolvedValue(true)
    mockCalculateHash.mockResolvedValue('computedHash')
    mockFindJudgedHashes.mockImplementation(async (collectionId: string) => {
      const latest = await mockFindLatestEventByType(
        collectionId,
        CollectionEventType.REVIEW_AUTOMATED_STARTED
      )
      return { ...(latest?.payload.contentHashes ?? {}) }
    })
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true)
    mockRecordEvent.mockImplementation((event) =>
      Promise.resolve({ id: uuidv4(), created_at: new Date(), ...event })
    )
    mockRecordEventOnce.mockImplementation((event) =>
      Promise.resolve({ id: uuidv4(), created_at: new Date(), ...event })
    )
  })

  afterEach(() => {
    jest.resetAllMocks()
    jest.restoreAllMocks()
    jest.useRealTimers()
  })

  describe('when counting the validation attempts of the day', () => {
    it('should count the starts the creator caused, not the sweep re-sends, the edit runs nor the verdicts', () => {
      expect(
        countValidationAttempts([
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'sweep',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'edit',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'retry',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'changes',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
          }),
          buildEvent(CollectionEventType.COLLECTION_PUBLISHED),
        ])
      ).toBe(3)
    })

    it('should not count a start whose request never reached the topic', () => {
      expect(
        countValidationAttempts([
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
            reason: 'publish_failed',
            validationId: 'unsent',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'retry',
            validationId: 'unsent',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
            validationId: 'sent',
          }),
        ])
      ).toBe(1)
    })

    it('should keep counting past a human decision', () => {
      expect(
        countValidationAttempts([
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'retry',
          }),
          buildEvent(CollectionEventType.REVIEW_REJECTED),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'retry',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
          }),
        ])
      ).toBe(3)
    })
  })

  describe('when requesting a validation', () => {
    let previousStart: CollectionEventAttributes

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-09-29T15:00:00.000Z'))
      previousStart = {
        ...buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
          validationId: 'previousValidation',
          trigger: 'publish',
          itemIds: [item.id],
          contentHashes: { [item.id]: 'oldHash' },
        }),
        created_at: new Date('2026-09-29T14:00:00.000Z'),
      }
      mockFindCollection.mockResolvedValue(dbCollectionMock)
      mockFindAttemptEvents.mockResolvedValue([])
      mockFindLatestEventByType.mockImplementation((_, type) =>
        Promise.resolve(
          type === CollectionEventType.REVIEW_AUTOMATED_STARTED
            ? previousStart
            : undefined
        )
      )
      mockFindVerdict.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED, {
          validationId: 'previousValidation',
        })
      )
      mockFindLatestCuration.mockResolvedValue({
        id: 'curationId',
        status: CurationStatus.PENDING,
      })
      mockFindItemsByCollection.mockResolvedValue([item])
      mockFindItemsByIds.mockResolvedValue([item])
    })

    describe('and the latest validation start has no verdict yet', () => {
      beforeEach(() => {
        mockFindVerdict.mockResolvedValue(undefined)
      })

      it('should reject with a validation in progress error and not send anything', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(ValidationInProgressError)
        expect(mockFindVerdict).toHaveBeenCalledWith(
          dbCollectionMock.id,
          'previousValidation'
        )
        expect(mockSendValidation).not.toHaveBeenCalled()
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })

      describe('and a curator was assigned after the start', () => {
        beforeEach(() => {
          mockFindLatestEvent.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_ASSIGNED, { assignee: 'x' })
          )
        })

        it('should still reject with a validation in progress error', async () => {
          await expect(
            service.requestValidation(dbCollectionMock.id, ethAddress)
          ).rejects.toThrow(ValidationInProgressError)
          expect(mockRecordEvent).not.toHaveBeenCalled()
        })
      })

      describe('and a curator decided the collection after the start', () => {
        beforeEach(() => {
          mockFindLatestEventByType.mockImplementation((_, type) =>
            Promise.resolve(
              type === CollectionEventType.REVIEW_AUTOMATED_STARTED
                ? previousStart
                : type === CollectionEventType.REVIEW_REJECTED
                ? {
                    ...buildEvent(CollectionEventType.REVIEW_REJECTED),
                    created_at: new Date('2026-09-29T14:10:00.000Z'),
                  }
                : undefined
            )
          )
        })

        it('should treat the run as over and start a new validation', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(mockSendValidation).toHaveBeenCalledTimes(1)
        })
      })

      describe.each(['edit', 'sweep'])(
        'and the run in flight is a %s run the server started',
        (trigger) => {
          beforeEach(() => {
            previousStart.payload.trigger = trigger
          })

          it("should start the creator's validation, which supersedes it", async () => {
            await service.requestValidation(dbCollectionMock.id, ethAddress)

            expect(mockSendValidation).toHaveBeenCalledTimes(1)
          })
        }
      )

      describe('and the start is older than the sweep looks back', () => {
        beforeEach(() => {
          previousStart.created_at = new Date(
            Date.now() - SWEEP_LOOKBACK_MS - 1
          )
        })

        it('should treat the run as over and start a new validation', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(mockSendValidation).toHaveBeenCalledTimes(1)
        })
      })
    })

    describe('and the latest validation was handed to a curator as unsupported', () => {
      beforeEach(() => {
        mockFindVerdict.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
            reason: 'unsupported_items',
            validationId: 'previousValidation',
            items: [],
          })
        )
      })

      it('should not consider it in progress and start a new validation', async () => {
        await service.requestValidation(dbCollectionMock.id, ethAddress)

        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })
    })

    describe('and no item changed since the latest validation started', () => {
      beforeEach(() => {
        previousStart.payload.contentHashes = { [item.id]: 'localHash' }
      })

      it('should reject with a nothing to revalidate error and not send anything', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(NothingToRevalidateError)
        expect(mockSendValidation).not.toHaveBeenCalled()
        expect(mockCreateCuration).not.toHaveBeenCalled()
      })

      describe('and the latest validation ended with a retryable error', () => {
        beforeEach(() => {
          mockFindVerdict.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
              validationId: 'previousValidation',
              reason: 'sweep_exhausted',
            })
          )
        })

        it('should re-run the same items', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [expect.objectContaining({ itemId: item.id })],
            })
          )
        })

        describe('and an item left out of it differs from the chain', () => {
          let otherItem: ItemAttributes

          beforeEach(() => {
            otherItem = { ...item, id: uuidv4(), blockchain_item_id: '7' }
            mockFindItemsByCollection.mockResolvedValue([item, otherItem])
            mockFetchRemoteItems.mockResolvedValue([
              {
                ...itemFragmentMock,
                blockchainId: '99',
                contentHash: 'chainHash',
              },
            ])
          })

          it('should add it to the run', async () => {
            await service.requestValidation(dbCollectionMock.id, ethAddress)

            expect(mockSendValidation).toHaveBeenCalledWith(
              expect.objectContaining({
                items: [
                  expect.objectContaining({ itemId: item.id }),
                  expect.objectContaining({ itemId: otherItem.id }),
                ],
              })
            )
          })
        })
      })

      describe('and the latest validation was too large to send', () => {
        beforeEach(() => {
          mockFindVerdict.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
              validationId: 'previousValidation',
              reason: 'too_large',
            })
          )
        })

        it('should tell the creator a curator reviews it instead', async () => {
          await expect(
            service.requestValidation(dbCollectionMock.id, ethAddress)
          ).rejects.toThrow(TooLargeToValidateError)
        })

        describe('and a curator rejected the collection since', () => {
          beforeEach(() => {
            mockFindLatestCuration.mockResolvedValue({
              id: 'curationId',
              status: CurationStatus.REJECTED,
              reviewed_by: '0xcurator',
            })
          })

          it("should point to the curator's rejection instead", async () => {
            await expect(
              service.requestValidation(dbCollectionMock.id, ethAddress)
            ).rejects.toThrow(CurationRejectedByCuratorError)
          })
        })
      })
    })

    describe('and an item outside the latest validation changed since it started', () => {
      let editedItem: ItemAttributes

      beforeEach(() => {
        previousStart.payload.contentHashes = { [item.id]: 'localHash' }
        editedItem = {
          ...item,
          id: 'b43f3350-ff47-4766-8b0e-28744b66e4a1',
          local_content_hash: 'editedHash',
        }
        mockFindItemsByIds.mockResolvedValue([item])
        mockFindItemsByCollection.mockResolvedValue([item, editedItem])
      })

      it('should validate the edited item and the previous ones', async () => {
        await service.requestValidation(dbCollectionMock.id, ethAddress)

        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              expect.objectContaining({ itemId: editedItem.id }),
              expect.objectContaining({ itemId: item.id }),
            ],
          })
        )
      })

      describe('and another item differs from the chain since an earlier run judged it', () => {
        let judgedItem: ItemAttributes

        beforeEach(() => {
          judgedItem = {
            ...item,
            id: uuidv4(),
            blockchain_item_id: '7',
            local_content_hash: 'judgedHash',
          }
          mockFindJudgedHashes.mockResolvedValue({
            [item.id]: 'localHash',
            [judgedItem.id]: 'judgedHash',
          })
          mockFindItemsByCollection.mockResolvedValue([
            item,
            editedItem,
            judgedItem,
          ])
          mockFetchRemoteItems.mockResolvedValue([
            {
              ...itemFragmentMock,
              blockchainId: '7',
              contentHash: 'chainHash',
            },
          ])
        })

        it('should validate it too, since it would go live with them', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(
            mockSendValidation.mock.calls[0][0].items.map(
              ({ itemId }: { itemId: string }) => itemId
            )
          ).toEqual([editedItem.id, item.id, judgedItem.id])
        })
      })

      describe('and the edited item has no stored hash', () => {
        beforeEach(() => {
          editedItem = { ...editedItem, local_content_hash: null }
          mockFindItemsByCollection.mockResolvedValue([item, editedItem])
        })

        it('should hash it to tell whether it changed', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(mockCalculateHash).toHaveBeenCalledWith(
            editedItem,
            dbCollectionMock
          )
          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: expect.arrayContaining([
                expect.objectContaining({
                  itemId: editedItem.id,
                  contentHash: 'computedHash',
                }),
              ]),
            })
          )
        })
      })
    })

    describe('and the latest run was too large to send', () => {
      beforeEach(() => {
        mockFindVerdict.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
            validationId: 'previousValidation',
            reason: 'too_large',
          })
        )
        previousStart.payload.contentHashes = { [item.id]: 'oldHash' }
      })

      it('should tell the creator a curator reviews it instead', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(TooLargeToValidateError)
      })
    })

    describe('and the latest validation ended with an error verdict', () => {
      beforeEach(() => {
        mockFindVerdict.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
            validationId: 'previousValidation',
          })
        )
      })

      it('should start a new validation', async () => {
        await service.requestValidation(dbCollectionMock.id, ethAddress)

        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })

      it('should show the run on the review thread once it is sent', async () => {
        await service.requestValidation(dbCollectionMock.id, ethAddress)

        expect(mockSyncThread).toHaveBeenCalledWith(dbCollectionMock.id)
      })

      describe('and the collection has a review thread in Slack', () => {
        beforeEach(() => {
          mockGetValidationThread.mockResolvedValue({
            channel: 'C0123456789',
            threadTs: '1765000000.000100',
          })
        })

        it('should tell the validator to post its run in that thread', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(mockGetValidationThread).toHaveBeenCalledWith(
            dbCollectionMock.id
          )
          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              collectionId: dbCollectionMock.id,
              slack: { channel: 'C0123456789', threadTs: '1765000000.000100' },
            })
          )
        })
      })

      describe('and there is no Slack thread to post in', () => {
        beforeEach(() => {
          mockGetValidationThread.mockResolvedValue(undefined)
        })

        it('should send the request without a Slack field', async () => {
          await service.requestValidation(dbCollectionMock.id, ethAddress)

          expect(mockSendValidation.mock.calls[0][0]).not.toHaveProperty(
            'slack'
          )
        })
      })
    })

    describe('and five automated reviews were already used today', () => {
      beforeEach(() => {
        mockFindLatestEvent.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED)
        )
        mockFindAttemptEvents.mockResolvedValue([
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED),
          ...[1, 2, 3].map(() =>
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
              trigger: 'retry',
            })
          ),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'sweep',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'changes',
          }),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
          }),
        ])
      })

      it("should count today's reviews since 00:00 UTC across every collection of the owner", async () => {
        await service
          .requestValidation(dbCollectionMock.id, ethAddress)
          .catch(() => undefined)

        expect(mockFindAttemptEvents).toHaveBeenCalledWith(
          dbCollectionMock.eth_address,
          new Date('2026-09-29T00:00:00.000Z')
        )
      })

      it('should reject with a limit reached error pointing to the next UTC day', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toEqual(
          expect.objectContaining({
            retryAt: new Date('2026-09-30T00:00:00.000Z'),
          })
        )
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(ValidationLimitReachedError)
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and a curator decided after four of the five reviews of the day were used', () => {
      beforeEach(() => {
        mockFindLatestEvent.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED)
        )
        mockFindAttemptEvents.mockResolvedValue([
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'retry',
          }),
          buildEvent(CollectionEventType.REVIEW_REJECTED),
          ...[1, 2, 3].map(() =>
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
              trigger: 'retry',
            })
          ),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
          }),
        ])
      })

      it('should refuse it: a decision gives no reviews back', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(ValidationLimitReachedError)
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the latest curation was rejected by a curator', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.REJECTED,
          reviewed_by: '0xcurator',
        })
      })

      it('should reject with a rejected by curator error and not send anything', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(CurationRejectedByCuratorError)
        expect(mockCreateCuration).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the collection has no curation at all', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue(undefined)
      })

      it('should start the validation without opening one', async () => {
        await service.requestValidation(dbCollectionMock.id, ethAddress)

        expect(mockCreateCuration).not.toHaveBeenCalled()
        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })
    })

    describe('and the latest curation was rejected by the validator', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.REJECTED,
          reviewed_by: VALIDATOR_REVIEWER,
        })
      })

      it('should open a new pending curation', async () => {
        await service.requestValidation(dbCollectionMock.id, ethAddress)

        expect(mockCreateCuration).toHaveBeenCalledWith(
          expect.objectContaining({
            collection_id: dbCollectionMock.id,
            status: CurationStatus.PENDING,
            reviewed_by: null,
            rejection_reasons: null,
            rejection_message: null,
          })
        )
      })

      it('should validate the items of the previous run with a new validation id, kept out of the answer', async () => {
        const event = await service.requestValidation(
          dbCollectionMock.id,
          ethAddress
        )

        expect(mockFindItemsByIds).toHaveBeenCalledWith([item.id])
        expect(event.payload).not.toHaveProperty('informational')
        expect(event.payload).toEqual(
          expect.objectContaining({ trigger: 'retry', itemIds: [item.id] })
        )
        expect(event.payload).not.toHaveProperty('validationId')
        expect(mockSendValidation).toHaveBeenCalledWith({
          validationId: expect.not.stringMatching(/^previousValidation$/),
          collectionId: dbCollectionMock.id,
          collectionName: dbCollectionMock.name,
          items: [
            {
              itemId: item.id,
              contentHash: 'localHash',
              metadata: expect.objectContaining({
                name: item.name,
                collectionAddress: dbCollectionMock.contract_address,
              }),
              contents: item.contents,
            },
          ],
        })
      })
    })

    describe('and recording the start fails after a validator rejection', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.REJECTED,
          reviewed_by: VALIDATOR_REVIEWER,
        })
        mockRecordEvent.mockRejectedValueOnce(new Error('db down'))
      })

      it('should leave the rejection in place instead of a pending request with no run', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow('db down')
        expect(mockCreateCuration).not.toHaveBeenCalled()
      })
    })

    describe('and the collection is approved', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.APPROVED,
        })
      })

      it('should send the creator to submit their changes for review instead', async () => {
        await expect(
          service.requestValidation(dbCollectionMock.id, ethAddress)
        ).rejects.toThrow(NothingToValidateError)
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the collection is a third party collection', () => {
      beforeEach(() => {
        mockFindCollection.mockResolvedValue(dbTPCollectionMock)
      })

      it('should reject without starting a validation', async () => {
        await expect(
          service.requestValidation(dbTPCollectionMock.id, ethAddress)
        ).rejects.toThrow(
          'Only standard collections can be validated automatically'
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })
  })

  describe('when a third party collection is published', () => {
    it('should hand it to the curators once, whatever the number of batches', async () => {
      mockFindLatestEventByType
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(
          buildEvent(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
            reason: 'third_party',
          })
        )

      await service.onThirdPartyCollectionPublished(dbTPCollectionMock)
      await service.onThirdPartyCollectionPublished(dbTPCollectionMock)

      expect(mockRecordEvent).toHaveBeenCalledTimes(1)
      expect(mockRecordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
          payload: { reason: 'third_party' },
        })
      )
    })
  })

  describe('when commenting on a collection', () => {
    it('should count neither as an automated review attempt nor as a decision', () => {
      const comment = buildEvent(CollectionEventType.REVIEW_COMMENT, {
        message: 'Hello',
      })
      const start = buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
        trigger: 'retry',
        validationId: 'one',
      })

      expect(countValidationAttempts([comment, start, comment, start])).toBe(2)
    })

    describe('and the latest request was approved', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.APPROVED,
        })
      })

      it('should reject with a review closed error without recording anything', async () => {
        await expect(
          service.comment(dbCollectionMock.id, ethAddress, true, 'Hello')
        ).rejects.toThrow(ReviewClosedError)
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })

    describe('and the collection has no request', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue(undefined)
      })

      it('should reject with a review closed error', async () => {
        await expect(
          service.comment(dbCollectionMock.id, ethAddress, false, 'Hello')
        ).rejects.toThrow(ReviewClosedError)
      })
    })

    it('should record the message with the item it is about', async () => {
      mockFindLatestCuration.mockResolvedValue({
        id: 'curationId',
        status: CurationStatus.REJECTED,
      })
      const itemId = uuidv4()
      ;(Item.findOne as jest.Mock).mockResolvedValue({
        id: itemId,
        collection_id: dbCollectionMock.id,
      })

      const event = await service.comment(
        dbCollectionMock.id,
        ethAddress,
        false,
        'Hello',
        itemId
      )

      expect(event).toEqual(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_COMMENT,
          actor: CollectionEventActor.CREATOR,
          actor_address: ethAddress.toLowerCase(),
          payload: { message: 'Hello', itemId },
        })
      )
    })
  })

  describe('when appealing a rejection', () => {
    beforeEach(() => {
      mockFindCollection.mockResolvedValue(dbCollectionMock)
      mockFindLatestCuration.mockResolvedValue({
        id: 'curationId',
        status: CurationStatus.REJECTED,
      })
      mockCreateCuration.mockImplementation((curation) =>
        Promise.resolve(curation)
      )
    })

    describe('and an appeal is already open', () => {
      beforeEach(() => {
        mockFindLatestEvent.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_APPEAL_REQUESTED)
        )
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.PENDING,
        })
      })

      it('should reject with an appeal already open error', async () => {
        await expect(
          service.appeal(dbCollectionMock.id, ethAddress, 'Please look again')
        ).rejects.toThrow(AppealAlreadyOpenError)
        expect(mockCreateCuration).not.toHaveBeenCalled()
      })
    })

    describe('and an earlier appeal was recorded but its request never opened', () => {
      beforeEach(() => {
        mockFindLatestEvent.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_APPEAL_REQUESTED)
        )
      })

      it('should open the request without recording the appeal twice', async () => {
        await service.appeal(
          dbCollectionMock.id,
          ethAddress,
          'Please look again'
        )

        expect(mockCreateCuration).toHaveBeenCalledWith(
          expect.objectContaining({ status: CurationStatus.PENDING })
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })

    describe('and the latest curation is not rejected', () => {
      beforeEach(() => {
        mockFindLatestEvent.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED)
        )
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.PENDING,
        })
      })

      it('should reject with a curation not rejected error', async () => {
        await expect(
          service.appeal(dbCollectionMock.id, ethAddress, 'Please look again')
        ).rejects.toThrow(CurationNotRejectedError)
        expect(mockCreateCuration).not.toHaveBeenCalled()
      })
    })

    describe('and the latest curation is rejected', () => {
      beforeEach(() => {
        mockFindLatestEvent.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED)
        )
      })

      it('should open a pending curation, record the appeal and notify Slack', async () => {
        const curation = await service.appeal(
          dbCollectionMock.id,
          ethAddress,
          'Please look again'
        )

        expect(curation).toEqual(
          expect.objectContaining({ status: CurationStatus.PENDING })
        )
        expect(mockRecordEvent).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_APPEAL_REQUESTED,
          actor: CollectionEventActor.CREATOR,
          actor_address: ethAddress.toLowerCase(),
          payload: { note: 'Please look again' },
        })
        expect(mockNotifySlack).toHaveBeenCalledWith(
          dbCollectionMock.id,
          expect.stringContaining('Please look again')
        )
      })

      it('should escape Slack markup in the note and the collection name', async () => {
        mockFindCollection.mockResolvedValue({
          ...dbCollectionMock,
          name: '<b>Hats</b> & co',
        })

        await service.appeal(
          dbCollectionMock.id,
          ethAddress,
          '<!channel> look at <https://evil.example|Approve in Builder>'
        )

        const [, text] = mockNotifySlack.mock.calls[0]
        expect(text).toContain('&lt;b&gt;Hats&lt;/b&gt; &amp; co')
        expect(text).toContain(
          '&lt;!channel&gt; look at &lt;https://evil.example|Approve in Builder&gt;'
        )
        expect(text).not.toContain('<!channel>')
      })
    })
  })

  describe('when handling a validation result', () => {
    let result: ValidationResult

    beforeEach(() => {
      result = {
        validationId: 'latestValidation',
        collectionId: dbCollectionMock.id,
        verdict: 'passed',
        rulesVersion: '0.4.0',
        items: [
          {
            itemId: item.id,
            contentHash: 'localHash',
            passed: true,
            findings: [],
          },
        ],
      }
      mockFindCollection.mockResolvedValue(dbCollectionMock)
      mockFindLatestEventByType.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
          validationId: 'latestValidation',
        })
      )
      mockFindLatestCuration.mockResolvedValue({
        id: 'curationId',
        status: CurationStatus.PENDING,
      })
      mockFindItemsByIds.mockResolvedValue([item])
    })

    describe('and an item could not be validated', () => {
      beforeEach(() => {
        result = {
          ...result,
          verdict: 'error',
          retryable: true,
          items: [
            {
              itemId: item.id,
              contentHash: 'localHash',
              passed: null,
              findings: [],
              error: 'render failed\nat step 3',
            },
          ],
        }
      })

      it('should log why on one line, where a developer can read it', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(process.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining(
            `could not validate item ${item.id}: render failed at step 3`
          )
        )
      })
    })

    describe('and the validation is not the latest one', () => {
      beforeEach(() => {
        result = {
          ...result,
          validationId: 'staleValidation',
          verdict: 'rejected',
        }
      })

      it('should ignore it without recording anything', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).not.toHaveBeenCalled()
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).not.toHaveBeenCalled()
      })
    })

    describe('and a verdict for the validation was already recorded', () => {
      beforeEach(() => {
        mockFindVerdict.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED, {
            validationId: 'latestValidation',
          })
        )
      })

      it('should ignore the duplicate without recording or notifying', async () => {
        await service.handleValidationResult(dbCollectionMock.id, {
          ...result,
          verdict: 'rejected',
        })

        expect(mockRecordEventOnce).not.toHaveBeenCalled()
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).not.toHaveBeenCalled()
      })
    })

    describe('and the verdict is passed', () => {
      it('should record the pass with the callback body and notify Slack', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_AUTOMATED_PASSED,
          actor: CollectionEventActor.VALIDATOR,
          actor_address: null,
          payload: result,
        })
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).toHaveBeenCalledWith(
          dbCollectionMock.id,
          expect.stringContaining('ready for a curator approval')
        )
      })

      it('should leave the reactions to its notice instead of syncing them a second time', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockSyncThread).not.toHaveBeenCalled()
      })

      describe('and automatic approvals are on', () => {
        const mockRequest = AutoApprovalService.prototype.request as jest.Mock

        it('should say that it is being approved', async () => {
          mockRequest.mockResolvedValue({ requested: true })

          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockRequest).toHaveBeenCalledWith(
            dbCollectionMock.id,
            'latestValidation'
          )
          expect(mockNotifySlack).toHaveBeenCalledTimes(1)
          expect(mockNotifySlack).toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringContaining('It is being approved automatically.')
          )
        })

        it('should tell the curators why it needs them', async () => {
          mockRequest.mockResolvedValue({
            requested: false,
            reason: 'it changes a smart wearable',
          })

          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockNotifySlack).toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringMatching(
              /ready for a curator approval.*it changes a smart wearable/
            )
          )
        })

        describe('and the validator left an item to a curator without signing', () => {
          beforeEach(() => {
            mockRequest.mockResolvedValue({
              requested: false,
              reason: UNSIGNED_PASS_REASON,
            })
            ;(Item.findOne as jest.Mock).mockResolvedValue({
              ...item,
              name: 'Singing hat',
            })
            result = {
              ...result,
              items: [
                {
                  itemId: item.id,
                  contentHash: 'localHash',
                  passed: true,
                  findings: [],
                  needsCurator: {
                    kind: 'unjudged',
                    reason: 'no check listens to\nthe sound',
                  },
                },
              ],
            }
          })

          it("should name the item and the validator's reason instead", async () => {
            await service.handleValidationResult(dbCollectionMock.id, result)

            expect(mockNotifySlack).toHaveBeenCalledWith(
              dbCollectionMock.id,
              expect.stringContaining(
                'It is not approved automatically: Singing hat: no check listens to the sound.'
              )
            )
          })
        })

        it('should say that the validator did not sign it when no item says why', async () => {
          mockRequest.mockResolvedValue({
            requested: false,
            reason: UNSIGNED_PASS_REASON,
          })

          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockNotifySlack).toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringContaining(
              'It is not approved automatically: the validator did not sign its verdict.'
            )
          )
        })

        it('should not ask to approve a rejection', async () => {
          await service.handleValidationResult(dbCollectionMock.id, {
            ...result,
            verdict: 'rejected',
          })

          expect(mockRequest).not.toHaveBeenCalled()
        })
      })

      describe("and the request is still the validator's earlier rejection", () => {
        beforeEach(() => {
          mockFindLatestCuration.mockResolvedValue({
            id: 'curationId',
            status: CurationStatus.REJECTED,
            reviewed_by: VALIDATOR_REVIEWER,
          })
        })

        it('should reopen it for the curators, since the new run passed', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockCreateCuration).toHaveBeenCalledWith(
            expect.objectContaining({ status: CurationStatus.PENDING })
          )
        })
      })

      describe('and an item changed while the validation ran', () => {
        beforeEach(() => {
          mockFindItemsByIds.mockResolvedValue([
            { ...item, local_content_hash: 'editedHash' },
          ])
        })

        it('should record the stale items with the pass and ask for a new review instead', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockRecordEventOnce).toHaveBeenCalledWith(
            expect.objectContaining({
              type: CollectionEventType.REVIEW_AUTOMATED_PASSED,
              payload: { ...result, staleItemIds: [item.id] },
            })
          )
          expect(mockNotifySlack).toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringContaining('changed while it ran')
          )
          expect(mockNotifySlack).not.toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringContaining('ready for a curator approval')
          )
        })
      })
    })

    describe('and the verdict is rejected', () => {
      beforeEach(() => {
        result = { ...result, verdict: 'rejected' }
      })

      it('should reject the pending curation on behalf of the validator and record the verdict', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockUpdateCuration).toHaveBeenCalledWith(
          {
            status: CurationStatus.REJECTED,
            reviewed_by: VALIDATOR_REVIEWER,
            updated_at: expect.any(Date),
          },
          { id: 'curationId', status: CurationStatus.PENDING }
        )
        expect(mockRecordEventOnce).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
            payload: result,
          })
        )
        expect(mockNotifySlack).not.toHaveBeenCalled()
      })

      it('should still update the review thread to show the rejection', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockSyncThread).toHaveBeenCalledWith(dbCollectionMock.id)
      })

      describe('and the result carries an item the validator cannot judge', () => {
        beforeEach(() => {
          result = {
            ...result,
            items: [
              ...result.items,
              {
                itemId: uuidv4(),
                contentHash: 'otherHash',
                passed: null,
                findings: [],
                unsupported: true,
              },
            ],
          }
        })

        it('should reject the curation and record the whole result, the unjudged item included', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(
            mockUpdateCuration
          ).toHaveBeenCalledWith(
            expect.objectContaining({ status: CurationStatus.REJECTED }),
            { id: 'curationId', status: CurationStatus.PENDING }
          )
          expect(mockRecordEventOnce).toHaveBeenCalledTimes(1)
          expect(mockRecordEventOnce).toHaveBeenCalledWith(
            expect.objectContaining({
              type: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
              payload: result,
            })
          )
        })
      })

      describe('and a redelivery of the verdict was already recorded', () => {
        beforeEach(() => {
          mockRecordEventOnce.mockResolvedValue(undefined)
        })

        it('should still land the rejection on the pending curation and not notify Slack', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(
            mockUpdateCuration
          ).toHaveBeenCalledWith(
            expect.objectContaining({ status: CurationStatus.REJECTED }),
            { id: 'curationId', status: CurationStatus.PENDING }
          )
          expect(mockNotifySlack).not.toHaveBeenCalled()
        })
      })

      describe('and a curator already decided on the curation', () => {
        beforeEach(() => {
          mockFindLatestCuration.mockResolvedValue({
            id: 'curationId',
            status: CurationStatus.APPROVED,
          })
        })

        it('should only record the verdict', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockUpdateCuration).not.toHaveBeenCalled()
          expect(mockCreateCuration).not.toHaveBeenCalled()
          expect(mockRecordEventOnce).toHaveBeenCalledTimes(1)
        })
      })

      describe('and a curator decided the collection while it ran', () => {
        beforeEach(() => {
          mockFindLatestEventByType.mockImplementation((_, type) =>
            Promise.resolve(
              type === CollectionEventType.REVIEW_AUTOMATED_STARTED
                ? {
                    ...buildEvent(
                      CollectionEventType.REVIEW_AUTOMATED_STARTED,
                      {
                        validationId: 'latestValidation',
                      }
                    ),
                    created_at: new Date(Date.now() - 60 * 1000),
                  }
                : type === CollectionEventType.REVIEW_APPROVED
                ? buildEvent(CollectionEventType.REVIEW_APPROVED)
                : undefined
            )
          )
          mockFindLatestCuration.mockResolvedValue(undefined)
        })

        it('should keep the verdict for the timeline and leave the curation alone', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockRecordEventOnce).toHaveBeenCalledWith(
            expect.objectContaining({
              type: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
            })
          )
          expect(mockUpdateCuration).not.toHaveBeenCalled()
          expect(mockCreateCuration).not.toHaveBeenCalled()
        })
      })

      describe('and the collection has no curation at all', () => {
        beforeEach(() => {
          mockFindLatestCuration.mockResolvedValue(undefined)
        })

        it('should open a rejected curation in the name of the validator', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockUpdateCuration).not.toHaveBeenCalled()
          expect(mockCreateCuration).toHaveBeenCalledWith(
            expect.objectContaining({
              collection_id: dbCollectionMock.id,
              status: CurationStatus.REJECTED,
              reviewed_by: VALIDATOR_REVIEWER,
              assignee: null,
            })
          )
        })
      })
    })

    describe('and the run started as informational, after a curator rejection', () => {
      beforeEach(() => {
        mockFindLatestEventByType.mockImplementation(async (_, type) =>
          type === CollectionEventType.REVIEW_AUTOMATED_STARTED
            ? buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
                validationId: 'latestValidation',
                informational: true,
              })
            : undefined
        )
      })

      describe('and the verdict is rejected', () => {
        beforeEach(() => {
          result = { ...result, verdict: 'rejected' }
        })

        it('should leave the request pending, record the verdict as informational and tell the curators', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockUpdateCuration).not.toHaveBeenCalled()
          expect(mockCreateCuration).not.toHaveBeenCalled()
          expect(mockRecordEventOnce).toHaveBeenCalledTimes(1)
          expect(mockRecordEventOnce).toHaveBeenCalledWith(
            expect.objectContaining({
              type: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
              payload: { ...result, informational: true },
            })
          )
          expect(mockNotifySlack).toHaveBeenCalledTimes(1)
          expect(mockNotifySlack).toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringMatching(/found problems.*a curator decides/)
          )
        })

        describe('and a redelivery of the verdict was already recorded', () => {
          beforeEach(() => {
            mockRecordEventOnce.mockResolvedValue(undefined)
          })

          it('should not tell the curators again', async () => {
            await service.handleValidationResult(dbCollectionMock.id, result)

            expect(mockNotifySlack).not.toHaveBeenCalled()
          })
        })
      })

      describe('and the verdict is passed', () => {
        beforeEach(() => {
          mockFindLatestCuration.mockResolvedValue({
            id: 'curationId',
            status: CurationStatus.REJECTED,
            reviewed_by: VALIDATOR_REVIEWER,
          })
        })

        it('should reopen nothing, record the verdict as informational and tell the curators', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockUpdateCuration).not.toHaveBeenCalled()
          expect(mockCreateCuration).not.toHaveBeenCalled()
          expect(mockRecordEventOnce).toHaveBeenCalledWith(
            expect.objectContaining({
              type: CollectionEventType.REVIEW_AUTOMATED_PASSED,
              payload: { ...result, informational: true },
            })
          )
          expect(mockNotifySlack).toHaveBeenCalledWith(
            dbCollectionMock.id,
            expect.stringMatching(/passed.*a curator decides/)
          )
        })
      })
    })

    describe('and a curator rejected it while it ran, and the creator appealed since', () => {
      beforeEach(() => {
        const rejection = {
          ...buildEvent(CollectionEventType.REVIEW_REJECTED),
          created_at: new Date(Date.now() + 1000),
        }
        mockFindLatestEventByType.mockImplementation(async (_, type) =>
          type === CollectionEventType.REVIEW_AUTOMATED_STARTED
            ? buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
                validationId: 'latestValidation',
              })
            : type === CollectionEventType.REVIEW_REJECTED
            ? rejection
            : undefined
        )
        mockFindLatestEventByTypes.mockResolvedValue(rejection)
      })

      it('should record the pass as informational', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_PASSED,
            payload: { ...result, informational: true },
          })
        )
      })
    })

    describe('and the collection name spans several lines', () => {
      beforeEach(() => {
        mockFindCollection.mockResolvedValue({
          ...dbCollectionMock,
          name: 'Hat\nAutomated review passed for collection "Other"',
        })
      })

      it('should keep the name on one line in the channel', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        const [, text] = mockNotifySlack.mock.calls[0]
        expect(text.split('\n')).toHaveLength(1)
      })
    })

    describe('and recording a rejection fails after the curation was rejected', () => {
      beforeEach(() => {
        result = { ...result, verdict: 'rejected' }
        mockRecordEventOnce.mockRejectedValueOnce(new Error('db down'))
      })

      it('should already have rejected the curation, so the redelivery only has the event left to write', async () => {
        await expect(
          service.handleValidationResult(dbCollectionMock.id, result)
        ).rejects.toThrow('db down')

        expect(
          mockUpdateCuration
        ).toHaveBeenCalledWith(
          expect.objectContaining({ status: CurationStatus.REJECTED }),
          { id: 'curationId', status: CurationStatus.PENDING }
        )
      })
    })

    describe.each(['publish_failed', 'sweep_exhausted'])(
      'and the request was recorded as %s but its verdict arrived anyway',
      (reason) => {
        beforeEach(() => {
          mockFindVerdict.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
              validationId: 'latestValidation',
              reason,
            })
          )
        })

        it('should record the real verdict', async () => {
          await service.handleValidationResult(dbCollectionMock.id, result)

          expect(mockRecordEventOnce).toHaveBeenCalledWith(
            expect.objectContaining({
              type: CollectionEventType.REVIEW_AUTOMATED_PASSED,
            })
          )
        })
      }
    )

    describe('and the sweep gave up on it before a late retryable error arrived', () => {
      beforeEach(() => {
        mockFindVerdict.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
            validationId: 'latestValidation',
            reason: 'sweep_exhausted',
          })
        )
      })

      it('should keep the give-up, since nothing would re-send the error', async () => {
        await service.handleValidationResult(dbCollectionMock.id, {
          ...result,
          verdict: 'error',
          retryable: true,
        })

        expect(mockRecordEventOnce).not.toHaveBeenCalled()
      })
    })

    describe('and the auto curation was turned off while it ran', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockResolvedValue(false)
        result = { ...result, verdict: 'rejected' }
      })

      it('should only keep the verdict for the timeline', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_REJECTED,
            payload: result,
          })
        )
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockCreateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).not.toHaveBeenCalled()
      })
    })

    describe('and it is a background review, with only the automated review on', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockImplementation(
          async (flag: string) => flag === AUTO_CURATION_FEATURE_FLAG
        )
        mockFindLatestEventByType.mockResolvedValue(undefined)
        result = { ...result, verdict: 'rejected' }
      })

      it('should log the verdict and change nothing', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(process.stderr.write).toHaveBeenCalledWith(
          expect.stringContaining(
            `collection ${dbCollectionMock.id} ended rejected (rules 0.4.0): ${item.id}=true`
          )
        )
        expect(process.stderr.write).not.toHaveBeenCalledWith(
          expect.stringContaining('not the latest validation')
        )
        expect(mockRecordEventOnce).not.toHaveBeenCalled()
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).not.toHaveBeenCalled()
      })
    })

    describe('and the verdict is a retryable error', () => {
      beforeEach(() => {
        result = { ...result, verdict: 'error', retryable: true }
      })

      it('should record an automated review error for the sweep and notify Slack without touching the curation', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).toHaveBeenCalledTimes(1)
        expect(mockRecordEventOnce).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
          actor: CollectionEventActor.VALIDATOR,
          actor_address: null,
          payload: result,
        })
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).toHaveBeenCalledTimes(1)
      })

      it('should not re-send the validation from the callback', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockSendValidation).not.toHaveBeenCalled()
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })

    describe('and the verdict is a non-retryable error without unsupported items', () => {
      beforeEach(() => {
        result = { ...result, verdict: 'error', retryable: false }
      })

      it('should hand the collection to a curator as a validator error', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).toHaveBeenCalledTimes(1)
        expect(mockRecordEventOnce).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
          actor: CollectionEventActor.SYSTEM,
          actor_address: null,
          payload: {
            reason: 'validator_error',
            validationId: 'latestValidation',
            rulesVersion: '0.4.0',
            items: result.items,
          },
        })
        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).toHaveBeenCalledTimes(1)
      })
    })

    describe('and the verdict is an unsupported error', () => {
      let unsupportedItemId: string

      beforeEach(() => {
        unsupportedItemId = uuidv4()
        result = {
          ...result,
          verdict: 'error',
          reason: 'unsupported',
          retryable: false,
          items: [
            {
              itemId: item.id,
              contentHash: 'localHash',
              passed: true,
              findings: [
                {
                  rule: 'M-01',
                  check: 'triangle-count',
                  severity: 'warning',
                  message: 'Close to the triangle budget',
                },
              ],
            },
            {
              itemId: unsupportedItemId,
              contentHash: 'otherHash',
              passed: null,
              findings: [],
              unsupported: true,
            },
          ],
        }
      })

      it('should hand the collection to a curator with the whole result instead of recording an error', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockRecordEventOnce).toHaveBeenCalledTimes(1)
        expect(mockRecordEventOnce).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
          actor: CollectionEventActor.SYSTEM,
          actor_address: null,
          payload: {
            reason: 'unsupported_items',
            validationId: 'latestValidation',
            rulesVersion: '0.4.0',
            items: result.items,
          },
        })
      })

      it('should keep the curation pending and name only the unsupported items to the curators', async () => {
        await service.handleValidationResult(dbCollectionMock.id, result)

        expect(mockUpdateCuration).not.toHaveBeenCalled()
        expect(mockNotifySlack).toHaveBeenCalledTimes(1)
        const [, text] = mockNotifySlack.mock.calls[0]
        expect(text).toContain('cannot check 1 item(s)')
        expect(text).toContain(unsupportedItemId)
        expect(text).not.toContain(item.id)
      })
    })
  })

  describe('when getting the events of a collection', () => {
    let aiEvent: CollectionEventAttributes
    let curatorEvent: CollectionEventAttributes

    beforeEach(() => {
      aiEvent = buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED, {
        validationId: 'secret',
        verdict: 'rejected',
        attestation: { payload: '{}', signature: 'sha256=example' },
        doubtedContentHash: 'aHash',
        items: [
          {
            itemId: item.id,
            findings: [],
            visualSummary: 'A hat',
            error: 'GET https://internal/render failed',
            needsCurator: { kind: 'doubted', reason: 'the AI asked' },
            curatorReasons: [{ code: 'emote-sound' }],
          },
        ],
      })
      curatorEvent = buildEvent(CollectionEventType.REVIEW_REJECTED, {
        rejectionReasons: ['clipping'],
        rejectionMessage: 'Clips',
      })
      mockFindEventsPage.mockResolvedValue([
        { ...aiEvent, total_count: '7' },
        { ...curatorEvent, total_count: '7' },
      ])
      mockFindCollection.mockResolvedValue(dbCollectionMock)
      mockFindAttemptEvents.mockResolvedValue([
        buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
          trigger: 'publish',
        }),
        buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
          trigger: 'retry',
        }),
      ])
    })

    describe('and the caller is not a committee member', () => {
      it("should drop the validation ids, the attestations, the validator failures and the curators' reasons of the automated review events and keep the rest, the creator's reasons included", async () => {
        const page = await service.getEvents(dbCollectionMock.id, 2, 2, false)

        expect(mockFindEventsPage).toHaveBeenCalledWith(
          dbCollectionMock.id,
          2,
          2,
          [CollectionEventType.REVIEW_APPROVAL_DECLINED]
        )
        expect(page).toEqual({
          results: [
            {
              ...aiEvent,
              payload: {
                verdict: 'rejected',
                items: [
                  {
                    itemId: item.id,
                    findings: [],
                    visualSummary: 'A hat',
                    curatorReasons: [{ code: 'emote-sound' }],
                  },
                ],
              },
            },
            curatorEvent,
          ],
          total: 7,
          pages: 4,
          page: 2,
          limit: 2,
          reviewsUsedToday: 2,
        })
      })
    })

    describe('and the caller is a committee member', () => {
      it("should keep the validation ids, the attestations, the validator failures and the curators' reasons", async () => {
        const page = await service.getEvents(dbCollectionMock.id, 1, 50, true)

        expect(page.results[0].payload).toEqual(aiEvent.payload)
      })

      it('should read the declined approvals too', async () => {
        await service.getEvents(dbCollectionMock.id, 1, 50, true)

        expect(mockFindEventsPage).toHaveBeenCalledWith(
          dbCollectionMock.id,
          50,
          0,
          []
        )
      })
    })
  })

  describe('when redacting a declined approval for a creator', () => {
    it('should drop its reason and its validation id', () => {
      const event = buildEvent(CollectionEventType.REVIEW_APPROVAL_DECLINED, {
        validationId: 'aValidation',
        reason: 'the limit was reached',
      })

      expect(redactCollectionEvent(event).payload).toEqual({})
    })

    it('should keep the reason of the events that creators read', () => {
      const event = buildEvent(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
        reason: 'limit_reached',
      })

      expect(redactCollectionEvent(event).payload).toEqual({
        reason: 'limit_reached',
      })
    })
  })

  describe('when the creator submits changes to a collection', () => {
    let unchangedItem: ItemAttributes
    let changedItem: ItemAttributes

    const submit = async (previousStatus?: CurationStatus) => {
      const changes = await service.prepareChanges(
        dbCollectionMock.id,
        previousStatus
      )
      if (changes) {
        await service.onChangesSubmitted(changes, ethAddress)
      }
      return changes
    }

    beforeEach(() => {
      unchangedItem = { ...item, id: uuidv4(), blockchain_item_id: '0' }
      changedItem = {
        ...item,
        id: uuidv4(),
        blockchain_item_id: '1',
        local_content_hash: 'newHash',
      }
      mockFindCollection.mockResolvedValue(dbCollectionMock)
      mockFindAttemptEvents.mockResolvedValue([])
      mockFindItemsByCollection.mockResolvedValue([unchangedItem, changedItem])
      mockFetchRemoteItems.mockResolvedValue([
        { ...itemFragmentMock, blockchainId: '0', contentHash: 'localHash' },
        { ...itemFragmentMock, blockchainId: '1', contentHash: 'oldHash' },
      ])
    })

    it('should record the changed items and validate only those', async () => {
      await submit(CurationStatus.APPROVED)

      expect(mockRecordEvent).toHaveBeenCalledWith({
        collection_id: dbCollectionMock.id,
        type: CollectionEventType.CHANGES_SUBMITTED,
        actor: CollectionEventActor.CREATOR,
        actor_address: ethAddress.toLowerCase(),
        payload: { itemIds: [changedItem.id] },
      })
      expect(mockRecordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
          payload: expect.objectContaining({
            trigger: 'changes',
            itemIds: [changedItem.id],
          }),
        })
      )
      expect(mockSendValidation).toHaveBeenCalledWith(
        expect.objectContaining({
          items: [expect.objectContaining({ itemId: changedItem.id })],
        })
      )
    })

    describe('and a run started between the checks and the request being stored', () => {
      let changes: SubmittedChanges
      let trigger: string

      beforeEach(async () => {
        changes = (await service.prepareChanges(
          dbCollectionMock.id,
          CurationStatus.APPROVED
        )) as SubmittedChanges
        mockFindLatestEventByType.mockImplementation((_, type) =>
          Promise.resolve(
            type === CollectionEventType.REVIEW_AUTOMATED_STARTED
              ? buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
                  validationId: 'meanwhile',
                  trigger,
                })
              : undefined
          )
        )
      })

      describe('and another request of the creator started it', () => {
        beforeEach(() => {
          trigger = 'changes'
        })

        it('should not start a second run', async () => {
          await service.onChangesSubmitted(changes, ethAddress)

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })

      describe('and its pass is being approved', () => {
        beforeEach(() => {
          trigger = 'edit'
          mockFindLatestEventByTypes.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_APPROVAL_REQUESTED, {
              approvalId: 'approval-1',
            })
          )
        })

        it('should leave the changes to stop the approval, and not start a run', async () => {
          await service.onChangesSubmitted(changes, ethAddress)

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })

      describe('and the sweep started it', () => {
        beforeEach(() => {
          trigger = 'sweep'
        })

        it('should validate the changes, which supersede the re-send', async () => {
          await service.onChangesSubmitted(changes, ethAddress)
          await new Promise((resolve) => setImmediate(resolve))

          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [expect.objectContaining({ itemId: changedItem.id })],
            })
          )
        })
      })
    })

    describe('and the creator wrote a note', () => {
      it('should keep the note in the changes.submitted event', async () => {
        const changes = (await service.prepareChanges(
          dbCollectionMock.id,
          CurationStatus.APPROVED
        )) as SubmittedChanges

        await service.onChangesSubmitted(changes, ethAddress, 'Fixed the hat')

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.CHANGES_SUBMITTED,
            payload: { itemIds: [changedItem.id], note: 'Fixed the hat' },
          })
        )
      })
    })

    describe("and runs on the owner's other collections used up the daily limit between the checks and the request being stored", () => {
      it('should still review the changes it accepted', async () => {
        const changes = (await service.prepareChanges(
          dbCollectionMock.id,
          CurationStatus.APPROVED
        )) as SubmittedChanges
        mockFindAttemptEvents.mockResolvedValue(
          Array.from({ length: 10 }, () =>
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
              trigger: 'changes',
            })
          )
        )

        await service.onChangesSubmitted(changes, ethAddress)

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
            payload: expect.objectContaining({ trigger: 'changes' }),
          })
        )
      })
    })

    describe('and the last run already judged the changed item as it is', () => {
      beforeEach(() => {
        mockFindLatestEventByType.mockImplementation((_, type) =>
          Promise.resolve(
            type === CollectionEventType.REVIEW_AUTOMATED_STARTED
              ? buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
                  validationId: 'judged',
                  contentHashes: { [changedItem.id]: 'newHash' },
                })
              : undefined
          )
        )
        mockFindVerdict.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED, {
            validationId: 'judged',
          })
        )
      })

      it('should record the request after a rejection as an appeal, without a new run', async () => {
        await submit(CurationStatus.REJECTED)

        expect(mockRecordEvent).toHaveBeenCalledTimes(1)
        expect(mockRecordEvent).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_APPEAL_REQUESTED,
          actor: CollectionEventActor.CREATOR,
          actor_address: ethAddress.toLowerCase(),
          payload: { note: '' },
        })
        expect(mockSendValidation).not.toHaveBeenCalled()
      })

      it('should not refuse it at the daily limit: an appeal does not run the validator', async () => {
        mockFindAttemptEvents.mockResolvedValue([
          ...Array.from({ length: MAX_VALIDATION_ATTEMPTS_PER_DAY - 1 }, () =>
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
              trigger: 'retry',
            })
          ),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
          }),
        ])

        await expect(submit(CurationStatus.REJECTED)).resolves.toEqual(
          expect.objectContaining({ items: [] })
        )
      })
    })

    describe('and each item was judged as it is by a different earlier run', () => {
      beforeEach(() => {
        mockFindJudgedHashes.mockResolvedValue({
          [changedItem.id]: 'newHash',
          [unchangedItem.id]: 'staleHash',
        })
        mockFetchRemoteItems.mockResolvedValue([
          { ...itemFragmentMock, blockchainId: '0', contentHash: 'chainHash' },
          { ...itemFragmentMock, blockchainId: '1', contentHash: 'oldHash' },
        ])
      })

      it('should send both when one differs from its latest judgement, and record only that one as submitted', async () => {
        await submit(CurationStatus.APPROVED)

        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              expect.objectContaining({ itemId: unchangedItem.id }),
              expect.objectContaining({ itemId: changedItem.id }),
            ],
          })
        )
        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.CHANGES_SUBMITTED,
            payload: { itemIds: [unchangedItem.id] },
          })
        )
      })
    })

    describe('and an item was rejected as it is while only another one was edited', () => {
      let rejectedItem: ItemAttributes
      let editedItem: ItemAttributes

      beforeEach(() => {
        rejectedItem = { ...changedItem, local_content_hash: 'rejectedHash' }
        editedItem = { ...unchangedItem, local_content_hash: 'fixedHash' }
        mockFindItemsByCollection.mockResolvedValue([rejectedItem, editedItem])
        mockFindJudgedHashes.mockResolvedValue({
          [rejectedItem.id]: 'rejectedHash',
          [editedItem.id]: 'brokenHash',
        })
      })

      it('should validate the rejected item again with the edited one, so a pass covers both', async () => {
        await submit(CurationStatus.REJECTED)

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
            payload: expect.objectContaining({
              itemIds: [rejectedItem.id, editedItem.id],
              contentHashes: {
                [rejectedItem.id]: 'rejectedHash',
                [editedItem.id]: 'fixedHash',
              },
            }),
          })
        )
      })

      describe('and the graph is down', () => {
        beforeEach(() => {
          mockFetchRemoteItems.mockRejectedValue(new Error('subgraph down'))
        })

        it('should still validate both', async () => {
          await submit(CurationStatus.REJECTED)

          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [
                expect.objectContaining({ itemId: rejectedItem.id }),
                expect.objectContaining({ itemId: editedItem.id }),
              ],
            })
          )
        })
      })
    })

    describe.each([
      [
        'the last curator decision on the timeline is a rejection',
        CollectionEventType.REVIEW_REJECTED,
        undefined,
        true,
      ],
      [
        'a curator rejected it before the timeline existed',
        undefined,
        CurationStatus.REJECTED,
        true,
      ],
      [
        'a curator approved it after a rejection',
        CollectionEventType.REVIEW_APPROVED,
        CurationStatus.APPROVED,
        false,
      ],
      ['no curator ever decided it', undefined, undefined, false],
    ])('and %s', (_, eventType, rowStatus, informational) => {
      beforeEach(() => {
        mockFindLatestEventByTypes.mockResolvedValue(
          eventType && buildEvent(eventType)
        )
        mockFindLatestDecidedByCurator.mockResolvedValue(
          rowStatus && { id: 'curationId', status: rowStatus }
        )
      })

      it(`should start ${
        informational ? 'an informational run' : 'a run that decides'
      }`, async () => {
        await submit(CurationStatus.REJECTED)

        const start = mockRecordEvent.mock.calls
          .map(([event]) => event)
          .find(
            (event) =>
              event.type === CollectionEventType.REVIEW_AUTOMATED_STARTED
          )
        expect(start.payload.informational).toBe(
          informational ? true : undefined
        )
        expect(
          mockFindLatestEventByTypes
        ).toHaveBeenCalledWith(dbCollectionMock.id, [
          CollectionEventType.REVIEW_APPROVED,
          CollectionEventType.REVIEW_REJECTED,
        ])
      })
    })

    describe('and the last pass is being approved automatically', () => {
      it('should refuse the request, so what is approved does not change', async () => {
        mockFindLatestEventByTypes.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_APPROVAL_REQUESTED)
        )

        await expect(submit(CurationStatus.APPROVED)).rejects.toThrow(
          ValidationInProgressError
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })

    describe('and a validation is in progress', () => {
      beforeEach(() => {
        mockFindLatestEventByType.mockImplementation((_, type) =>
          Promise.resolve(
            type === CollectionEventType.REVIEW_AUTOMATED_STARTED
              ? buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
                  validationId: 'running',
                })
              : undefined
          )
        )
        mockFindVerdict.mockResolvedValue(undefined)
      })

      it('should refuse the request before anything is recorded', async () => {
        await expect(submit(CurationStatus.APPROVED)).rejects.toThrow(
          ValidationInProgressError
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the daily limit was reached', () => {
      beforeEach(() => {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-29T15:00:00.000Z'))
        mockFindAttemptEvents.mockResolvedValue([
          ...Array.from({ length: MAX_VALIDATION_ATTEMPTS_PER_DAY - 1 }, () =>
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
              trigger: 'retry',
            })
          ),
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'publish',
          }),
        ])
      })

      it('should hand the changes to a curator without an automated review', async () => {
        await submit(CurationStatus.APPROVED)

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.CHANGES_SUBMITTED,
          })
        )
        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_HUMAN_REQUIRED,
            payload: { reason: 'limit_reached' },
          })
        )
        expect(mockRecordEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
          })
        )
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the graph is down', () => {
      beforeEach(() => {
        mockFetchRemoteItems.mockRejectedValue(new Error('subgraph down'))
      })

      it('should still validate the items the last run did not judge as they are', async () => {
        await submit(CurationStatus.APPROVED)

        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              expect.objectContaining({ itemId: unchangedItem.id }),
              expect.objectContaining({ itemId: changedItem.id }),
            ],
          })
        )
      })
    })

    describe('and a changed item has no stored hash', () => {
      beforeEach(() => {
        mockFindItemsByCollection.mockResolvedValue([
          { ...changedItem, local_content_hash: null },
        ])
      })

      it('should hash it and validate it with that hash', async () => {
        await submit(CurationStatus.APPROVED)

        expect(mockCalculateHash).toHaveBeenCalledTimes(1)
        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [
              expect.objectContaining({
                itemId: changedItem.id,
                contentHash: 'computedHash',
              }),
            ],
          })
        )
      })
    })

    describe('and the flag is off', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockResolvedValue(false)
      })

      it('should not even load the collection', async () => {
        await expect(submit(CurationStatus.APPROVED)).resolves.toBeNull()

        expect(mockFindCollection).not.toHaveBeenCalled()
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })

    describe('and recording the start fails after the request was stored', () => {
      beforeEach(() => {
        mockRecordEvent.mockRejectedValueOnce(new Error('db down'))
      })

      it('should resolve without throwing', async () => {
        const changes = await service.prepareChanges(
          dbCollectionMock.id,
          CurationStatus.APPROVED
        )
        await expect(
          service.onChangesSubmitted(changes!, ethAddress)
        ).resolves.toBeUndefined()
      })
    })
  })

  describe('when sweeping stale validations', () => {
    let staleStart: CollectionEventAttributes

    beforeEach(() => {
      staleStart = buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
        validationId: 'lost',
        trigger: 'publish',
        itemIds: [item.id],
      })
      mockFindStaleAutomatedStarted.mockResolvedValue([staleStart])
      mockFindLatestEventByType.mockResolvedValue(staleStart)
      mockFindCollection.mockResolvedValue(dbCollectionMock)
      mockFindItemsByIds.mockResolvedValue([item])
      mockFindItemsByCollection.mockResolvedValue([item])
      mockFetchRemoteItems.mockResolvedValue([
        { ...itemFragmentMock, blockchainId: '99', contentHash: 'chainHash' },
      ])
    })

    describe('and the feature flag is off', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockResolvedValue(false)
      })

      it('should do nothing', async () => {
        await service.sweepStaleValidations()

        expect(mockFindStaleAutomatedStarted).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the feature flag is on', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockResolvedValue(true)
        mockCountSweepStarts.mockResolvedValue(0)
      })

      it('should look for starts older than two hours within the last week', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-09-29T15:00:00.000Z'))

        await service.sweepStaleValidations()

        expect(STALE_VALIDATION_MS).toBe(2 * 60 * 60 * 1000)
        expect(mockFindStaleAutomatedStarted).toHaveBeenCalledWith(
          new Date('2026-09-29T13:00:00.000Z'),
          new Date(Date.now() - SWEEP_LOOKBACK_MS)
        )
      })

      it('should re-send the validation with a new id and the sweep trigger', async () => {
        await service.sweepStaleValidations()

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
            payload: {
              validationId: expect.not.stringMatching(/^lost$/),
              trigger: 'sweep',
              itemIds: [item.id],
              contentHashes: { [item.id]: 'localHash' },
            },
          })
        )
        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })

      describe('and the graph is down', () => {
        beforeEach(() => {
          // What the graph client answers on most failures.
          mockFetchRemoteItems.mockResolvedValue([])
        })

        it('should leave the re-send to the next sweep', async () => {
          await service.sweepStaleValidations()

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })

      describe('and an item edited since the lost run differs from the chain', () => {
        let editedItem: ItemAttributes

        beforeEach(() => {
          editedItem = { ...item, id: uuidv4(), blockchain_item_id: '7' }
          mockFindItemsByCollection.mockResolvedValue([item, editedItem])
        })

        it('should add it to the re-send', async () => {
          await service.sweepStaleValidations()

          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [
                expect.objectContaining({ itemId: item.id }),
                expect.objectContaining({ itemId: editedItem.id }),
              ],
            })
          )
        })
      })

      describe('and the last curator decision is a rejection', () => {
        beforeEach(() => {
          mockFindLatestEventByTypes.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_REJECTED)
          )
        })

        it('should keep the run informational', async () => {
          await service.sweepStaleValidations()

          expect(mockRecordEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({
                trigger: 'sweep',
                informational: true,
              }),
            })
          )
        })
      })

      describe('and its verdict landed after the stale query ran', () => {
        beforeEach(() => {
          mockFindVerdict.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED, {
              validationId: 'lost',
            })
          )
        })

        it('should not re-send it', async () => {
          await service.sweepStaleValidations()

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })

      describe('and a curator decided after the stale query ran', () => {
        beforeEach(() => {
          mockFindVerdict.mockResolvedValue(undefined)
          mockFindLatestEventByType.mockImplementation(async (_id, type) =>
            type === CollectionEventType.REVIEW_APPROVED
              ? {
                  ...buildEvent(CollectionEventType.REVIEW_APPROVED),
                  created_at: new Date(staleStart.created_at.getTime() + 1000),
                }
              : type === CollectionEventType.REVIEW_AUTOMATED_STARTED
              ? staleStart
              : undefined
          )
        })

        it('should not re-send it', async () => {
          await service.sweepStaleValidations()

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })

      describe('and the collection was re-sent one time less than the cap', () => {
        beforeEach(() => {
          mockCountSweepStarts.mockResolvedValue(MAX_SWEEP_RESENDS - 1)
        })

        it('should still re-send the validation', async () => {
          await service.sweepStaleValidations()

          expect(mockSendValidation).toHaveBeenCalledTimes(1)
          expect(mockRecordEventOnce).not.toHaveBeenCalled()
          expect(mockNotifySlack).not.toHaveBeenCalled()
        })
      })

      describe('and the collection reached the re-send cap', () => {
        beforeEach(() => {
          mockCountSweepStarts.mockResolvedValue(MAX_SWEEP_RESENDS)
        })

        it('should record an exhausted error, alert Slack and stop re-sending', async () => {
          await service.sweepStaleValidations()

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockRecordEventOnce).toHaveBeenCalledWith({
            collection_id: dbCollectionMock.id,
            type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
            actor: CollectionEventActor.VALIDATOR,
            actor_address: null,
            payload: { reason: 'sweep_exhausted', validationId: 'lost' },
          })
          expect(mockNotifySlack).toHaveBeenCalledTimes(1)
          expect(mockSendValidation).not.toHaveBeenCalled()
        })

        describe('and the graph is down', () => {
          beforeEach(() => {
            mockFetchRemoteItems.mockRejectedValue(new Error('subgraph down'))
          })

          it('should still give up and tell the curators', async () => {
            await service.sweepStaleValidations()

            expect(mockRecordEventOnce).toHaveBeenCalledWith(
              expect.objectContaining({
                payload: { reason: 'sweep_exhausted', validationId: 'lost' },
              })
            )
            expect(mockNotifySlack).toHaveBeenCalledTimes(1)
          })
        })

        it('should give up after three re-sends', () => {
          expect(MAX_SWEEP_RESENDS).toBe(3)
        })

        describe('and the stale start already has a retryable error', () => {
          beforeEach(() => {
            mockFindVerdict.mockResolvedValue(
              buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
                validationId: 'lost',
                verdict: 'error',
                retryable: true,
              })
            )
          })

          it('should still record the exhausted error under the same validation id', async () => {
            await service.sweepStaleValidations()

            expect(mockRecordEventOnce).toHaveBeenCalledWith(
              expect.objectContaining({
                type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
                payload: { reason: 'sweep_exhausted', validationId: 'lost' },
              })
            )
            expect(mockNotifySlack).toHaveBeenCalledTimes(1)
          })
        })

        describe('and the exhausted error was already recorded', () => {
          beforeEach(() => {
            mockRecordEventOnce.mockResolvedValue(undefined)
          })

          it('should not alert Slack again', async () => {
            await service.sweepStaleValidations()

            expect(mockNotifySlack).not.toHaveBeenCalled()
            expect(mockSendValidation).not.toHaveBeenCalled()
          })
        })

        describe('and the creator retries afterwards', () => {
          beforeEach(() => {
            mockFindCollection.mockResolvedValue(dbCollectionMock)
            mockFindVerdict.mockResolvedValue(
              buildEvent(CollectionEventType.REVIEW_AUTOMATED_ERROR, {
                reason: 'sweep_exhausted',
                validationId: 'lost',
              })
            )
            mockFindAttemptEvents.mockResolvedValue([])
            mockFindLatestEventByType.mockResolvedValue(staleStart)
            mockFindLatestCuration.mockResolvedValue({
              id: 'curationId',
              status: CurationStatus.PENDING,
            })
          })

          it('should accept the retry and let the sweep re-send again once the count is reset', async () => {
            await service.sweepStaleValidations()
            expect(mockSendValidation).not.toHaveBeenCalled()

            const retry = await service.requestValidation(
              dbCollectionMock.id,
              ethAddress
            )
            expect(retry.payload.trigger).toBe('retry')
            expect(mockSendValidation).toHaveBeenCalledTimes(1)

            // The retry is a new validation, with no verdict yet.
            mockFindVerdict.mockResolvedValue(undefined)
            mockCountSweepStarts.mockResolvedValue(0)
            await service.sweepStaleValidations()
            expect(mockSendValidation).toHaveBeenCalledTimes(2)
          })
        })
      })
    })
  })

  describe('when a standard collection is published', () => {
    beforeEach(() => {
      mockFindLatestCuration.mockResolvedValue(undefined)
      mockFindItemsByCollection.mockResolvedValue([item])
    })

    describe('and the flag is off', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockResolvedValue(false)
      })

      it('should not record anything nor request anything', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and only the background reviews are on, without the review flow', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockImplementation(
          async (flag: string) => flag === AUTO_CURATION_FEATURE_FLAG
        )
      })

      it('should send every item to the validator without recording anything', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        await new Promise((resolve) => setImmediate(resolve))

        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            collectionId: dbCollectionMock.id,
            items: [expect.objectContaining({ itemId: item.id })],
          })
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockRecordEventOnce).not.toHaveBeenCalled()
      })

      describe('and the request cannot be sent', () => {
        beforeEach(() => {
          mockSendValidation.mockRejectedValue(new Error('SNS is down'))
        })

        it('should hand the collection to the curators without recording anything', async () => {
          await service.onStandardCollectionPublished(
            dbCollectionMock,
            ethAddress
          )
          await new Promise((resolve) => setImmediate(resolve))

          expect(mockNotifyNotRequested).toHaveBeenCalledWith(
            dbCollectionMock.id,
            'the automated review could not be requested'
          )
          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockRecordEventOnce).not.toHaveBeenCalled()
        })
      })

      it('should send the items that differ from the chain when changes are submitted', async () => {
        mockFindCollection.mockResolvedValue(dbCollectionMock)
        mockFetchRemoteItems.mockResolvedValue([
          { blockchainId: item.blockchain_item_id, contentHash: 'onChain' },
        ])

        await service.onChangesSubmittedInBackground(dbCollectionMock.id)
        await new Promise((resolve) => setImmediate(resolve))

        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [expect.objectContaining({ itemId: item.id })],
          })
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })

      it('should store nothing when preparing a changes submission nor run the sweep', async () => {
        await expect(
          service.prepareChanges(dbCollectionMock.id, CurationStatus.APPROVED)
        ).resolves.toBeNull()
        await service.sweepStaleValidations()
        await expect(service.getAutoReviewingSince()).resolves.toBeUndefined()

        expect(mockSendValidation).not.toHaveBeenCalled()
        expect(mockRecordEvent).not.toHaveBeenCalled()
      })
    })

    describe('and the review flow is on', () => {
      it('should leave submitted changes to the stored flow', async () => {
        await service.onChangesSubmittedInBackground(dbCollectionMock.id)
        await new Promise((resolve) => setImmediate(resolve))

        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the topic is not configured', () => {
      beforeEach(() => {
        delete process.env.AWS_SNS_ARN
      })

      afterEach(() => {
        process.env.AWS_SNS_ARN = 'arn:aws:sns:us-east-1:000000000000:events'
      })

      it('should not request anything', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the collection is a third party collection', () => {
      it('should not request anything', async () => {
        await service.onStandardCollectionPublished(
          dbTPCollectionMock,
          ethAddress
        )
        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and its review already started', () => {
      beforeEach(() => {
        mockFindLatestEventByType.mockImplementation((_, type) =>
          Promise.resolve(
            type === CollectionEventType.REVIEW_AUTOMATED_STARTED
              ? buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED)
              : undefined
          )
        )
      })

      it('should not open another review', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        expect(mockCreateCuration).not.toHaveBeenCalled()
        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and it has more items than one request carries', () => {
      beforeEach(() => {
        mockFindLatestEventByType.mockResolvedValue(undefined)
        mockFindItemsByCollection.mockResolvedValue(
          Array.from({ length: MAX_VALIDATION_ITEMS + 1 }, (_, index) => ({
            ...item,
            id: `item-${index}`,
          }))
        )
        mockRecordEvent.mockImplementation((event) =>
          Promise.resolve({ ...event, id: uuidv4(), created_at: new Date() })
        )
      })

      it('should hand it to a curator without building the request', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        await new Promise((resolve) => setImmediate(resolve))

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
            payload: expect.objectContaining({ contentHashes: {} }),
          })
        )
        expect(mockSendValidation).not.toHaveBeenCalled()
        expect(mockRecordEventOnce).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
            payload: expect.objectContaining({
              reason: 'too_large',
              itemCount: MAX_VALIDATION_ITEMS + 1,
            }),
          })
        )
      })
    })

    describe('and the publication was recorded but its review never started', () => {
      beforeEach(() => {
        mockFindLatestEventByType.mockImplementation((_, type) =>
          Promise.resolve(
            type === CollectionEventType.COLLECTION_PUBLISHED
              ? buildEvent(CollectionEventType.COLLECTION_PUBLISHED)
              : undefined
          )
        )
      })

      it('should start the review without recording the publication twice', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        await new Promise((resolve) => setImmediate(resolve))
        expect(mockRecordEvent).toHaveBeenCalledTimes(1)
        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
          })
        )
        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })
    })

    describe('and the validation request is too large to publish', () => {
      beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
        mockSendValidation.mockRejectedValue(
          new ValidationTooLargeError(300000, 1)
        )
      })

      it('should record a final too large error, log the size and alert Slack', async () => {
        await service.onStandardCollectionPublished(
          dbCollectionMock,
          ethAddress
        )
        await new Promise((resolve) => setImmediate(resolve))

        const start = mockRecordEvent.mock.calls
          .map(([event]) => event)
          .find(
            (event) =>
              event.type === CollectionEventType.REVIEW_AUTOMATED_STARTED
          )
        expect(mockRecordEventOnce).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
          actor: CollectionEventActor.SYSTEM,
          actor_address: null,
          payload: {
            reason: 'too_large',
            validationId: start.payload.validationId,
            bytes: 300000,
            itemCount: 1,
          },
        })
        expect(mockNotifyNotRequested).toHaveBeenCalledWith(
          dbCollectionMock.id,
          expect.stringContaining('too large')
        )
      })
    })

    describe('and publishing the validation request fails', () => {
      beforeEach(() => {
        mockSendValidation.mockRejectedValue(new Error('SNS is down'))
      })

      it('should record a retryable error so the sweep re-sends it and a retry is not blocked', async () => {
        await expect(
          service.onStandardCollectionPublished(dbCollectionMock, ethAddress)
        ).resolves.toBeUndefined()
        await new Promise((resolve) => setImmediate(resolve))

        const start = mockRecordEvent.mock.calls
          .map(([event]) => event)
          .find(
            (event) =>
              event.type === CollectionEventType.REVIEW_AUTOMATED_STARTED
          )
        expect(mockRecordEventOnce).toHaveBeenCalledWith({
          collection_id: dbCollectionMock.id,
          type: CollectionEventType.REVIEW_AUTOMATED_ERROR,
          actor: CollectionEventActor.SYSTEM,
          actor_address: null,
          payload: {
            reason: 'publish_failed',
            validationId: start.payload.validationId,
          },
        })
        expect(mockNotifySlack).not.toHaveBeenCalled()
      })

      describe('and its verdict arrived before the send gave up', () => {
        beforeEach(() => {
          mockFindVerdict.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED)
          )
        })

        it('should keep the verdict and record no failed send', async () => {
          await service.onStandardCollectionPublished(
            dbCollectionMock,
            ethAddress
          )
          await new Promise((resolve) => setImmediate(resolve))

          expect(mockSendValidation).toHaveBeenCalledTimes(1)
          expect(mockRecordEventOnce).not.toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({ reason: 'publish_failed' }),
            })
          )
        })
      })
    })

    it('should record the publication with an empty payload and start the validation without opening a curation', async () => {
      await service.onStandardCollectionPublished(dbCollectionMock, ethAddress)
      await new Promise((resolve) => setImmediate(resolve))

      expect(mockCreateCuration).not.toHaveBeenCalled()
      expect(mockRecordEvent).toHaveBeenCalledWith({
        collection_id: dbCollectionMock.id,
        type: CollectionEventType.COLLECTION_PUBLISHED,
        actor: CollectionEventActor.CREATOR,
        actor_address: ethAddress.toLowerCase(),
        payload: {},
      })
      expect(mockRecordEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
          payload: expect.objectContaining({
            trigger: 'publish',
            itemIds: [item.id],
            contentHashes: { [item.id]: 'localHash' },
          }),
        })
      )
      expect(mockSendValidation).toHaveBeenCalledTimes(1)
    })

    it("should start the validation even when the owner used today's reviews: the publication was paid for", async () => {
      mockFindAttemptEvents.mockResolvedValue(
        Array.from({ length: MAX_VALIDATION_ATTEMPTS_PER_DAY }, () =>
          buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
            trigger: 'retry',
          })
        )
      )

      await service.onStandardCollectionPublished(dbCollectionMock, ethAddress)
      await new Promise((resolve) => setImmediate(resolve))

      expect(mockSendValidation).toHaveBeenCalledTimes(1)
    })
  })

  describe('when revalidating the collections edited under review', () => {
    let passedStart: CollectionEventAttributes
    let editedItem: ItemAttributes
    let untouchedItem: ItemAttributes

    beforeEach(() => {
      editedItem = {
        ...dbItemMock,
        id: 'editedItem',
        blockchain_item_id: '1',
        local_content_hash: 'newHash',
      }
      untouchedItem = {
        ...dbItemMock,
        id: 'untouchedItem',
        blockchain_item_id: '2',
        local_content_hash: 'judgedHash',
      }
      passedStart = buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
        validationId: 'passedRun',
        trigger: 'publish',
        itemIds: [editedItem.id, untouchedItem.id],
        contentHashes: {
          [editedItem.id]: 'oldHash',
          [untouchedItem.id]: 'judgedHash',
        },
      })
      mockFindPendingWithAutomatedReview.mockResolvedValue([dbCollectionMock])
      mockFindLatestCuration.mockResolvedValue({
        id: 'curationId',
        status: CurationStatus.PENDING,
      })
      mockFindLatestEventByType.mockResolvedValue(passedStart)
      mockFindLatestEventByTypes.mockResolvedValue(
        buildEvent(CollectionEventType.REVIEW_AUTOMATED_PASSED, {
          validationId: 'passedRun',
        })
      )
      mockFindEventsSince.mockResolvedValue([])
      mockFindItemsByCollection.mockResolvedValue([editedItem, untouchedItem])
      mockFetchRemoteItems.mockResolvedValue([
        {
          ...itemFragmentMock,
          blockchainId: '1',
          contentHash: 'editedChainHash',
        },
        { ...itemFragmentMock, blockchainId: '2', contentHash: 'judgedHash' },
      ])
    })

    describe('and the review flow is off', () => {
      beforeEach(() => {
        mockIsFeatureFlagEnabled.mockImplementation(
          async (flag: string) => flag === AUTO_CURATION_FEATURE_FLAG
        )
      })

      it('should do nothing', async () => {
        await service.revalidateEditedCollections()

        expect(mockFindPendingWithAutomatedReview).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and an item changed since the validator passed the collection', () => {
      it('should validate the edited item and not the one the chain has, as an edit run', async () => {
        await service.revalidateEditedCollections()

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
            actor_address: null,
            payload: expect.objectContaining({
              trigger: 'edit',
              itemIds: [editedItem.id],
              contentHashes: { [editedItem.id]: 'newHash' },
            }),
          })
        )
        expect(mockSendValidation).toHaveBeenCalledWith(
          expect.objectContaining({
            items: [expect.objectContaining({ itemId: editedItem.id })],
          })
        )
      })

      describe('and another item, unchanged since it was judged, differs from the chain', () => {
        beforeEach(() => {
          mockFetchRemoteItems.mockResolvedValue([
            {
              ...itemFragmentMock,
              blockchainId: '99',
              contentHash: 'chainHash',
            },
          ])
        })

        it('should validate both, so a pass covers the collection', async () => {
          await service.revalidateEditedCollections()

          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [
                expect.objectContaining({ itemId: editedItem.id }),
                expect.objectContaining({ itemId: untouchedItem.id }),
              ],
            })
          )
        })
      })

      describe('and the review stands at an informational rejection', () => {
        beforeEach(() => {
          mockFindLatestEventByTypes.mockResolvedValue(
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_REJECTED, {
              validationId: 'passedRun',
              informational: true,
            })
          )
        })

        it('should refresh the verdict the curators read', async () => {
          await service.revalidateEditedCollections()

          expect(mockSendValidation).toHaveBeenCalledTimes(1)
        })
      })

      describe('and the graph is down', () => {
        beforeEach(() => {
          // What the graph client answers on most failures.
          mockFetchRemoteItems.mockResolvedValue([])
        })

        it('should wait for the next sweep', async () => {
          await service.revalidateEditedCollections()

          expect(mockRecordEvent).not.toHaveBeenCalled()
        })
      })

      describe('and the edit took it back to what the chain has', () => {
        beforeEach(() => {
          mockFetchRemoteItems.mockResolvedValue([
            { ...itemFragmentMock, blockchainId: '1', contentHash: 'newHash' },
            {
              ...itemFragmentMock,
              blockchainId: '2',
              contentHash: 'judgedHash',
            },
          ])
        })

        it('should still judge it, so the next sweep does not find it edited', async () => {
          await service.revalidateEditedCollections()

          expect(mockSendValidation).toHaveBeenCalledWith(
            expect.objectContaining({
              items: [expect.objectContaining({ itemId: editedItem.id })],
            })
          )
        })
      })

      describe('and the last curator decision is a rejection', () => {
        beforeEach(() => {
          mockFindLatestDecidedByCurator.mockResolvedValue({
            id: 'rejectedCurationId',
            status: CurationStatus.REJECTED,
          })
        })

        it('should keep the run informational', async () => {
          await service.revalidateEditedCollections()

          expect(mockRecordEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({
                trigger: 'edit',
                informational: true,
              }),
            })
          )
        })
      })
    })

    describe('and every item is as the validator judged it', () => {
      beforeEach(() => {
        mockFindItemsByCollection.mockResolvedValue([
          { ...editedItem, local_content_hash: 'oldHash' },
          untouchedItem,
        ])
      })

      it('should not validate it again', async () => {
        await service.revalidateEditedCollections()

        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and an item with a stored hash was never sent in any run', () => {
      beforeEach(() => {
        mockFindItemsByCollection.mockResolvedValue([
          { ...editedItem, local_content_hash: 'oldHash' },
          untouchedItem,
          {
            ...dbItemMock,
            id: 'neverJudged',
            blockchain_item_id: '3',
            local_content_hash: 'chainHash',
          },
        ])
      })

      describe('and it is as the chain has it', () => {
        beforeEach(() => {
          mockFetchRemoteItems.mockResolvedValue([
            {
              ...itemFragmentMock,
              blockchainId: '3',
              contentHash: 'chainHash',
            },
          ])
        })

        it('should not validate the collection again', async () => {
          await service.revalidateEditedCollections()

          expect(mockRecordEvent).not.toHaveBeenCalled()
          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })

      describe('and it differs from the chain', () => {
        it('should validate it, since the pass does not cover it', async () => {
          await service.revalidateEditedCollections()

          expect(
            mockSendValidation.mock.calls[0][0].items.map(
              ({ itemId }: { itemId: string }) => itemId
            )
          ).toContain('neverJudged')
        })
      })
    })

    describe('and the changed items are not on chain or were never saved since the publication', () => {
      beforeEach(() => {
        mockFindItemsByCollection.mockResolvedValue([
          { ...editedItem, blockchain_item_id: null },
          { ...untouchedItem, local_content_hash: null },
        ])
      })

      it('should not validate it again', async () => {
        await service.revalidateEditedCollections()

        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the latest curation is no longer pending', () => {
      beforeEach(() => {
        mockFindLatestCuration.mockResolvedValue({
          id: 'curationId',
          status: CurationStatus.REJECTED,
        })
      })

      it('should leave it to the creator', async () => {
        await service.revalidateEditedCollections()

        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and its automatic approval stopped, as an edit makes it do', () => {
      beforeEach(() => {
        mockFindLatestEventByTypes.mockResolvedValue(
          buildEvent(CollectionEventType.REVIEW_HUMAN_REQUIRED, {
            reason: 'approval_failed',
          })
        )
      })

      it('should validate the edit, so a curator does not decide on a verdict about other files', async () => {
        await service.revalidateEditedCollections()

        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })
    })

    describe.each([
      ['a run is in flight', CollectionEventType.REVIEW_AUTOMATED_STARTED],
      [
        'the latest run ended in an error',
        CollectionEventType.REVIEW_AUTOMATED_ERROR,
      ],
      ['it was handed to a curator', CollectionEventType.REVIEW_HUMAN_REQUIRED],
      [
        'a curator rejected it after the pass',
        CollectionEventType.REVIEW_REJECTED,
      ],
      [
        "the creator appealed the validator's rejection",
        CollectionEventType.REVIEW_APPEAL_REQUESTED,
      ],
    ])('and %s', (_, latestStage) => {
      beforeEach(() => {
        mockFindLatestEventByTypes.mockResolvedValue(buildEvent(latestStage))
      })

      it('should leave the review where it stands', async () => {
        await service.revalidateEditedCollections()

        expect(mockRecordEvent).not.toHaveBeenCalled()
        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the creator appealed, with a curator approval as the last curator decision', () => {
      beforeEach(() => {
        mockFindLatestEventByTypes.mockImplementation((_, types) =>
          Promise.resolve(
            buildEvent(
              types.includes(CollectionEventType.REVIEW_APPEAL_REQUESTED)
                ? CollectionEventType.REVIEW_APPEAL_REQUESTED
                : CollectionEventType.REVIEW_APPROVED
            )
          )
        )
        mockFindLatestDecidedByCurator.mockResolvedValue({
          id: 'approvedCurationId',
          status: CurationStatus.APPROVED,
        })
      })

      it('should leave it to the curators', async () => {
        await service.revalidateEditedCollections()

        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe.each([
      ["a curator's rejection", CollectionEventType.REVIEW_REJECTED, undefined],
      [
        "a curator's rejection from before the timeline existed",
        undefined,
        { id: 'rejectedCurationId', status: CurationStatus.REJECTED },
      ],
    ])('and the creator appealed %s', (_, decisionType, decidedCuration) => {
      beforeEach(() => {
        mockFindLatestEventByTypes.mockImplementation((_, types) =>
          Promise.resolve(
            types.includes(CollectionEventType.REVIEW_APPEAL_REQUESTED)
              ? buildEvent(CollectionEventType.REVIEW_APPEAL_REQUESTED)
              : decisionType && buildEvent(decisionType)
          )
        )
        mockFindLatestDecidedByCurator.mockResolvedValue(decidedCuration)
      })

      it('should validate the edited item to inform the curators', async () => {
        await service.revalidateEditedCollections()

        expect(mockRecordEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: CollectionEventType.REVIEW_AUTOMATED_STARTED,
            payload: expect.objectContaining({
              trigger: 'edit',
              itemIds: [editedItem.id],
              informational: true,
            }),
          })
        )
        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })

      describe('and nothing changed since it was judged', () => {
        beforeEach(() => {
          mockFindItemsByCollection.mockResolvedValue([untouchedItem])
        })

        it('should not validate it', async () => {
          await service.revalidateEditedCollections()

          expect(mockSendValidation).not.toHaveBeenCalled()
        })
      })
    })

    describe('and the collection used its edit runs of the day', () => {
      beforeEach(() => {
        mockFindEventsSince.mockResolvedValue(
          Array.from({ length: MAX_VALIDATION_ATTEMPTS_PER_DAY }, () =>
            buildEvent(CollectionEventType.REVIEW_AUTOMATED_STARTED, {
              trigger: 'edit',
            })
          )
        )
      })

      it('should wait for the next day', async () => {
        await service.revalidateEditedCollections()

        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and it is a third party collection', () => {
      beforeEach(() => {
        mockFindPendingWithAutomatedReview.mockResolvedValue([
          dbTPCollectionMock,
        ])
      })

      it('should not validate it', async () => {
        await service.revalidateEditedCollections()

        expect(mockSendValidation).not.toHaveBeenCalled()
      })
    })

    describe('and the first collection fails', () => {
      beforeEach(() => {
        mockFindPendingWithAutomatedReview.mockResolvedValue([
          { ...dbCollectionMock, id: 'failing' },
          dbCollectionMock,
        ])
        mockFindLatestCuration.mockImplementation(async (id: string) => {
          if (id === 'failing') {
            throw new Error('boom')
          }
          return { id: 'curationId', status: CurationStatus.PENDING }
        })
      })

      it('should still validate the next one', async () => {
        await expect(
          service.revalidateEditedCollections()
        ).resolves.toBeUndefined()

        expect(mockSendValidation).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('when computing the start of the day', () => {
    it('should return midnight UTC of the given date', () => {
      expect(getStartOfTodayUTC(new Date('2026-09-29T23:59:59.000Z'))).toEqual(
        new Date('2026-09-29T00:00:00.000Z')
      )
    })
  })
})
